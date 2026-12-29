import {
  lazy,
  memo,
  Suspense,
  useEffect,
  useLayoutEffect,
  useState,
  type MouseEvent,
} from 'react'
import { Navigate, Route, Routes, useLocation } from 'react-router-dom'
import Sidebar from './components/Sidebar'
import { SidebarControlProvider } from './components/SidebarControl'
import { Loading } from './components/Empty'
import UpdateNotice from './components/UpdateNotice'
import { useAuth } from './lib/store'
import { TaskFeedContext, useTaskFeed, useTaskFeedPolling } from './lib/useTasks'
import Login from './pages/Login'
import ComicList from './pages/ComicList'
import ShuoHeader from './components/ShuoHeader'
import { SettingsModalHost } from './components/SettingsModal'
import AppErrorBoundary from './components/AppErrorBoundary'
import BackendReconnectBar from './components/BackendReconnectBar'
import DesktopStartup from './components/DesktopStartup'
import { getToken, subscribeBackendDown } from './lib/api'

const ProjectCanvas = lazy(() => import('./pages/ProjectCanvas'))
const loadWorkspace = () => import('./pages/ComicWorkspace')
const ComicWorkspace = lazy(loadWorkspace)
const Assets = memo(lazy(() => import('./pages/Assets')))
const Tasks = lazy(() => import('./pages/Tasks'))
const Settings = memo(lazy(() => import('./pages/Settings')))

function matchesLocation(pathname: string, hash: string, pattern: RegExp) {
  const route = hash.startsWith('#/') ? hash.slice(1) : pathname
  return pattern.test(route)
}

function keepTextSelectAllInEditors(event: KeyboardEvent) {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'a') return
  const target = event.target as HTMLElement
  if (target.closest('[data-select-all-scope], input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
    return
  }
  event.preventDefault()
  window.getSelection()?.removeAllRanges()
}

/* 剧本项目首页（截图版）：需要任务流来显示「执行中」 */
function ComicListWithFeed() {
  const feed = useTaskFeed()
  return <ComicList feed={feed} />
}

function TasksWithFeed() {
  const feed = useTaskFeed()
  return <Tasks feed={feed} />
}

function SidebarWithTasks({
  collapsed,
}: {
  collapsed: boolean
}) {
  const feed = useTaskFeed()
  return (
    <Sidebar
      activeCount={feed.active.length}
      collapsed={collapsed}
    />
  )
}

