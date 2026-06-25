import { useState, useRef, useMemo, useEffect } from 'react'
import { marked } from 'marked'

// 把秒数格式化成 "X分XX秒" / "XX秒"
function fmtDuration(sec) {
  if (!sec && sec !== 0) return '—'
  if (sec < 60) return `${sec}秒`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return s ? `${m}分${s}秒` : `${m}分钟`
}

function fmtDate(ts) {
  const d = new Date(ts * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 处理流程的步骤定义（顺序与后端 _emit 的 stage 对应）
const STAGES = [
  { key: 'subtitle', label: '语音转写', desc: '从视频提取语音，生成带时间戳的字幕' },
  { key: 'analyze', label: '识别操作步骤', desc: 'AI 理解字幕语义，拆解出操作步骤' },
  { key: 'screenshot', label: '截取关键画面', desc: '在每步最佳时间点抽帧截图' },
  { key: 'enhance', label: 'AI 看图增强', desc: '对低自信度步骤看图修正描述' },
  { key: 'document', label: '整合成文档', desc: '汇总步骤、截图、字幕，生成图文初稿' },
]

// StepFun 阶梯母题的品牌标记
function BrandMark({ size = 26 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <defs>
        <linearGradient id="sf-grad" x1="1.6" y1="1.9" x2="18.3" y2="22" gradientUnits="userSpaceOnUse">
          <stop stopColor="#01A9FF" />
          <stop offset="1" stopColor="#0160FF" />
        </linearGradient>
      </defs>
      <path
        fill="url(#sf-grad)"
        fillRule="evenodd"
        d="M22.012 0h1.032v.927H24v.968h-.956V3.78h-1.032V1.896h-1.878v-.97h1.878V0zM2.6 12.371V1.87h.969v10.502h-.97zm10.423.66h10.95v.918h-6.208v9.579h-4.742V13.03zM5.629 3.333v12.356H0v4.51h10.386V8L20.859 8l-.003-4.668-15.227.001z"
      />
    </svg>
  )
}

export default function App() {
  const [phase, setPhase] = useState('upload') // upload | processing | editor
  const [jobId, setJobId] = useState(null)
  const [stageStatus, setStageStatus] = useState({}) // key -> running|done
  const [stageData, setStageData] = useState({}) // key -> 该阶段附带的数据
  const [markdown, setMarkdown] = useState('')
  const [stats, setStats] = useState(null)
  const [error, setError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [copied, setCopied] = useState(false)
  const [history, setHistory] = useState([])
  const [showHistory, setShowHistory] = useState(false)
  const fileRef = useRef(null)

  async function loadHistory() {
    try {
      const res = await fetch('/api/history')
      if (res.ok) setHistory(await res.json())
    } catch { /* ignore */ }
  }
  useEffect(() => { loadHistory() }, [])

  // 打开一条历史记录
  async function openHistory(jobId) {
    try {
      const res = await fetch(`/api/jobs/${jobId}`)
      if (!res.ok) throw new Error('该记录已清理')
      const data = await res.json()
      setJobId(jobId)
      setMarkdown(data.markdown)
      setStats(data.stats)
      setShowHistory(false)
      setPhase('editor')
    } catch (e) {
      alert(e.message)
    }
  }

  async function deleteHistory(jobId, e) {
    e.stopPropagation()
    await fetch(`/api/history/${jobId}`, { method: 'DELETE' })
    loadHistory()
  }

  async function handleUpload(file) {
    if (!file) return
    setError('')
    setPhase('processing')
    setStageStatus({})
    setStageData({})
    try {
      const fd = new FormData()
      fd.append('file', file)
      const res = await fetch('/api/jobs', { method: 'POST', body: fd })
      if (!res.ok) throw new Error('上传失败')
      const { job_id } = await res.json()
      setJobId(job_id)
      listenEvents(job_id)
    } catch (e) {
      setError(e.message)
      setPhase('upload')
    }
  }

  function listenEvents(id) {
    const es = new EventSource(`/api/jobs/${id}/events`)
    es.onmessage = (ev) => {
      const data = JSON.parse(ev.data)
      if (data.stage === 'error') {
        setError(data.message || '处理出错')
        setPhase('upload')
        es.close()
        return
      }
      if (data.stage === 'complete') {
        setMarkdown(data.markdown || '')
        setStats(data.stats || null)
        loadHistory()
        setTimeout(() => setPhase('editor'), 500)
        es.close()
        return
      }
      setStageStatus((prev) => ({ ...prev, [data.stage]: data.status }))
      // 把事件里除 stage/status 外的数据存起来给该阶段展示
      const { stage, status, ...rest } = data
      if (Object.keys(rest).length) {
        setStageData((prev) => ({ ...prev, [stage]: { ...prev[stage], ...rest } }))
      }
    }
    es.addEventListener('end', () => es.close())
    es.onerror = () => es.close()
  }

  const previewHtml = useMemo(() => {
    if (!markdown) return ''
    const rewritten = markdown.replace(
      /\]\(images\//g,
      `](/api/jobs/${jobId}/files/images/`
    )
    return marked.parse(rewritten)
  }, [markdown, jobId])

  async function copyMarkdown() {
    await navigator.clipboard.writeText(markdown)
    setCopied(true)
    setTimeout(() => setCopied(false), 1500)
  }

  async function exportPdf() {
    setExporting(true)
    try {
      const res = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_id: jobId, markdown }),
      })
      if (!res.ok) throw new Error('导出失败')
      const blob = await res.blob()
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'operation_guide.pdf'
      a.click()
      URL.revokeObjectURL(url)
    } catch (e) {
      alert(e.message)
    } finally {
      setExporting(false)
    }
  }

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <BrandMark />
          <span className="brand-name">视频转操作文档</span>
          <span className="brand-by">Powered by step-3.7-flash</span>
        </div>
        <div className="actions">
          {phase === 'editor' && (
            <>
              <button onClick={copyMarkdown}>{copied ? '已复制 ✓' : '复制 Markdown'}</button>
              <button className="primary" onClick={exportPdf} disabled={exporting}>
                {exporting ? '生成中…' : '导出 PDF'}
              </button>
              <button className="ghost" onClick={() => { setPhase('upload'); setMarkdown(''); setStats(null) }}>
                新建
              </button>
            </>
          )}
          <button className="ghost" onClick={() => setShowHistory(true)}>
            🕘 历史{history.length ? ` (${history.length})` : ''}
          </button>
        </div>
      </header>

      {showHistory && (
        <HistoryDrawer
          history={history}
          onClose={() => setShowHistory(false)}
          onOpen={openHistory}
          onDelete={deleteHistory}
        />
      )}

      {phase === 'upload' && (
        <UploadView fileRef={fileRef} onUpload={handleUpload} error={error} />
      )}

      {phase === 'processing' && (
        <ProcessingView stageStatus={stageStatus} stageData={stageData} />
      )}

      {phase === 'editor' && stats && <StatsBar stats={stats} />}

      {phase === 'editor' && (
        <div className="editor-layout">
          <div className="pane editor-pane">
            <div className="pane-title">
              <span className="dot dot-edit" /> Markdown 编辑器
            </div>
            <textarea
              className="md-editor"
              value={markdown}
              onChange={(e) => setMarkdown(e.target.value)}
              spellCheck={false}
            />
          </div>
          <div className="pane preview-pane">
            <div className="pane-title">
              <span className="dot dot-preview" /> 实时预览
            </div>
            <div className="md-preview" dangerouslySetInnerHTML={{ __html: previewHtml }} />
          </div>
        </div>
      )}
    </div>
  )
}

