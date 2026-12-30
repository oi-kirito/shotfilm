import { useEffect, useRef, useState } from 'react'
import { Check, Copy, Link2, LoaderCircle, Monitor } from 'lucide-react'
import { get, post } from '../lib/api'
import { REFRESH_MODELS_EVENT } from '../lib/settingsEvents'
import '../styles/gemini-link.css'

type Permissions = { gemini_enabled: boolean; codex_enabled: boolean }
type WebAccount = Permissions & { account: string; online: boolean; detail?: string }
type LinkStatus = {
  paired: boolean; online: boolean; connected: boolean; codex_connected: boolean; accounts?: WebAccount[]; detail?: string
}
const base = '/models/gemini-link'
const validCode = (value: string) => /^[A-Z0-9]{16}$/.test(value)

function DevicePermissions({ info, user, busy, onSave, onReset }: {
  info: LinkStatus; user?: WebAccount; busy: boolean; onSave: (permissions: Permissions) => void; onReset?: () => void
}) {
  const [gemini, setGemini] = useState(user ? user.gemini_enabled : info.connected || !info.codex_connected)
  const [codex, setCodex] = useState(user?.codex_enabled ?? false)
  const changed = !user || gemini !== user.gemini_enabled || codex !== user.codex_enabled
  return (
    <div className="sh-gemini-link-row">
      <label><input type="checkbox" aria-label="授权 Gemini" checked={gemini} disabled={busy}
        onChange={e => setGemini(e.target.checked)} />Gemini{!info.connected && ' · 未就绪'}</label>
      <label><input type="checkbox" aria-label="授权 Codex" checked={codex} disabled={busy}
        onChange={e => setCodex(e.target.checked)} />Codex{!info.codex_connected && ' · 未就绪'}</label>
      {!gemini && !codex && <span>请至少选择一项</span>}
      {onReset && <button type="button" className="sh-set-btn sm" disabled={busy} onClick={onReset}>取消</button>}
      {changed && <button type="button" className="sh-set-btn sm primary" disabled={busy || (!gemini && !codex)}
        onClick={() => onSave({ gemini_enabled: gemini, codex_enabled: codex })}>
        {user ? '保存授权' : '确认授权'}
      </button>}
    </div>
  )
}

function Disconnect({ busy, onConfirm }: { busy: boolean; onConfirm: () => void }) {
  const [confirm, setConfirm] = useState(false)
  return <>
    {confirm && <><span>仅断开该网站账号，保留本机登录。</span>
      <button type="button" className="sh-set-btn sm" disabled={busy} onClick={() => setConfirm(false)}>取消</button></>}
    <button type="button" className="sh-set-btn sm danger" disabled={busy}
      onClick={() => confirm ? onConfirm() : setConfirm(true)}>{confirm ? '确认断开' : '断开连接'}</button>
  </>
}

