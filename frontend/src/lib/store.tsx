import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { api, get, post, setToken, setUnauthorizedHandler } from './api'
import { IconAlert, IconClose, IconHelp } from '../components/Icons'
import type { TokenOut, User } from './types'

/* ------------------------------ 登录态 ------------------------------ */

type AuthCtx = {
  user: User | null
  ready: boolean
  login: (email: string, password: string) => Promise<void>
  register: (email: string, password: string, nickname: string) => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
  patchUser: (u: Partial<User>) => void
}

const AuthContext = createContext<AuthCtx | null>(null)

export function useAuth(): AuthCtx {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用')
  return ctx
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [ready, setReady] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const out = await get<{ user: User }>('/auth/me')
      setUser(out.user)
    } catch {
      setUser(null)
    }
  }, [])

  useEffect(() => {
    setUnauthorizedHandler(() => setUser(null))
    void (async () => {
      await refresh()
      setReady(true)
    })()
  }, [refresh])

  const login = useCallback(async (email: string, password: string) => {
    const out = await post<TokenOut>('/auth/login', { email, password })
    setToken(out.access_token)
    setUser(out.user)
  }, [])

  const register = useCallback(async (email: string, password: string, nickname: string) => {
    const out = await post<TokenOut>('/auth/register', { email, password, nickname })
    setToken(out.access_token)
    setUser(out.user)
  }, [])

  const logout = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' })
    } catch {
      /* 后端不可达也照样本地登出 */
    }
    setToken(null)
    setUser(null)
  }, [])

  const patchUser = useCallback((patch: Partial<User>) => {
    setUser((prev) => (prev ? { ...prev, ...patch } : prev))
  }, [])

  const value = useMemo<AuthCtx>(
    () => ({ user, ready, login, register, logout, refresh, patchUser }),
    [user, ready, login, register, logout, refresh, patchUser],
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

/* ------------------------------ 提示条 ------------------------------ */

export type ToastOpts = {
  /** 停留毫秒数；默认 普通 / 成功 4.2 秒，报错 / 警告 7 秒 */
  ms?: number
  /** 提示条右侧的按钮（如「撤销」「去设置」），点了执行并关闭提示 */
  action?: { label: string; onClick: () => void }
}
type Toast = { id: number; text: string; tone: 'info' | 'ok' | 'err' | 'warn'; ms: number; action?: ToastOpts['action'] }
type ToastCtx = {
  push: (text: string, tone?: Toast['tone'], opts?: ToastOpts) => void
  ok: (t: string, opts?: ToastOpts) => void
  err: (t: string, opts?: ToastOpts) => void
  warn: (t: string, opts?: ToastOpts) => void
  dismiss: (id: number) => void
}

const ToastContext = createContext<ToastCtx | null>(null)

export function useToast(): ToastCtx {
  const ctx = useContext(ToastContext)
  if (!ctx) throw new Error('useToast 必须在 ToastProvider 内使用')
  return ctx
}

/* 单条提示：自己管倒计时。鼠标悬停、键盘焦点在条内、页面在后台时暂停，离开后接着倒数；
   到时先加 is-leaving 播滑出动画（约 0.2 秒），再真正移除 */
function ToastItem({ t, onDone }: { t: Toast; onDone: (id: number) => void }) {
  const [leaving, setLeaving] = useState(false)
  const remain = useRef(t.ms)
  const startedAt = useRef(0)
  const timer = useRef<number | null>(null)
  const hover = useRef(false)

  const leave = useCallback(() => {
    if (timer.current) window.clearTimeout(timer.current)
    timer.current = null
    setLeaving(true)
    window.setTimeout(() => onDone(t.id), 200)
  }, [onDone, t.id])

  const pause = useCallback(() => {
    if (timer.current == null) return
    window.clearTimeout(timer.current)
    timer.current = null
    remain.current = Math.max(600, remain.current - (Date.now() - startedAt.current))
  }, [])

  const resume = useCallback(() => {
    if (timer.current != null || hover.current || document.hidden) return
    startedAt.current = Date.now()
    timer.current = window.setTimeout(leave, remain.current)
  }, [leave])

  useEffect(() => {
    resume()
    const onVis = () => (document.hidden ? pause() : resume())
    document.addEventListener('visibilitychange', onVis)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      if (timer.current) window.clearTimeout(timer.current)
      timer.current = null
    }
  }, [pause, resume])

  const enter = () => {
    hover.current = true
    pause()
  }
  const exit = () => {
    hover.current = false
    resume()
  }

  return (
    <div
      className={`sf-toast ${t.tone === 'info' ? '' : t.tone}${leaving ? ' is-leaving' : ''}`}
      role={t.tone === 'err' ? 'alert' : undefined}
      onMouseEnter={enter}
      onMouseLeave={exit}
      onFocus={enter}
      onBlur={exit}
    >
      <span className="sf-toast-tx">{t.text}</span>
      {t.action ? (
        <button
          type="button"
          className="sf-toast-act"
          onClick={() => {
            try {
              t.action?.onClick()
            } finally {
              leave()
            }
          }}
        >
          {t.action.label}
        </button>
      ) : null}
      <button type="button" className="sf-toast-x" aria-label="关闭提示" title="关闭" onClick={leave}>
        ×
      </button>
    </div>
  )
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const seq = useRef(0)
  /* 相同错误短时间内重复推送时只留一条：轮询 / 定时刷新失败时，
     否则会每几秒弹一次同样的报错（用户报「右边时不时疯狂跳出错误」）。 */
  const recent = useRef<Map<string, number>>(new Map())

  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((t) => t.id !== id))
  }, [])

  const push = useCallback((raw: string, tone: Toast['tone'] = 'info', opts?: ToastOpts) => {
    /* 调用方偶尔传进 undefined（例如 (e as Error).message 为空）或浏览器英文异常：空的不弹，英文的换成一句中文 */
    let text = typeof raw === 'string' ? raw.trim() : ''
    if (!text) {
      if (tone !== 'err') return
      text = '操作失败，请稍后重试'
    } else if (tone === 'err' && !/[\u4e00-\u9fa5]/.test(text)) {
      text = /failed to fetch|networkerror|load failed/i.test(text)
        ? '连不上后端服务，请确认后端已启动（端口 8100）'
        : /cannot read|undefined|null|is not a function/i.test(text)
          ? '操作失败：返回的数据不完整，请刷新页面后重试'
          : `操作失败：${text.slice(0, 120)}`
    }
    const now = Date.now()
    if (tone === 'err' || tone === 'warn') {
      const key = `${tone}|${text}`
      const last = recent.current.get(key) ?? 0
      if (now - last < 8000) return
      recent.current.set(key, now)
      if (recent.current.size > 50) {
        for (const [k, ts] of recent.current) {
          if (now - ts > 60000) recent.current.delete(k)
        }
      }
    }
    const id = ++seq.current
    const ms = opts?.ms ?? (tone === 'err' || tone === 'warn' ? 7000 : 4200)
    /* 同时最多留 4 条，免得一串报错把屏幕盖住 */
    setToasts((prev) => [...prev, { id, text, tone, ms, action: opts?.action }].slice(-4))
  }, [])

  // 提示的出现和消失不应触发页面中依赖 useToast 的加载逻辑。
  const value = useMemo<ToastCtx>(
    () => ({
      push,
      ok: (t, o) => push(t, 'ok', o),
      err: (t, o) => push(t, 'err', o),
      warn: (t, o) => push(t, 'warn', o),
      dismiss,
    }),
    [push, dismiss],
  )

  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="sf-toasts" role="status" aria-live="polite">
        {toasts.map((t) => (
          <ToastItem key={t.id} t={t} onDone={dismiss} />
        ))}
      </div>
    </ToastContext.Provider>
  )
}