const Shell = memo(function Shell() {
  const location = useLocation()
  const projectWorkspaceMode =
    matchesLocation(location.pathname, location.hash, /^\/projects\/[^/]+\/canvas/) ||
    matchesLocation(location.pathname, location.hash, /^\/comic\/[^/]+/)
  const canvasEditorMode = matchesLocation(
    location.pathname,
    location.hash,
    /^\/projects\/[^/]+\/canvas/,
  )
  /* 除画布编辑器外，全站用 shuo 顶栏代替左侧栏 */
  const shuoShell = true
  /* 嵌在画布「剧本工坊」抽屉里的工作台：不要顶栏 */
  const embedded = new URLSearchParams(location.search).get('embed') === '1'
  const [sidebarCollapsed, setSidebarCollapsed] = useState(
    () => localStorage.getItem('sf_sidebar_collapsed') === '1',
  )

  useLayoutEffect(() => {
    document.documentElement.classList.toggle(
      'sf-canvas-route',
      canvasEditorMode,
    )
    return () => document.documentElement.classList.remove('sf-canvas-route')
  }, [canvasEditorMode])

  useEffect(() => {
    if (localStorage.getItem('sf_sidebar_collapsed') === null) {
      setSidebarCollapsed(projectWorkspaceMode)
    }
  }, [projectWorkspaceMode])

  useEffect(() => {
    window.addEventListener('keydown', keepTextSelectAllInEditors, true)
    return () => window.removeEventListener('keydown', keepTextSelectAllInEditors, true)
  }, [])

  function toggleSidebar() {
    setSidebarCollapsed((current) => {
      const next = !current
      localStorage.setItem('sf_sidebar_collapsed', next ? '1' : '0')
      return next
    })
  }

  function suppressMobileCallout(event: MouseEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement
    if (
      target.closest(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      )
    ) {
      return
    }
    if (!window.matchMedia('(max-width: 760px)').matches) return
    if (
      target.closest(
        'img, video, .sf-card, .sf-asset, .sf-lib-item, .sf-ep, .sf-nav, .sf-btn, .sf-cat, .sf-tab, .sf-seg-item',
      )
    ) {
      event.preventDefault()
    }
  }

  const feed = useTaskFeedPolling(!embedded || matchesLocation(location.pathname, location.hash, /^\/(projects\/?$|tasks\/?$|comic\/)/))

  return (
    <TaskFeedContext.Provider value={feed}>
    <SidebarControlProvider collapsed={sidebarCollapsed} onToggle={toggleSidebar}>
      <div
        className={`sf-app${projectWorkspaceMode ? ' sf-canvas-shell' : ''}${canvasEditorMode ? ' sf-canvas-editor' : ''}${shuoShell ? ' sh-shell' : ''}${embedded ? ' sh-embedded' : ''}`}
        onContextMenu={suppressMobileCallout}
      >
        {shuoShell && !embedded ? (
          <AppErrorBoundary scope="顶栏" variant="silent">
            <ShuoHeader />
          </AppErrorBoundary>
        ) : null}
        {!embedded ? (
          <AppErrorBoundary scope="重连提示" variant="silent">
            <BackendReconnectBar />
          </AppErrorBoundary>
        ) : null}
        <AppErrorBoundary scope="设置弹窗" variant="silent">
          <SettingsModalHost />
        </AppErrorBoundary>
        {!projectWorkspaceMode && !shuoShell && (
          <SidebarWithTasks collapsed={sidebarCollapsed} />
        )}
        <div className="sf-main">
          <Suspense fallback={projectWorkspaceMode && !canvasEditorMode
            ? <WorkspaceLoading />
            : <Loading text="加载页面…" />}>
            <Routes>
              <Route path="/projects" element={<AppErrorBoundary scope="项目首页"><ComicListWithFeed /></AppErrorBoundary>} />
              {/* 旧版项目列表（含案例入口），需要时还能从这里打开 */}
              {/* 画布项目列表已并入首页「我的项目」；旧地址跳过去并滚到列表，不会 404 */}
              <Route path="/projects-classic" element={<Navigate to="/projects?list=1" replace />} />
              <Route
                path="/projects/:id/canvas"
                element={<AppErrorBoundary scope="画布"><ProjectCanvas /></AppErrorBoundary>}
              />
              <Route
                path="/comic/:id"
                element={<AppErrorBoundary scope="工作台"><ComicWorkspace /></AppErrorBoundary>}
              />
              <Route path="/assets" element={<AppErrorBoundary scope="素材库"><Assets /></AppErrorBoundary>} />
              <Route path="/tasks" element={<AppErrorBoundary scope="任务记录"><TasksWithFeed /></AppErrorBoundary>} />
              <Route path="/settings" element={<AppErrorBoundary scope="设置"><Settings /></AppErrorBoundary>} />
              <Route path="*" element={<Navigate to="/projects" replace />} />
            </Routes>
          </Suspense>
        </div>
        <div className="sf-global-update">
          <AppErrorBoundary scope="更新提示" variant="silent">
            <UpdateNotice collapsed={false} />
          </AppErrorBoundary>
        </div>
      </div>
    </SidebarControlProvider>
    </TaskFeedContext.Provider>
  )
})

function WorkspaceLoading() {
  return <div className="sf-scroll sh-ws sh-ws-status" role="status"><Loading text="加载工作台…" /></div>
}

export default function App() {
  const { user, ready, refresh } = useAuth()
  const location = useLocation()
  const workspace = matchesLocation(location.pathname, location.hash, /^\/comic\/[^/]+/)
  useEffect(() => {
    if (workspace && !ready) void loadWorkspace().catch(() => undefined)
  }, [workspace, ready])

  /* 打开页面时后端正好在重启：/auth/me 连不上会先落到登录页（token 还在）。
     后端一连上就再校验一次登录，不用用户重新输密码。 */
  useEffect(() => {
    if (user) return
    let wasDown = false
    return subscribeBackendDown((down) => {
      const recovered = wasDown && !down
      wasDown = down
      if (recovered && getToken()) void refresh()
    })
  }, [user, refresh])

  if (window.shotfilmDesktop?.getLocalSession && !user) {
    return <DesktopStartup failed={ready} onRetry={() => window.location.reload()} />
  }
  if (!ready) {
    if (workspace) return <><BackendReconnectBar /><WorkspaceLoading /></>
    return (
      <>
        <BackendReconnectBar />
        <div style={{ height: '100%', display: 'grid', placeItems: 'center' }}>
          <Loading text="正在校验登录状态" />
        </div>
      </>
    )
  }
  if (!user) {
    return (
      <>
        <BackendReconnectBar />
        <Login />
      </>
    )
  }
  return <Shell />
}