function UploadView({ fileRef, onUpload, error }) {
  const [dragOver, setDragOver] = useState(false)
  return (
    <div className="upload-view">
      <div className="hero">
        <h1 className="hero-title">把操作视频<span className="grad-text">一键变成</span>图文文档</h1>
        <p className="hero-sub">语音转写 · AI 拆解步骤 · 自动截图 · 看图增强 · 生成可编辑初稿</p>
      </div>
      <div
        className={`dropzone ${dragOver ? 'over' : ''}`}
        onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => { e.preventDefault(); setDragOver(false); onUpload(e.dataTransfer.files[0]) }}
        onClick={() => fileRef.current?.click()}
      >
        <div className="dz-icon"><BrandMark size={40} /></div>
        <div className="dz-text">拖入视频，或点击选择</div>
        <div className="dz-hint">支持 MP4 等格式 · 单文件 ≤ 128MB</div>
        <input ref={fileRef} type="file" accept="video/*" hidden
          onChange={(e) => onUpload(e.target.files[0])} />
      </div>
      {error && <div className="error-banner">⚠️ {error}</div>}
    </div>
  )
}

function ModelBadge({ model }) {
  if (!model) return null
  return <span className="model-badge"><span className="mb-dot" />{model}</span>
}

function ProcessingView({ stageStatus, stageData }) {
  return (
    <div className="processing-view">
      <div className="proc-card">
        <div className="proc-head">
          <span className="proc-pulse" />
          <h2>正在解析视频…</h2>
        </div>
        <ul className="stage-list">
          {STAGES.map((s, i) => {
            const st = stageStatus[s.key]
            const data = stageData[s.key] || {}
            const isDone = st === 'done'
            const isRunning = st === 'running'
            const isPending = !st
            return (
              <li key={s.key}
                className={`stage ${isDone ? 'done' : ''} ${isRunning ? 'running' : ''} ${isPending ? 'pending' : ''}`}>
                <div className="stage-row">
                  <span className="stage-icon">
                    {isDone ? '✓' : isRunning ? <span className="spinner" /> : i + 1}
                  </span>
                  <span className="stage-text">
                    <span className="stage-label">
                      {s.label}
                      {(isRunning || isDone) && <ModelBadge model={data.model} />}
                    </span>
                    <span className="stage-desc">{s.desc}</span>
                  </span>
                </div>
                {/* 各阶段完成后展开真实结果 */}
                {s.key === 'subtitle' && isDone && data.subtitles && (
                  <StageResult title={`转写出 ${data.count} 句字幕`}>
                    <div className="subtitle-box">
                      {data.subtitles.map((line, idx) => (
                        <div className="sub-line" key={idx}>
                          <span className="sub-time">{line.time}</span>
                          <span className="sub-text">{line.text}</span>
                        </div>
                      ))}
                    </div>
                  </StageResult>
                )}
                {s.key === 'analyze' && isDone && data.steps && (
                  <StageResult title={`识别出 ${data.count} 个操作步骤`}>
                    <ol className="step-result">
                      {data.steps.map((st2) => (
                        <li key={st2.step}>
                          <span className="t">[{st2.time}]</span>
                          <span className="st-title">{st2.title}</span>
                          {typeof st2.confidence === 'number' && (
                            <ConfidenceChip value={st2.confidence} />
                          )}
                        </li>
                      ))}
                    </ol>
                  </StageResult>
                )}
                {s.key === 'screenshot' && isDone && (
                  <StageResult title={`已截取 ${data.total ?? ''} 张关键画面`} muted />
                )}
                {s.key === 'enhance' && isDone && (
                  <StageResult
                    title={data.enhanced?.length
                      ? `AI 看图修正了 ${data.enhanced.length} 处描述`
                      : '无需修正，原描述已足够准确'}
                    muted={!data.enhanced?.length}>
                    {data.enhanced?.length > 0 && (
                      <ul className="rewrite-list">
                        {data.enhanced.map((e, idx) => (
                          <li key={idx}>
                            <span className="rw-before">{e.before}</span>
                            <span className="rw-arrow">→</span>
                            <span className="rw-after">{e.after}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </StageResult>
                )}
                {s.key === 'document' && isDone && (
                  <StageResult title={`已整合生成 ${data.chars ?? ''} 字初稿，即将进入编辑器`} muted />
                )}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

function StageResult({ title, children, muted }) {
  return (
    <div className={`stage-result ${muted ? 'muted' : ''}`}>
      <div className="sr-title">{title}</div>
      {children}
    </div>
  )
}

function ConfidenceChip({ value }) {
  const level = value >= 0.8 ? 'high' : value >= 0.6 ? 'mid' : 'low'
  return <span className={`conf conf-${level}`}>{Math.round(value * 100)}%</span>
}

// 把 token 数格式化成 12.3k / 1234
function fmtTokens(n) {
  if (n == null) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`
}

// 完成后的统计条：视频时长 / 用时 / 字数 / 图数 / token 消耗
function StatsBar({ stats }) {
  const items = [
    { icon: '🎬', label: '视频时长', value: fmtDuration(stats.video_seconds) },
    { icon: '⏱️', label: '处理用时', value: fmtDuration(stats.elapsed_seconds) },
    { icon: '📝', label: '生成字数', value: `${stats.chars} 字` },
    { icon: '🖼️', label: '配图数量', value: `${stats.images} 张` },
    {
      icon: '🎯', label: 'Token 消耗',
      value: fmtTokens(stats.tokens_total),
      hint: stats.tokens_total != null
        ? `输入 ${fmtTokens(stats.tokens_input)} · 输出 ${fmtTokens(stats.tokens_output)}`
        : null,
    },
  ]
  return (
    <div className="stats-bar">
      <span className="stats-done">✓ 初稿已生成</span>
      <div className="stats-items">
        {items.map((it) => (
          <div className="stat-item" key={it.label} title={it.hint || ''}>
            <span className="stat-icon">{it.icon}</span>
            <span className="stat-val">{it.value}</span>
            <span className="stat-label">{it.label}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

// 工作历史抽屉
function HistoryDrawer({ history, onClose, onOpen, onDelete }) {
  return (
    <div className="drawer-mask" onClick={onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <span>工作历史</span>
          <button className="ghost drawer-x" onClick={onClose}>✕</button>
        </div>
        {history.length === 0 ? (
          <div className="drawer-empty">还没有记录，上传一个视频试试吧</div>
        ) : (
          <ul className="hist-list">
            {history.map((h) => (
              <li key={h.job_id} className="hist-item" onClick={() => onOpen(h.job_id)}>
                <div className="hist-main">
                  <div className="hist-title">{h.title}</div>
                  <div className="hist-meta">
                    <span>{fmtDate(h.created_at)}</span>
                    <span className="hist-sep">·</span>
                    <span>{h.stats?.chars} 字</span>
                    <span className="hist-sep">·</span>
                    <span>{h.stats?.images} 图</span>
                    <span className="hist-sep">·</span>
                    <span>{fmtTokens(h.stats?.tokens_total)} tokens</span>
                    <span className="hist-sep">·</span>
                    <span>用时 {fmtDuration(h.stats?.elapsed_seconds)}</span>
                  </div>
                  <div className="hist-file">{h.filename}</div>
                </div>
                <button className="hist-del" onClick={(e) => onDelete(h.job_id, e)} title="删除">🗑</button>
              </li>
            ))}
          </ul>
        )}
      </aside>
    </div>
  )
}
