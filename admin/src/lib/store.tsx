import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { api, get, post, setToken, setUnauthorizedHandler } from './api'
import type { AdminUser } from './types'

type AuthCtx = {
  user: AdminUser | null
  ready: boolean
  login: (email: string, password: string) => Promise<void>
  demoLogin: () => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const AuthContext = createContext<AuthCtx | null>(null)
export function useAuth(): AuthCtx {
  const c = useContext(AuthContext)
  if (!c) throw new Error('useAuth 必须在 AuthProvider 内')
  return c
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AdminUser | null>(null)
  const [ready, setReady] = useState(false)

  const refresh = useCallback(async () => {
    try {
      const out = await get<{ user: AdminUser }>('/auth/me')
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
    const out = await post<{ access_token: string; user: AdminUser }>('/auth/login', {
      email,
      password,
    })
    if (!out.user?.is_admin) throw new Error('该账号不是管理员')
    setToken(out.access_token)
    setUser(out.user)
  }, [])

  const demoLogin = useCallback(async () => {
    const out = await post<{ access_token: string; user: AdminUser }>('/auth/demo')
    if (!out.user?.is_admin) throw new Error('演示账号没有管理员权限：要把它加进后端配置的管理员名单（ADMIN_BOOTSTRAP_EMAILS），再重启后端')
    setToken(out.access_token)
    setUser(out.user)
  }, [])

  const logout = useCallback(async () => {
    try {
      await api('/auth/logout', { method: 'POST' })
    } catch {
      /* ignore */
    }
    setToken(null)
    setUser(null)
  }, [])

  const value = useMemo(
    () => ({ user, ready, login, demoLogin, logout, refresh }),
    [user, ready, login, demoLogin, logout, refresh],
  )
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

/* ---------- 提示 ---------- */
type Toast = { id: number; text: string; tone: 'info' | 'ok' | 'err' | 'warn' }
type ToastCtx = {
  push: (t: string, tone?: Toast['tone']) => void
  ok: (t: string) => void
  err: (t: string) => void
  warn: (t: string) => void
}
const ToastContext = createContext<ToastCtx | null>(null)
export function useToast(): ToastCtx {
  const c = useContext(ToastContext)
  if (!c) throw new Error('useToast 必须在 ToastProvider 内')
  return c
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const seq = useRef(0)
  const push = useCallback((text: string, tone: Toast['tone'] = 'info') => {
    const id = ++seq.current
    setToasts((p) => [...p, { id, text, tone }])
    window.setTimeout(() => setToasts((p) => p.filter((t) => t.id !== id)), 4000)
  }, [])
  const value = useMemo<ToastCtx>(
    () => ({
      push,
      ok: (t) => push(t, 'ok'),
      err: (t) => push(t, 'err'),
      warn: (t) => push(t, 'warn'),
    }),
    [push],
  )
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="ad-toasts">
        {toasts.map((t) => (
          <div key={t.id} className={`ad-toast ${t.tone === 'info' ? '' : t.tone}`}>
            {t.text}
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  )
}
