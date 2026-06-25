"""
FastAPI 后端：把 VideoAnalyzerAgent 的视频→文档流程包成 Web 服务。
- POST /api/jobs            上传视频，启动后台处理任务，返回 job_id
- GET  /api/jobs/{id}/events  SSE 实时推送每一步进度
- GET  /api/jobs/{id}/files/* 静态访问任务产物（截图等）
- POST /api/export         把编辑后的 Markdown 导出为 PDF
"""
import os
import sys
import json
import time
import asyncio
import shutil
import uuid
import subprocess
from pathlib import Path

from fastapi import FastAPI, UploadFile, File, HTTPException
from fastapi.responses import StreamingResponse, FileResponse, Response
from fastapi.middleware.cors import CORSMiddleware

# 让脚本能 import 上级目录的 agent
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from video_analyzer_agent import VideoAnalyzerAgent

BASE_DIR = Path(__file__).resolve().parent.parent
JOBS_DIR = BASE_DIR / "jobs"
JOBS_DIR.mkdir(exist_ok=True)
HISTORY_FILE = JOBS_DIR / "history.json"


def _video_duration(path: Path) -> float:
    """用 ffprobe 取视频时长（秒），失败返回 0"""
    try:
        out = subprocess.run(
            ["ffprobe", "-v", "error", "-show_entries", "format=duration",
             "-of", "default=noprint_wrappers=1:nokey=1", str(path)],
            capture_output=True, text=True, timeout=30,
        )
        return float(out.stdout.strip())
    except Exception:
        return 0.0


def _load_history() -> list:
    if HISTORY_FILE.exists():
        try:
            return json.loads(HISTORY_FILE.read_text(encoding="utf-8"))
        except Exception:
            return []
    return []


def _save_history(entries: list):
    HISTORY_FILE.write_text(
        json.dumps(entries, ensure_ascii=False, indent=2), encoding="utf-8")


def _add_history(entry: dict):
    """把一条完成记录写入历史（最新在前，最多保留 50 条）"""
    entries = _load_history()
    entries = [e for e in entries if e.get("job_id") != entry["job_id"]]
    entries.insert(0, entry)
    _save_history(entries[:50])

app = FastAPI(title="Video to Doc")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# 内存中的任务状态：job_id -> {queue, status, markdown, error, done}
JOBS: dict = {}


def _extract_title(markdown: str) -> str:
    """从 markdown 取第一个标题作为历史记录标题"""
    for line in markdown.splitlines():
        line = line.strip()
        if line.startswith("#"):
            return line.lstrip("#").strip()[:40]
    return "未命名文档"


def _emit(job_id: str, stage: str, status: str, **extra):
    """把一个进度事件放进该任务的队列，供 SSE 推送"""
    job = JOBS.get(job_id)
    if not job:
        return
    event = {"stage": stage, "status": status, **extra}
    job["queue"].put_nowait(event)


async def run_pipeline(job_id: str, video_path: Path, job_dir: Path):
    """后台执行完整流程，每步推进度事件"""
    loop = asyncio.get_event_loop()
    image_dir = job_dir / "images"
    image_dir.mkdir(parents=True, exist_ok=True)
    started = time.time()
    video_seconds = await loop.run_in_executor(None, _video_duration, video_path)

    try:
        agent = VideoAnalyzerAgent()
        model = agent.model  # step-3.7-flash

        # 1. Whisper 生成字幕（阻塞，放线程池）
        _emit(job_id, "subtitle", "running", model=f"Whisper {agent.whisper_model}")
        srt_path = await loop.run_in_executor(
            None, agent.generate_subtitles, str(video_path), str(job_dir)
        )
        # 把转写出的字幕内容回传给前端展示
        subs = agent.parse_srt(srt_path)
        subtitle_lines = [{"time": s["start_time"][:8], "text": s["text"]} for s in subs]
        _emit(job_id, "subtitle", "done",
              count=len(subtitle_lines), subtitles=subtitle_lines)

        # 2. 分析字幕，识别步骤
        _emit(job_id, "analyze", "running", model=model)
        steps = await agent.analyze_subtitles(srt_path)
        _emit(job_id, "analyze", "done", model=model, count=len(steps),
              steps=[{"step": s.get("step"), "title": s.get("title"),
                      "time": s.get("time"), "description": s.get("description"),
                      "confidence": s.get("confidence")} for s in steps])

        if not steps:
            raise RuntimeError("未能识别出操作步骤")

        # 3. 生成截图
        _emit(job_id, "screenshot", "running", total=len(steps))
        await loop.run_in_executor(
            None, agent.generate_screenshots_from_steps,
            str(video_path), steps, str(image_dir)
        )
        _emit(job_id, "screenshot", "done", total=len(steps))

        # 4. AI 看图增强低自信度步骤
        before_titles = {s.get("step"): s.get("title") for s in steps}
        _emit(job_id, "enhance", "running", model=model)
        steps = await agent.enhance_steps_with_vision(
            steps, str(image_dir), srt_path=srt_path, max_calls=4
        )
        # 汇总哪些步骤被改写了
        enhanced = [
            {"step": s.get("step"), "before": before_titles.get(s.get("step")),
             "after": s.get("title")}
            for s in steps
            if s.get("enhanced") and before_titles.get(s.get("step")) != s.get("title")
        ]
        _emit(job_id, "enhance", "done", model=model, enhanced=enhanced)

        # 保存步骤数据
        agent.save_results(steps, str(job_dir / "steps.json"))

        # 5. 生成文档初稿
        _emit(job_id, "document", "running", model=model)
        output_md = job_dir / "operation_guide.md"
        await agent.generate_step_document(
            steps=steps, output_path=str(output_md),
            srt_path=srt_path, image_dir="images", web_search=False
        )
        markdown = output_md.read_text(encoding="utf-8")
        JOBS[job_id]["markdown"] = markdown
        _emit(job_id, "document", "done", model=model,
              chars=len(markdown))

        # 汇总统计（不含费用）
        usage = agent.token_usage
        stats = {
            "video_seconds": round(video_seconds),
            "elapsed_seconds": round(time.time() - started),
            "chars": len(markdown),
            "images": len(steps),
            "model": model,
            "tokens_input": usage.get("input", 0),
            "tokens_output": usage.get("output", 0),
            "tokens_total": usage.get("input", 0) + usage.get("output", 0),
        }
        JOBS[job_id]["stats"] = stats

        # 写入工作历史
        _add_history({
            "job_id": job_id,
            "filename": JOBS[job_id].get("filename", "video.mp4"),
            "created_at": int(started),
            "title": _extract_title(markdown),
            "stats": stats,
        })

        # 完成
        JOBS[job_id]["status"] = "complete"
        _emit(job_id, "complete", "done", markdown=markdown, stats=stats)
    except Exception as e:
        JOBS[job_id]["status"] = "error"
        JOBS[job_id]["error"] = str(e)
        _emit(job_id, "error", "error", message=str(e))
    finally:
        JOBS[job_id]["done"] = True
        JOBS[job_id]["queue"].put_nowait(None)  # 结束信号


