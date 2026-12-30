import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, ExternalLink, LoaderCircle, RefreshCw, Sparkles } from 'lucide-react'
import { post } from '../lib/api'

type GeminiStatus = {
  state: 'idle' | 'login' | 'checking' | 'connected' | 'signed_out' | 'missing' | 'error'
  connected: boolean
  browser: string
  detail: string
  limit: number
  running: number
  queued: number
}

type Action = 'status' | 'login' | 'check'
type Scene = 'text' | 'image'
const models = [
  { scene: 'text', label: 'Gemini 内置文本', id: 'gemini-desktop:gemini-web' },
  { scene: 'image', label: 'Gemini 内置文生图', id: 'gemini-desktop:gemini-web-image' },
] as const

export default function GeminiSettings({ connected, defaults, onDefault, onChanged }: {
  connected: boolean
  defaults: Record<Scene, string>
  onDefault: (scene: Scene, model: string) => Promise<void>
  onChanged: () => Promise<void>
}) {
  const [info, setInfo] = useState<GeminiStatus>()
  const [busy, setBusy] = useState<Action | 'limit' | 'close'>()
  const [manualClose, setManualClose] = useState(false)
  const [error, setError] = useState('')
  const sequence = useRef(0)

  const update = useCallback(async (action: Action | 'close', limit?: number) => {
    const id = ++sequence.current
    if (action !== 'status' || limit) setBusy(limit ? 'limit' : action)
    try {
      if (action === 'close') {
        const closed = await window.shotfilmDesktop?.closeGeminiLoginWindow?.().catch(() => false)
        if (id !== sequence.current) return
        setManualClose(!closed)
      }
      let next = await post<GeminiStatus>('/models/desktop-gemini', { action: action === 'close' ? 'status' : action, limit })
      if (id !== sequence.current) return
      if (action === 'status' && connected && next.state === 'idle' && !next.running) {
        setBusy('check')
        next = await post<GeminiStatus>('/models/desktop-gemini', { action: 'check' })
      }
      if (id !== sequence.current) return
      if (next.state !== 'login') setManualClose(false)
      setInfo(next)
      setError('')
      if (['connected', 'signed_out', 'missing'].includes(next.state) && next.connected !== connected) await onChanged()
    } catch (e) {
      if (id === sequence.current) setError(e instanceof Error ? e.message : '连接失败，请稍后重试')
    } finally {
      if (id === sequence.current) setBusy(undefined)
    }
  }, [connected, onChanged])

  useEffect(() => {
    void update('status')
    return () => { sequence.current++ }
  }, [update])
  const loginOpen = info?.state === 'login'
  const checking = info?.state === 'checking' || busy === 'check'
  const waiting = loginOpen || checking
  useEffect(() => {
    if (!info || busy || (!waiting && (error || !info.connected))) return
    const timer = setTimeout(() => void update('status'), waiting && !error ? 1200 : 3000)
    return () => clearTimeout(timer)
  }, [info, busy, error, waiting, update])

  const missing = info?.state === 'missing'
  const ready = info?.state === 'connected' && info.connected && !waiting && !error
  const disabled = !!busy || waiting || missing
  const state = loginOpen ? '等待关闭登录窗口' : checking ? '正在检查'
    : missing ? '缺少浏览器' : error || info?.state === 'error' ? '需要检查' : ready ? '已连接' : '未登录'
  const hint = loginOpen
    ? manualClose ? '请手动关闭 ShotFilm 打开的 Gemini 登录窗口，关闭后会自动检查连接。'
      : '看到 Gemini 对话框后，关闭专用登录窗口即可开始检查。关闭窗口会保留登录状态。'
    : checking ? '正在验证 Gemini 登录状态，请稍候，无需重复登录。'
    : missing ? '需要 Chrome 或 Edge 浏览器，安装后点击上方「一键配置 Gemini」重新检测。'
    : ready ? '已验证网页登录，生成受账号额度和网络影响。项目和节点中单独选定的模型优先。'
    : `首次使用会打开专用的 ${info?.browser || '浏览器'} 窗口。登录后关掉窗口，以后无需单独启动插件或服务。`

  return (
    <div className="sh-set-card sh-gemini">
      <div className="sh-set-card-head">
        <Sparkles size={17} aria-hidden />
        <b>Gemini 内置</b>
        <span role="status" className={`sh-set-badge ${ready ? 'ok' : 'muted'}`}>{state}</span>
        <span className="sh-grow" />
        {loginOpen ? window.shotfilmDesktop?.closeGeminiLoginWindow && !manualClose && (
          <button type="button" className="sh-set-btn sm primary" disabled={!!busy} onClick={() => void update('close')}>
            <Check size={13} />{busy === 'close' ? '正在关闭登录窗口' : '已登录，关闭窗口并检查'}
          </button>
        ) : checking ? <LoaderCircle className="sh-set-spin" size={15} aria-hidden /> : (
          <>
            <button type="button" className="sh-set-btn sm" disabled={disabled || !!info?.running}
              onClick={() => void update(info ? 'check' : 'status')}>
              <RefreshCw size={13} />{info ? '检查连接' : '刷新'}
            </button>
            <button type="button" className={`sh-set-btn sm ${ready ? '' : 'primary'}`}
              disabled={!info || disabled || !!info.running || !!info.queued} onClick={() => void update('login')}>
              <ExternalLink size={13} />{ready ? '管理账号' : '登录 Gemini'}
            </button>
          </>
        )}
      </div>
      <p className="sh-gemini-hint">{hint}</p>
      {(error || (!checking && info?.detail)) && <div role="alert" className="sh-set-note warn">{error || info?.detail}</div>}
      {info && (
        <section className="sh-gemini-limit" aria-label="并发设置">
          <div className="sh-gemini-line">
            <b>并发上限 <strong>{info.limit} 路</strong></b>
            <span aria-live="polite">运行中 {info.running}　排队中 {info.queued}</span>
          </div>
          <div className="sh-gemini-steps" role="group" aria-label="同时处理的任务数">
            {Array.from({ length: 10 }, (_, index) => index + 1).map(n => (
              <button type="button" key={n} disabled={!!busy} aria-pressed={n === info.limit}
                aria-label={`${n} 路`} onClick={() => { if (n !== info.limit) void update('status', n) }}>{n}</button>
            ))}
          </div>
          <p className="sh-gemini-hint">
            {info.running > info.limit ? '已调低上限。正在运行的任务会继续，空出名额后再开始下一项。'
              : '文本和生图共用上限，默认 5 路。并发越高越占内存，实际速度和额度由 Gemini 账号决定。'}
          </p>
        </section>
      )}
      {models.map(model => (
        <div key={model.id} className="sh-gemini-line sh-gemini-model">
          <span>{model.label}</span>
          {ready && defaults[model.scene] === model.id
            ? <span className="sh-gemini-current"><Check size={13} />当前默认</span>
            : <button type="button" className="sh-set-btn sm" disabled={!ready || !!busy}
              onClick={() => void onDefault(model.scene, model.id)}>
              {model.scene === 'text' ? '设为默认文本' : '设为默认生图'}
            </button>}
        </div>
      ))}
    </div>
  )
}