/* ------------------------------ 询问弹层 ------------------------------ */
/*
 * 取代 window.confirm / window.prompt。原生那两兄弟是浏览器自己画的，
 * 锚在窗口顶部（地址栏底下）、跟页面主题无关，很出戏。这里换成同款设计语言的
 * 居中卡片：图标 + 标题 + 说明 + 底部按钮，危险操作红、普通操作紫。
 * 用法是 Promise 化的，调用处基本能把 window.confirm 一行换掉：
 *   if (!(await ask.confirm({ title: '删除项目？', danger: true }))) return
 *   const name = await ask.prompt({ title: '重命名会话', input: { value: c.title } })
 */

export type AskOpts = {
  title: string
  body?: string
  /** q1126k：正文下面再放一段自定义内容（比如逐台列出、某行标红）；只传 body 的老调用处不受影响 */
  content?: ReactNode
  okText?: string
  cancelText?: string
  /** 只在用户主动按下次要按钮时执行，Esc 和遮罩只关闭弹窗。 */
  onCancelClick?: () => void
  /** 危险操作：红色图标 + 红色确认键 */
  danger?: boolean
  /** 带输入框（替代 window.prompt） */
  input?: { value?: string; placeholder?: string }
}

type AskChoice = Omit<AskOpts, 'input'> & { label: string }
type AskCtx = {
  confirm: (o: AskOpts) => Promise<boolean>
  prompt: (o: AskOpts) => Promise<string | null>
  choose: (options: [AskChoice, AskChoice]) => Promise<number | null>
}