@app.post("/api/jobs")
async def create_job(file: UploadFile = File(...)):
    """上传视频，启动处理任务"""
    job_id = uuid.uuid4().hex[:12]
    job_dir = JOBS_DIR / job_id
    job_dir.mkdir(parents=True, exist_ok=True)

    original_name = file.filename or "video.mp4"
    suffix = Path(original_name).suffix or ".mp4"
    video_path = job_dir / f"video{suffix}"
    with open(video_path, "wb") as f:
        shutil.copyfileobj(file.file, f)

    JOBS[job_id] = {
        "queue": asyncio.Queue(),
        "status": "running",
        "markdown": None,
        "error": None,
        "done": False,
        "dir": str(job_dir),
        "filename": original_name,
    }
    asyncio.create_task(run_pipeline(job_id, video_path, job_dir))
    return {"job_id": job_id}


@app.get("/api/history")
async def get_history():
    """工作历史列表"""
    return _load_history()


@app.get("/api/jobs/{job_id}")
async def get_job(job_id: str):
    """重新打开某条历史：返回其 markdown 与统计"""
    # 优先内存，其次从磁盘读取产物
    job = JOBS.get(job_id)
    md_path = JOBS_DIR / job_id / "operation_guide.md"
    if job and job.get("markdown"):
        markdown = job["markdown"]
        stats = job.get("stats", {})
    elif md_path.exists():
        markdown = md_path.read_text(encoding="utf-8")
        entry = next((e for e in _load_history() if e["job_id"] == job_id), {})
        stats = entry.get("stats", {})
    else:
        raise HTTPException(404, "任务不存在或已清理")
    return {"job_id": job_id, "markdown": markdown, "stats": stats}


@app.delete("/api/history/{job_id}")
async def delete_history(job_id: str):
    """删除一条历史记录及其产物"""
    entries = [e for e in _load_history() if e.get("job_id") != job_id]
    _save_history(entries)
    job_dir = JOBS_DIR / job_id
    if job_dir.exists():
        shutil.rmtree(job_dir, ignore_errors=True)
    JOBS.pop(job_id, None)
    return {"ok": True}


@app.get("/api/jobs/{job_id}/events")
async def job_events(job_id: str):
    """SSE 推送进度事件"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")

    async def gen():
        while True:
            event = await job["queue"].get()
            if event is None:
                yield "event: end\ndata: {}\n\n"
                break
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"

    return StreamingResponse(gen(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache",
                                      "X-Accel-Buffering": "no"})


@app.get("/api/jobs/{job_id}/files/{path:path}")
async def job_file(job_id: str, path: str):
    """访问任务产物（截图等）"""
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")
    target = (Path(job["dir"]) / path).resolve()
    if not str(target).startswith(job["dir"]) or not target.exists():
        raise HTTPException(404, "文件不存在")
    return FileResponse(target)


@app.post("/api/export")
async def export_pdf(payload: dict):
    """把编辑后的 Markdown 导出为 PDF"""
    job_id = payload.get("job_id")
    markdown = payload.get("markdown", "")
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(404, "任务不存在")

    job_dir = Path(job["dir"])
    md_path = job_dir / "operation_guide.md"
    md_path.write_text(markdown, encoding="utf-8")

    loop = asyncio.get_event_loop()
    agent = VideoAnalyzerAgent()
    pdf_path = job_dir / "operation_guide.pdf"
    await loop.run_in_executor(None, agent.generate_pdf, str(md_path), str(pdf_path))

    return FileResponse(pdf_path, media_type="application/pdf",
                        filename="operation_guide.pdf")


@app.get("/api/health")
async def health():
    return {"ok": True}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000)
