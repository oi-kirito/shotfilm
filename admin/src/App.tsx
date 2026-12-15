import { lazy, Suspense } from 'react'
import { Navigate, Route, Routes } from 'react-router-dom'
import Shell from './components/Shell'
import { useAuth } from './lib/store'
import Login from './pages/Login'

/* 路由级拆包：进后台先只看登录页，各页面按需下载（Login 留在主 chunk）。 */
const Dashboard = lazy(() => import('./pages/Dashboard'))
const Users = lazy(() => import('./pages/Users'))
const Tasks = lazy(() => import('./pages/Tasks'))
const Models = lazy(() => import('./pages/Models'))
const Cms = lazy(() => import('./pages/Cms'))
const Prompts = lazy(() => import('./pages/Prompts'))
const Settings = lazy(() => import('./pages/Settings'))

export default function App() {
  const { user, ready } = useAuth()

  if (!ready) {
    return (
      <div style={{ height: '100%', display: 'grid', placeItems: 'center' }}>
        <div className="ad-row">
          <span className="ad-spin" />
          <span className="ad-muted">校验登录状态…</span>
        </div>
      </div>
    )
  }
  if (!user) return <Login />

  return (
    <Suspense
      fallback={
        <div className="ad-row">
          <span className="ad-spin" />
          <span className="ad-muted">加载页面…</span>
        </div>
      }
    >
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<Dashboard />} />
          <Route path="users" element={<Users />} />
          <Route path="tasks" element={<Tasks />} />
          <Route path="models" element={<Models />} />
          <Route path="cms" element={<Cms />} />
          <Route path="prompts" element={<Prompts />} />
          <Route path="settings" element={<Settings />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </Suspense>
  )
}
