import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react'
import { useAuth, useToast } from '../lib/store'

type Mode = 'login' | 'register'
type FieldErrors = Partial<Record<'nickname' | 'email' | 'password', string>>

const LAST_ACCOUNT_KEY = 'sf_last_account'
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/

function readLastAccount() {
  try {
    return localStorage.getItem(LAST_ACCOUNT_KEY) || ''
  } catch {
    return ''
  }
}

function Logo() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id="sh-auth-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ff5fa2" />
          <stop offset="0.5" stopColor="#a35bff" />
          <stop offset="1" stopColor="#4b7bff" />
        </linearGradient>
      </defs>
      <path
        d="M22 5.5c-4.6-2.2-13.5-1-13.5 5 0 6.4 14.8 4.6 14.8 11 0 6-9.6 6.6-14.3 3.6"
        fill="none"
        stroke="url(#sh-auth-logo-g)"
        strokeWidth="6"
        strokeLinecap="round"
      />
    </svg>
  )
}

function EyeIcon({ off }: { off: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
      {off ? <path d="M4 4l16 16" /> : null}
    </svg>
  )
}

/** 后端 / 网络报错统一转成中文，并告诉用户下一步怎么做 */
function describeError(err: unknown, mode: Mode): { text: string; switchTo?: Mode } {
  const status = (err as { status?: number })?.status
  const raw = String((err as Error)?.message || '').trim()
  /* 新手最常见：后端没开。直接告诉他怎么开，不只说「确认后端已启动」 */
  if (status === 0) return { text: /双击/.test(raw) ? raw : `连不上后端服务：请确认后端已启动（双击项目文件夹里的 _check_and_run.cmd），启动好后再点「${mode === 'login' ? '登录' : '注册并登录'}」。` }
  /* 登录接口账号密码不对时返回 401，统一 API 客户端会把它说成「登录已失效」，这里纠正 */
  if (mode === 'login' && status === 401) return { text: '账号或密码不正确，请检查后重试。' }
  if (status === 403) return { text: raw && /[\u4e00-\u9fa5]/.test(raw) ? `${raw}，请联系管理员。` : '该账号没有登录权限，请联系管理员。' }
  if (mode === 'register' && status === 409) return { text: '该邮箱已注册，可以直接登录。', switchTo: 'login' }
  if (status === 422) {
    if (/email/i.test(raw)) return { text: '邮箱格式不正确，请填写类似 you@example.com 的地址。' }
    if (/password/i.test(raw)) return { text: '密码需要 6～64 位，请重新填写。' }
    return { text: '填写的内容不符合要求，请检查后重试。' }
  }
  if (status && status >= 500) return { text: `服务器出错了（${status}），请稍后重试；多次失败请查看后端日志。` }
  /* 只认中文提示，英文原文不直接给用户看 */
  if (raw && /[\u4e00-\u9fa5]/.test(raw)) return { text: raw }
  return { text: `${mode === 'login' ? '登录' : '注册'}失败${status ? `（${status}）` : ''}，请稍后重试。` }
}