export default function GeminiLink({ desktop, incomingCode = '' }: { desktop: boolean; incomingCode?: string }) {
  const canLaunch = !desktop && location.origin === 'https://mj.kiritoai.cn' && window.top === window
  const panel = useRef<HTMLElement>(null)
  const [manual, setManual] = useState(!canLaunch)
  const [autoInspect, setAutoInspect] = useState(desktop && validCode(incomingCode))
  const [info, setInfo] = useState<LinkStatus>()
  const [opened, setOpened] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [offline, setOffline] = useState(false)
  const [code, setCode] = useState(autoInspect ? incomingCode : '')
  const [remaining, setRemaining] = useState(0)
  const [account, setAccount] = useState('')
  const [copied, setCopied] = useState(false)
  const [adding, setAdding] = useState(false)
  const last = useRef<LinkStatus | undefined>(undefined)
  const users = info?.accounts || []
  const models = [info?.connected && (!desktop || users.some(u => u.online && u.gemini_enabled)) && '我的 Gemini',
    info?.codex_connected && (!desktop || users.some(u => u.online && u.codex_enabled)) && '我的 Codex'].filter(Boolean).join('、')
  const ready = info?.paired && info.online && !!models && !offline
  const waiting = !desktop && !!code
  const state = offline ? '状态未知' : !info ? '检查中' : account ? '等待确认' : !info.paired ? '未配对' : ready ? '已连接'
    : !info.online ? (desktop ? '网站离线' : '桌面版离线') : '等待授权或登录'

  function update(next: LinkStatus) {
    const previous = last.current
    if (!desktop && previous) {
      if (previous.paired && !next.paired) {
        setOpened(false)
        setManual(!canLaunch)
      }
      if (previous.paired !== next.paired || previous.online !== next.online ||
          previous.connected !== next.connected || previous.codex_connected !== next.codex_connected) {
        window.dispatchEvent(new Event(REFRESH_MODELS_EVENT))
      }
    }
    last.current = next
    setInfo(next)
    setOffline(false)
    if (!desktop && next.paired) {
      setCode('')
      setCopied(false)
    }
  }

  useEffect(() => {
    if (busy) return
    let stopped = false
    let pending = false
    async function refresh() {
      if (pending) return
      pending = true
      try {
        const next = await get<LinkStatus>(base + '/status')
        if (!stopped) update(next)
      } catch {
        if (!stopped) setOffline(true)
      } finally { pending = false }
    }
    if (!last.current) void refresh()
    const interval = window.setInterval(refresh, waiting ? 2000 : 10000)
    window.addEventListener('focus', refresh)
    return () => {
      stopped = true
      window.clearInterval(interval)
      window.removeEventListener('focus', refresh)
    }
  }, [busy, waiting])

  useEffect(() => {
    if (!waiting) return
    const end = Date.now() + remaining * 1000
    const timer = window.setInterval(() => {
      const seconds = Math.max(0, Math.ceil((end - Date.now()) / 1000))
      setRemaining(seconds)
      if (!seconds) setCode('')
    }, 1000)
    return () => window.clearInterval(timer)
  }, [waiting])

  useEffect(() => {
    if (!autoInspect || !info || busy) return
    setAutoInspect(false)
    setOpened(true)
    void run('inspect')
  }, [autoInspect, info, busy])

  useEffect(() => {
    if (incomingCode && opened) panel.current?.scrollIntoView?.({ block: 'nearest' })
  }, [incomingCode, opened, account, error])

  function launch(value: string) {
    if (canLaunch && validCode(value)) {
      try { location.assign('shotfilm-link://connect/' + value) }
      catch { setManual(true) }
    }
  }

  async function run(action: 'status' | 'code' | 'inspect' | 'pair' | 'permissions' | 'disconnect', permissions?: Permissions, target?: string) {
    setBusy(true)
    setError('')
    try {
      if (action === 'status') update(await get<LinkStatus>(base + '/status'))
      if (action === 'code') {
        const next = await post<{ code: string; expires_in: number }>(base + '/code')
        setRemaining(next.expires_in)
        setCode(next.code)
        setCopied(false)
        if (!manual) launch(next.code)
      }
      if (action === 'inspect') setAccount((await post<{ account: string }>(base + '/inspect', { code })).account)
      if (action === 'pair') {
        update(await post<LinkStatus>(base + '/pair', { code, ...permissions }))
        resetInput()
      }
      if (action === 'permissions') update(await post<LinkStatus>(base + '/permissions', { account: target, ...permissions }))
      if (action === 'disconnect') {
        if (desktop) {
          const next = await post<LinkStatus>(base + '/disconnect', { account: target })
          update(next)
          if (!next.paired) setOpened(false)
        } else {
          await post(base + '/disconnect')
          update({ paired: false, online: false, connected: false, codex_connected: false })
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '连接失败，请重试')
    } finally { setBusy(false) }
  }

  function resetInput() {
    setAccount('')
    setCode('')
    setAdding(false)
    setError('')
  }

  function toggle() {
    setOpened(!opened)
    setError('')
    if (opened && desktop) resetInput()
    if (!opened && !desktop && !info?.paired) {
      if (!code) void run('code')
      else if (!manual) launch(code)
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      setError('')
    } catch { setError('请选中配对码，手动复制。') }
  }

  return (
    <section ref={panel} className="sh-gemini-link" aria-label="个人桌面模型连接">
      <div className="sh-gemini-link-row">
        <Monitor size={15} aria-hidden />
        <b>个人桌面模型</b>
        <span role="status" className={'sh-set-badge ' + (ready ? 'ok' : info?.paired ? 'warn' : 'muted')}>{state}</span>
        <small>{desktop && users.length ? '已授权 ' + users.length + ' 个网站账号' : ready ? models : 'Gemini · Codex'}</small>
        {offline ? <button type="button" className="sh-set-btn sm" disabled={busy} onClick={() => void run('status')}>重新检查</button>
          : <button type="button" className="sh-set-btn sm" disabled={busy || !info} aria-expanded={opened} onClick={toggle}>
            {busy ? <LoaderCircle size={13} className="sh-set-spin" /> : <Link2 size={13} />}
            {opened ? '收起' : info?.paired ? '管理连接' : desktop ? '连接网页版' : canLaunch ? '连接本机' : '连接桌面模型'}
          </button>}
      </div>
      {info?.detail && <p>{info.detail}</p>}
      {opened && info && (desktop ? <>
        {!info.connected && !info.codex_connected && <p>请在上方一键配置并登录 Gemini 或 Codex。</p>}
        <p>各网站账号独立授权，使用本机已登录的模型账号和额度。登录凭据留在本机。</p>
        {busy && incomingCode && code === incomingCode && !account ? <p>正在核对网页账号…</p> : account ? <>
          <p>请确认 <strong>{account}</strong> 是你的网页账号。</p>
          <DevicePermissions info={info} busy={busy} onSave={permissions => void run('pair', permissions)}
            onReset={() => { resetInput(); if (incomingCode) setOpened(false) }} />
        </> : users.length && !adding ? <>
          {users.map(user => (
            <div key={user.account} className="sh-gemini-link-user" role="group" aria-label={user.account}>
              <div className="sh-gemini-link-row">
                <strong>{user.account}</strong><small>{user.detail || (user.online ? '在线' : '等待重连')}</small>
                <Disconnect busy={busy} onConfirm={() => void run('disconnect', undefined, user.account)} />
              </div>
              <DevicePermissions key={String(user.gemini_enabled) + user.codex_enabled} info={info} user={user} busy={busy}
                onSave={permissions => void run('permissions', permissions, user.account)} />
            </div>
          ))}
          <button type="button" className="sh-set-btn sm" disabled={busy}
            onClick={() => { setError(''); setAdding(true) }}>添加网站账号</button>
        </> : <>
          <p>在 mj.kiritoai.cn 的「模型服务」中点击「连接本机」，也可在此粘贴配对码。</p>
          <form className="sh-gemini-link-row" onSubmit={e => { e.preventDefault(); if (!busy && validCode(code)) void run('inspect') }}>
            <input aria-label="网页版配对码" autoComplete="off" spellCheck={false} autoFocus placeholder="输入 16 位配对码" value={code}
              disabled={busy} onChange={e => { setCode(e.target.value.toUpperCase().replace(/[\s-]/g, '')); setError('') }} />
            <button type="submit" disabled={busy || !validCode(code)} className="sh-set-btn sm primary">核对账号</button>
            {adding && <button type="button" className="sh-set-btn sm" disabled={busy} onClick={resetInput}>取消</button>}
          </form>
        </>}
      </> : info.paired ? <>
        <p>{ready ? '保持桌面版运行，在项目或画布中选择上方模型。'
          : !info.online ? '桌面版联网后会自动重连。' : '请在桌面版检查授权和登录。'}</p>
        <div className="sh-gemini-link-row">
          <Disconnect busy={busy} onConfirm={() => void run('disconnect')} />
        </div>
      </> : <>
        {code && <p>{manual
          ? '在桌面版 0.8.7 或更高版本的「模型服务 → 连接网页版」粘贴配对码。请勿分享。'
          : '请在 ShotFilm 桌面版确认授权，需 0.8.7 或更高版本。'}</p>}
        <div className="sh-gemini-link-row">
          {code && !manual ? <>
            <button type="button" className="sh-set-btn sm" onClick={() => launch(code)}>重新打开桌面版</button>
            <button type="button" className="sh-set-btn sm" onClick={() => setManual(true)}>手动配对</button>
          </> : code ? <>
            <input aria-label="一次性配对码" readOnly value={code} onFocus={e => e.target.select()} />
            <button type="button" className="sh-set-btn sm primary" onClick={() => void copy()}>
              {copied ? <Check size={13} /> : <Copy size={13} />}{copied ? '已复制' : '复制配对码'}
            </button>
            <span>剩余 {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, '0')}</span>
          </> : !busy && <>
            {!error && <span>配对码已过期</span>}
            <button type="button" className="sh-set-btn sm" onClick={() => void run('code')}>重新获取</button>
          </>}
        </div>
      </>)}
      {error && <p role="alert">{error}</p>}
    </section>
  )
}
