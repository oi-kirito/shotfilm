import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { getServerAddress, setApiBase } from '../lib/api'

const LAST_TRIED_KEY = 'sf_setup_last_address'
const PROBE_TIMEOUT_MS = 8000

/* 内网 / 本机地址默认走 http，其余默认 https */
function isLocalHost(host: string) {
  return (
    /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host) ||
    /^\[?::1\]?$/.test(host) ||
    /\.local$/i.test(host)
  )
}

/** 把用户随手输入的地址整理成 http(s)://host[:port][/path]，去掉末尾的 / 和 /api/v1 */
function normalizeAddress(input: string): { url?: string; error?: string } {
  let value = input.trim().replace(/\s+/g, '')
  if (!value) return { error: '请输入服务器地址' }
  value = value.replace(/^(https?):\/(?!\/)/i, '$1://')
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) {
    const host = value.split(/[/:]/)[0]
    value = `${isLocalHost(host) ? 'http' : 'https'}://${value}`
  }
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return { error: '地址格式不正确，例如 https://shotfilm.example.com 或 192.168.1.10:8000' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: '只支持 http:// 或 https:// 开头的地址' }
  }
  if (!parsed.hostname) return { error: '地址里缺少主机名，例如 shotfilm.example.com' }
  const path = parsed.pathname.replace(/\/+$/, '').replace(/\/api\/v1$/i, '')
  return { url: `${parsed.protocol}//${parsed.host}${path}` }
}

type Probe = { ok: true; version?: string } | { ok: false; reason: string }

async function probeServer(url: string): Promise<Probe> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
  try {
    const res = await fetch(`${url}/api/v1/health`, { cache: 'no-store', signal: controller.signal })
    if (!res.ok) {
      return {
        ok: false,
        reason: res.status === 404
          ? '这个地址能访问，但不是 ShotFilm 服务（找不到健康检查接口）。请确认端口和路径是否正确。'
          : `服务器返回了错误（${res.status}），请稍后重试或检查服务端日志。`,
      }
    }
    const data = (await res.json().catch(() => null)) as { ok?: boolean; version?: string } | null
    if (!data || data.ok !== true) {
      return { ok: false, reason: '这个地址能访问，但返回的不是 ShotFilm 服务的响应。请确认地址是否填错。' }
    }
    return { ok: true, version: data.version }
  } catch {
    if (controller.signal.aborted) {
      return { ok: false, reason: `连接超时（${PROBE_TIMEOUT_MS / 1000} 秒内没有响应）。请确认服务器已启动、网络能访问该地址。` }
    }
    return {
      ok: false,
      reason: '无法连接到这个地址。请检查：地址和端口是否正确、服务器是否已启动、是否需要把 https 改成 http（或反过来）。',
    }
  } finally {
    window.clearTimeout(timer)
  }
}

function readLastTried() {
  try {
    return localStorage.getItem(LAST_TRIED_KEY) || getServerAddress() || ''
  } catch {
    return ''
  }
}

/* 服务端默认端口是 8000；服务装在本机时点一下就能填好 */
const EXAMPLES = ['http://127.0.0.1:8000']