export default function Login() {
  const { login, register } = useAuth()
  const toast = useToast()
  const lastAccount = useRef(readLastAccount())
  const [mode, setMode] = useState<Mode>('login')
  const [email, setEmail] = useState(lastAccount.current || '')
  const [password, setPassword] = useState('')
  const [nickname, setNickname] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [capsOn, setCapsOn] = useState(false)
  const [errors, setErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<{ text: string; switchTo?: Mode } | null>(null)
  const [busy, setBusy] = useState(false)
  /* 同一帧里连点两下时 state 还没更新，用 ref 兜底防重复提交 */
  const busyRef = useRef(false)
  const accountRef = useRef<HTMLInputElement>(null)
  const passwordRef = useRef<HTMLInputElement>(null)
  const nicknameRef = useRef<HTMLInputElement>(null)

  /* 账号已经记住时直接把光标放到密码框 */
  useEffect(() => {
    if (email) passwordRef.current?.focus()
    else accountRef.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  function switchMode(next: Mode) {
    if (next === mode) return
    setMode(next)
    setErrors({})
    setFormError(null)
    if (next === 'login' && !email) setEmail(lastAccount.current || '')
    window.requestAnimationFrame(() => {
      if (next === 'register') nicknameRef.current?.focus()
      else passwordRef.current?.focus()
    })
  }

  function validate(): FieldErrors {
    const next: FieldErrors = {}
    const account = email.trim()
    if (!account) next.email = mode === 'login' ? '请输入账号或邮箱' : '请输入邮箱'
    else if (mode === 'register' && !EMAIL_RE.test(account)) next.email = '邮箱格式不正确，例如 you@example.com'
    if (!password) next.password = '请输入密码'
    else if (mode === 'register' && password.length < 6) next.password = '密码至少 6 位'
    else if (mode === 'register' && password.length > 64) next.password = '密码最多 64 位'
    if (nickname.length > 32) next.nickname = '昵称最多 32 个字'
    return next
  }

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busyRef.current) return
    const found = validate()
    setErrors(found)
    setFormError(null)
    if (found.email) return accountRef.current?.focus()
    if (found.password) return passwordRef.current?.focus()
    if (found.nickname) return nicknameRef.current?.focus()
    busyRef.current = true
    setBusy(true)
    const account = email.trim()
    try {
      if (mode === 'login') await login(account, password)
      else await register(account, password, nickname.trim() || account.split('@')[0])
      try {
        localStorage.setItem(LAST_ACCOUNT_KEY, account)
      } catch {
        /* 本地存储不可用时只是下次不自动填账号 */
      }
      toast.ok(mode === 'login' ? '登录成功' : '注册成功，已自动登录')
    } catch (err) {
      const info = describeError(err, mode)
      setFormError(info)
      if (mode === 'login' && (err as { status?: number })?.status === 401) {
        passwordRef.current?.select()
        passwordRef.current?.focus()
      }
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }

  function trackCaps(event: KeyboardEvent<HTMLInputElement>) {
    setCapsOn(event.getModifierState?.('CapsLock') ?? false)
  }

  /* 中文输入法选词时按回车只是上屏，不提交表单 */
  function guardImeEnter(event: KeyboardEvent<HTMLFormElement>) {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault()
  }

  const isLogin = mode === 'login'

  return (
    <div className="sf-login sh-auth">
      <div className="sh-auth-card">
        <div className="sh-auth-brand">
          <Logo />
          <b>ShotFilm</b>
        </div>
        <p className="sh-auth-sub">AI 影视创作工作台 · 从一个想法到完整视频</p>

        <div className="sh-auth-tabs" role="tablist" aria-label="登录方式">
          <button type="button" role="tab" aria-selected={isLogin} onClick={() => switchMode('login')}>
            登录
          </button>
          <button type="button" role="tab" aria-selected={!isLogin} onClick={() => switchMode('register')}>
            注册
          </button>
        </div>

        <form onSubmit={submit} onKeyDown={guardImeEnter} noValidate>
          {formError ? (
            <div className="sh-auth-alert" role="alert">
              <span className="sh-auth-alert-tx">{formError.text}</span>
              {formError.switchTo ? (
                <button type="button" onClick={() => switchMode(formError.switchTo!)}>
                  去登录
                </button>
              ) : null}
            </div>
          ) : null}

          {!isLogin && (
            <div className="sf-field">
              <label className="sf-label" htmlFor="sf-login-nickname">昵称（选填）</label>
              <input
                ref={nicknameRef}
                id="sf-login-nickname"
                className="sf-input"
                value={nickname}
                maxLength={32}
                onChange={(e) => setNickname(e.target.value)}
                placeholder="怎么称呼你，不填就用邮箱前缀"
                autoComplete="nickname"
                aria-invalid={errors.nickname ? true : undefined}
              />
              {errors.nickname ? <div className="sh-auth-err">{errors.nickname}</div> : null}
            </div>
          )}
          <div className="sf-field">
            <label className="sf-label" htmlFor="sf-login-account">
              {isLogin ? '账号或邮箱' : '邮箱'}
            </label>
            <input
              ref={accountRef}
              id="sf-login-account"
              className="sf-input"
              type={isLogin ? 'text' : 'email'}
              value={email}
              onChange={(e) => {
                setEmail(e.target.value)
                if (errors.email) setErrors((prev) => ({ ...prev, email: undefined }))
              }}
              placeholder={isLogin ? '请输入账号或邮箱' : 'you@example.com'}
              autoComplete="username"
              spellCheck={false}
              aria-invalid={errors.email ? true : undefined}
              aria-describedby={errors.email ? 'sf-login-account-err' : undefined}
            />
            {errors.email ? <div className="sh-auth-err" id="sf-login-account-err">{errors.email}</div> : null}
          </div>
          <div className="sf-field">
            <label className="sf-label" htmlFor="sf-login-password">密码</label>
            <div className="sh-auth-pass">
              <input
                ref={passwordRef}
                id="sf-login-password"
                className="sf-input"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => {
                  setPassword(e.target.value)
                  if (errors.password) setErrors((prev) => ({ ...prev, password: undefined }))
                }}
                onKeyDown={trackCaps}
                onKeyUp={trackCaps}
                onBlur={() => setCapsOn(false)}
                placeholder={isLogin ? '请输入密码' : '至少 6 位'}
                autoComplete={isLogin ? 'current-password' : 'new-password'}
                aria-invalid={errors.password ? true : undefined}
                aria-describedby={errors.password ? 'sf-login-password-err' : undefined}
              />
              <button
                type="button"
                className="sh-auth-eye"
                onClick={() => setShowPassword((v) => !v)}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                aria-pressed={showPassword}
                data-tip={showPassword ? '隐藏密码' : '显示密码'}
                data-tip-pos="top"
              >
                <EyeIcon off={showPassword} />
              </button>
            </div>
            {errors.password ? <div className="sh-auth-err" id="sf-login-password-err">{errors.password}</div> : null}
            {capsOn && !errors.password ? <div className="sh-auth-caps">大写锁定已开启</div> : null}
          </div>

          <button className="sf-btn primary block" type="submit" disabled={busy} aria-busy={busy}>
            {busy && <span className="sf-spin" />}
            {busy ? (isLogin ? '正在登录…' : '正在注册…') : isLogin ? '登录' : '注册并登录'}
          </button>
        </form>

        <div className="sh-auth-foot">{isLogin ? '首次使用请先注册' : '注册成功后会自动登录'}</div>
      </div>
    </div>
  )
}
