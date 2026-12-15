import { useState, type FormEvent } from 'react'
import { useAuth, useToast } from '../lib/store'

export default function Login() {
  const { login, demoLogin } = useAuth()
  const toast = useToast()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [demoBusy, setDemoBusy] = useState(false)

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (busy) return
    /* 打磨17（q1126z）：不用浏览器自带的「请填写此字段」白色气泡，和后台其它提示一样用右下角提示 */
    if (!email.trim() || !password) {
      toast.warn(!email.trim() ? '先填管理员邮箱' : '先填密码')
      return
    }
    setBusy(true)
    try {
      await login(email.trim(), password)
      toast.ok('登录成功')
    } catch (err) {
      toast.err((err as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function enterDemo() {
    if (demoBusy) return
    setDemoBusy(true)
    try {
      await demoLogin()
      toast.ok('已进入演示管理后台')
    } catch (err) {
      toast.err((err as Error).message)
    } finally {
      setDemoBusy(false)
    }
  }

  return (
    <div className="ad-login">
      <div className="ad-login-card">
        <div className="ad-row ad-mb" style={{ gap: 10 }}>
          <div className="ad-logo">镜</div>
          <div>
            <div className="ad-brand-name">镜造 · 管理后台</div>
            <div className="ad-brand-sub">仅限管理员账号登录</div>
          </div>
        </div>

        <form onSubmit={submit} noValidate>
          <div className="ad-field">
            <label className="ad-label">管理员邮箱</label>
            <input
              className="ad-input"
              type="text"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="admin@example.com"
              autoComplete="username"
            />
          </div>
          <div className="ad-field">
            <label className="ad-label">密码</label>
            <input
              className="ad-input"
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
            />
          </div>
          <button className="ad-btn primary" style={{ width: '100%' }} disabled={busy}>
            {busy && <span className="ad-spin" />}
            登录
          </button>
        </form>

        <div className="ad-or">
          <span>或</span>
        </div>

        <button
          className="ad-btn"
          style={{ width: '100%' }}
          disabled={demoBusy}
          onClick={() => void enterDemo()}
        >
          {demoBusy && <span className="ad-spin" />}
          一键进入演示管理员
        </button>

        <div className="ad-small ad-muted ad-mt ad-center">
          演示账号是不是管理员，由后端配置 <span className="ad-mono">ADMIN_BOOTSTRAP_EMAILS</span> 决定；
          后端关掉演示登录后，这个按钮就用不了了。
        </div>
      </div>
    </div>
  )
}