export default function DesktopSetup() {
  const [address, setAddress] = useState(readLastTried)
  const [phase, setPhase] = useState<'idle' | 'checking' | 'saving' | 'done'>('idle')
  const [error, setError] = useState('')
  /* 探测失败但地址格式没问题时，允许用户坚持使用（比如服务端屏蔽了健康检查） */
  const [failedUrl, setFailedUrl] = useState('')
  const [okVersion, setOkVersion] = useState('')
  const busyRef = useRef(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const busy = phase !== 'idle'

  useEffect(() => {
    const input = inputRef.current
    if (!input) return
    input.focus()
    input.select()
  }, [])

  async function persist(url: string) {
    setPhase('saving')
    try {
      await window.shotfilmDesktop?.setServerAddress?.(url)
      setApiBase(url)
      setPhase('done')
      window.location.reload()
    } catch (err) {
      const raw = String((err as Error)?.message || '')
      setError(/[\u4e00-\u9fa5]/.test(raw) ? raw : '保存地址失败，请重新打开 ShotFilm 后再试。')
      setPhase('idle')
      busyRef.current = false
    }
  }

  async function save(event?: FormEvent) {
    event?.preventDefault()
    if (busyRef.current) return
    const { url, error: formatError } = normalizeAddress(address)
    setFailedUrl('')
    setOkVersion('')
    if (!url) {
      setError(formatError || '地址格式不正确')
      inputRef.current?.focus()
      return
    }
    busyRef.current = true
    setError('')
    setAddress(url)
    try {
      localStorage.setItem(LAST_TRIED_KEY, url)
    } catch {
      /* 记不住上次填写的地址不影响连接 */
    }
    setPhase('checking')
    const result = await probeServer(url)
    if (!result.ok) {
      setError(result.reason)
      setFailedUrl(url)
      setPhase('idle')
      busyRef.current = false
      inputRef.current?.focus()
      return
    }
    setOkVersion(result.version || '')
    await persist(url)
  }

  async function useAnyway() {
    if (busyRef.current || !failedUrl) return
    busyRef.current = true
    setError('')
    await persist(failedUrl)
  }

  /* 中文输入法选词时按回车只是上屏，不提交 */
  function guardImeEnter(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault()
  }

  const label =
    phase === 'checking' ? '正在连接服务器…' : phase === 'saving' || phase === 'done' ? '连接成功，正在进入…' : '连接'

  return (
    <main className="sf-desktop-setup sh-auth">
      <form className="sh-auth-card" onSubmit={save} onKeyDown={guardImeEnter} noValidate>
        <h1>连接 ShotFilm 服务器</h1>
        <p className="sh-auth-sub">桌面端只负责连接已有的 ShotFilm 服务，不提供离线模式。</p>

        {okVersion && phase !== 'idle' ? (
          <div className="sh-auth-ok" role="status">已连上服务器（版本 {okVersion}），正在进入…</div>
        ) : null}
        {error ? (
          <div className="sh-auth-alert" role="alert">
            <span className="sh-auth-alert-tx">{error}</span>
          </div>
        ) : null}

        <div className="sf-field">
          <label className="sf-label" htmlFor="sf-setup-address">服务器地址</label>
          <input
            ref={inputRef}
            id="sf-setup-address"
            className="sf-input"
            value={address}
            onChange={(event) => {
              setAddress(event.target.value)
              if (error) setError('')
              if (failedUrl) setFailedUrl('')
            }}
            placeholder="https://shotfilm.example.com 或 192.168.1.10:8000"
            spellCheck={false}
            autoComplete="url"
            inputMode="url"
            disabled={busy}
            aria-invalid={error ? true : undefined}
          />
          <p className="sh-auth-hint">不写 http(s):// 也可以：本机和内网地址自动用 http，其余用 https。</p>
          <div className="sh-auth-chips" aria-label="常用地址">
            {EXAMPLES.map((item) => (
              <button
                key={item}
                type="button"
                disabled={busy}
                title={`填入 ${item}`}
                onClick={() => {
                  setAddress(item)
                  setError('')
                  setFailedUrl('')
                  inputRef.current?.focus()
                }}
              >
                本机默认 {item.replace(/^https?:\/\//, '')}
              </button>
            ))}
          </div>
        </div>

        <div className="sh-auth-actions">
          <button className="sf-btn primary" type="submit" disabled={busy || !address.trim()} aria-busy={busy}>
            {busy && <span className="sf-spin" />}
            {label}
          </button>
          {failedUrl && !busy ? (
            <button className="sf-btn" type="button" onClick={useAnyway} title="跳过连通性检查，直接使用这个地址">
              仍然使用
            </button>
          ) : null}
        </div>
        {/* q1126u：「仍然使用」是做什么的原来只写在悬停提示里 */}
        {failedUrl && !busy ? (
          <p className="sh-auth-hint">确定地址没填错、只是检查没通过（比如服务器关了健康检查）时，可以点「仍然使用」直接进入。</p>
        ) : null}
        <p className="sh-auth-hint">地址会保存在本机，下次启动自动连接。</p>
      </form>
    </main>
  )
}
