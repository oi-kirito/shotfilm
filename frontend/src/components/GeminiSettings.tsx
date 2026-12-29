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
  const [busy, setBusy] = useState<Action | 'limit'>()
  const [error, setError] = useState('')
  const sequence = useRef(0)

  const update = useCallback(async (action: Action, limit?: number) => {
    const id = ++sequence.current
    if (action !== 'status' || limit) setBusy(limit ? 'limit' : action)
    try {
      const next = await post<GeminiStatus>('/models/desktop-gemini', { action, limit })
      if (id !== sequence.current) return
      setInfo(next)
      setError('')
      if (next.connected !== connected) await onChanged()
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
  const waiting = info?.state === 'login' || info?.state === 'checking'
  useEffect(() => {
    if (!info || busy || error || (!waiting && !info.connected)) return
    const timer = setTimeout(() => void update('status'), waiting ? 1200 : 3000)
    return () => clearTimeout(timer)
  }, [info, busy, error, waiting, update])

  const missing = info?.state === 'missing'
  const ready = info?.connected && !waiting && info.state !== 'error' && !error
  const disabled = !!busy || waiting || missing
  const state = info?.state === 'login' ? '等待登录' : info?.state === 'checking' || busy === 'check' ? '正在检查'
    : missing ? '缺少浏览器' : error || info?.state === 'error' ? '需要检查' : ready ? '已连接' : '未登录'
  const hint = info?.state === 'login' ? '在专用窗口完成 Google 登录，看到 Gemini 对话框后关闭该窗口。ShotFilm 会自动检查连接。'
    : missing ? '需要 Chrome 或 Edge 浏览器，安装后请重启 ShotFilm。'
    : ready ? '选用内置模型后自动连接，无需浏览器插件。项目和节点中单独选定的模型优先。'
    : `首次使用会打开专用的 ${info?.browser || '浏览器'} 窗口。登录后关掉窗口，以后无需单独启动插件或服务。`

  return (
    <div className="sh-set-card sh-gemini">
      <div className="sh-set-card-head">
        <Sparkles size={17} aria-hidden />
        <b>Gemini 内置</b>
        <span role="status" className={`sh-set-badge ${ready ? 'ok' : 'muted'}`}>{state}</span>
        <span className="sh-grow" />
        <button type="button" className="sh-set-btn sm" disabled={disabled || !!info?.running}
          onClick={() => void update(info ? 'check' : 'status')}>
          {busy === 'check' || waiting ? <LoaderCircle className="sh-set-spin" size={13} /> : <RefreshCw size={13} />}
          {info ? '检查连接' : '刷新'}
        </button>
        <button type="button" className={`sh-set-btn sm ${ready ? '' : 'primary'}`}
          disabled={!info || disabled || !!info.running || !!info.queued} onClick={() => void update('login')}>
          <ExternalLink size={13} />{ready ? '管理账号' : '登录 Gemini'}
        </button>
      </div>
      <p className="sh-gemini-hint">{hint}</p>
      {(error || info?.detail) && <div role="alert" className="sh-set-note warn">{error || info?.detail}</div>}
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