const AskContext = createContext<AskCtx | null>(null)

export function useAsk(): AskCtx {
  const ctx = useContext(AskContext)
  if (!ctx) throw new Error('useAsk 必须在 AskProvider 内使用')
  return ctx
}

type AskReq = AskOpts & { kind: 'confirm' | 'prompt' | 'choice'; choices?: AskChoice[]; index?: number }

export function AskProvider({ children }: { children: ReactNode }) {
  const [req, setReq] = useState<AskReq | null>(null)
  const [val, setVal] = useState('')
  const resolver = useRef<((v: never) => void) | null>(null)
  const inputRef = useRef<HTMLInputElement | null>(null)

  const kindRef = useRef<AskReq['kind']>('confirm')
  /* 关掉后把焦点还给打开前的元素（键盘用户不会被丢回页面顶部） */
  const backFocus = useRef<HTMLElement | null>(null)
  const open = useCallback((request: AskReq) => {
    if (!resolver.current) {
      const el = document.activeElement
      backFocus.current = el instanceof HTMLElement && el !== document.body ? el : null
    }
    /* 上一个询问还没回答又来一个：先按「取消」结掉上一个，免得调用方的 await 永远等不到结果、界面卡住 */
    const prev = resolver.current
    if (prev) {
      resolver.current = null
      prev((kindRef.current === 'confirm' ? false : null) as never)
    }
    kindRef.current = request.kind
    setVal(request.input?.value ?? '')
    setReq(request)
    return new Promise<never>((res) => {
      resolver.current = res as (v: never) => void
    })
  }, [])

  const close = useCallback((v: unknown) => {
    const res = resolver.current
    resolver.current = null
    setReq(null)
    res?.(v as never)
    const el = backFocus.current
    backFocus.current = null
    if (el) window.setTimeout(() => { if (el.isConnected && !document.querySelector('.sf-ask')) el.focus({ preventScroll: true }) }, 0)
  }, [])

  const cancel = useCallback(() => {
    close(req?.kind === 'confirm' ? false : null)
  }, [close, req])

  /* 打开时把焦点给输入框（prompt）或整卡（confirm），Enter/Esc 直接可用 */
  useEffect(() => {
    if (!req) return
    const t = window.setTimeout(() => {
      if (req.kind === 'prompt') inputRef.current?.select()
    }, 40)
    return () => window.clearTimeout(t)
  }, [req])

  // 和按钮的自动聚焦同步，避免刚打开时第一下 Escape 落到被遮挡的页面。
  useLayoutEffect(() => {
    if (!req) return
    const onKey = (e: KeyboardEvent) => {
      /* q1126z：中文输入法选词时按 Enter / Esc 只是确认或取消候选词，不能把输入框里打了一半的名字直接提交 / 把询问框关掉 */
      if (e.isComposing || e.keyCode === 229) return
      if (e.key === 'Escape') {
        e.preventDefault()
        cancel()
      } else if (e.key === 'Tab') {
        /* q1126u：Tab 只在询问框里转圈，不跑到被遮罩挡住的页面上 */
        const box = document.querySelector<HTMLElement>('.sf-ask')
        if (!box) return
        const items = Array.from(box.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'))
        if (!items.length) return
        const first = items[0]
        const last = items[items.length - 1]
        const active = document.activeElement
        if (!box.contains(active)) {
          e.preventDefault()
          first.focus()
        } else if (e.shiftKey && active === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && active === last) {
          e.preventDefault()
          first.focus()
        }
      } else if (e.key === 'Enter' && req.kind === 'prompt') {
        e.preventDefault()
        close(val)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [req, val, close, cancel])

  const value = useMemo<AskCtx>(
    () => ({
      confirm: (o) => open({ ...o, kind: 'confirm' }) as Promise<boolean>,
      prompt: (o) => open({ ...o, kind: 'prompt' }) as Promise<string | null>,
      choose: (choices) => open({ ...choices[0], kind: 'choice', choices, index: 0 }) as Promise<number | null>,
    }),
    [open],
  )

  const danger = !!req?.danger

  return (
    <AskContext.Provider value={value}>
      {children}
      {req && (
        <div
          className="sf-mask sf-ask-mask"
          onMouseDown={(e) => {
            /* q1126u：在遮罩上按下并松开才算「点外面取消」；从输入框里拖选文字拖到外面松手不误关 */
            e.currentTarget.dataset.down = e.target === e.currentTarget ? '1' : ''
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && e.currentTarget.dataset.down === '1') cancel()
            e.currentTarget.dataset.down = ''
          }}
        >
          <div
            className={`sf-ask${danger ? ' danger' : ''}`}
            role="dialog"
            aria-modal="true"
            aria-label={req.title}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="sf-ask-top">
              <span className="sf-ask-ic">{danger ? <IconAlert size={17} /> : <IconHelp size={17} />}</span>
              <div className="sf-ask-tt">
                {req.choices ? (
                  <div className="sf-ask-choice-heading">
                    <h3>{req.title}</h3>
                    <button type="button" aria-label="关闭确认框" onClick={cancel}><IconClose size={16} /></button>
                  </div>
                ) : <h3>{req.title}</h3>}
                {req.choices && (
                  <div className="sf-ask-choices" role="radiogroup" aria-label="本次操作范围">
                    {req.choices.map((choice, index) => (
                      <label key={index}>
                        <input type="radio" name="ask-choice" autoFocus={index === 0} checked={index === req.index}
                          onChange={() => setReq({ ...choice, kind: 'choice', choices: req.choices, index })} />
                        {choice.label}
                      </label>
                    ))}
                  </div>
                )}
                {req.body ? <p key={req.index} aria-live={req.choices ? 'polite' : undefined}>{req.body}</p> : null}
                {req.content ? <div className="sf-ask-content">{req.content}</div> : null}
              </div>
            </div>

            {req.kind === 'prompt' && (
              <input
                ref={inputRef}
                className="sf-input sf-ask-in"
                value={val}
                placeholder={req.input?.placeholder}
                onChange={(e) => setVal(e.target.value)}
              />
            )}

            <div className="sf-ask-foot">
              {/* 选择范围时先聚焦选项，避免连续按回车直接提交。普通危险确认默认聚焦取消。 */}
              <button className="sf-btn ghost sm" onClick={() => {
                cancel()
                req.onCancelClick?.()
              }} autoFocus={req.kind === 'confirm' && danger}>
                {req.cancelText ?? '取消'}
              </button>
              <button
                className={`sf-btn sm ${danger ? 'danger' : 'primary'}`}
                autoFocus={req.kind === 'confirm' && !danger}
                onClick={() => close(req.kind === 'prompt' ? val : req.kind === 'choice' ? req.index : true)}
              >
                {req.okText ?? (danger ? '删除' : '确定')}
              </button>
            </div>
          </div>
        </div>
      )}
    </AskContext.Provider>
  )
}
