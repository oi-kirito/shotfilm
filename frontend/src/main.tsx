import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, HashRouter } from 'react-router-dom'
import App from './App'
import DesktopSetup from './pages/DesktopSetup'
import DesktopStartup from './components/DesktopStartup'
import AppErrorBoundary from './components/AppErrorBoundary'
import GlobalErrorToasts from './components/GlobalErrorToasts'
import { getServerAddress, setApiBase, setLocalSession } from './lib/api'
import { AskProvider, AuthProvider, ToastProvider } from './lib/store'
import './styles/app.css'
import './styles/canvas-workspace.css'
/* shuo 外壳样式必须排在 app.css 后面，否则同等优先级的规则会被 app.css 的白色主题盖掉 */
import './styles/shuo-shell.css'
import './styles/shuo-dark-overrides.css'
import './styles/comic-home.css'
import './styles/comic-workspace-dark.css'
import './styles/shuo-canvas.css'
/* 画布第 12 轮：样式与动效统一收口（只用 --cv-* 变量；删掉这一行即可整体回退） */
import './styles/canvas-polish.css'
/* 统一动效规范（变量别名、通用 keyframes、按下反馈、减少动态效果），放最后 */
import './styles/motion.css'
/* r04 全站体验打磨（只改显示；删掉这一行即可整体回退） */
import './styles/polish-r04.css'

function isCanvasRoute() {
  const route = location.hash.startsWith('#/')
    ? location.hash.slice(1)
    : location.pathname
  return /^\/projects\/[^/]+\/canvas/.test(route)
}

function syncCanvasRouteClass() {
  document.documentElement.classList.toggle('sf-canvas-route', isCanvasRoute())
}

function installCanvasRouteSync() {
  syncCanvasRouteClass()
  const { pushState, replaceState } = history
  history.pushState = function (...args) {
    const result = pushState.apply(this, args)
    syncCanvasRouteClass()
    return result
  }
  history.replaceState = function (...args) {
    const result = replaceState.apply(this, args)
    syncCanvasRouteClass()
    return result
  }
  window.addEventListener('popstate', syncCanvasRouteClass)
}

installCanvasRouteSync()

const root = createRoot(document.getElementById('root')!)

function renderApp() {
  const Router = window.shotfilmDesktop ? HashRouter : BrowserRouter
  root.render(
    <StrictMode>
      <Router>
        {/* q1125：最外层兜底，任何地方崩了都不会整站白屏；各页面在 App.tsx 里还有各自的一层 */}
        <AppErrorBoundary scope="应用">
          <ToastProvider>
            <GlobalErrorToasts />
            <AuthProvider>
              <AskProvider>
                <App />
              </AskProvider>
            </AuthProvider>
          </ToastProvider>
        </AppErrorBoundary>
      </Router>
    </StrictMode>,
  )
}

async function bootstrap() {
  // 同源的剧本工坊在 iframe 里加载，Electron 只给顶层窗口注入 preload。
  if (!window.shotfilmDesktop && window.parent !== window && location.protocol === 'shotfilm:') {
    window.shotfilmDesktop = window.parent.shotfilmDesktop
  }
  if (location.protocol === 'shotfilm:' && !window.shotfilmDesktop?.getLocalSession) {
    root.render(<DesktopStartup failed onRetry={() => window.location.reload()} />)
    return
  }
  if (window.shotfilmDesktop?.getLocalSession) {
    root.render(<DesktopStartup />)
    try {
      setLocalSession(await window.shotfilmDesktop.getLocalSession())
    } catch {
      root.render(<DesktopStartup failed onRetry={() => void bootstrap()} />)
      return
    }
  } else if (window.shotfilmDesktop?.getServerAddress) {
    const saved = await window.shotfilmDesktop.getServerAddress()
    if (!saved) {
      root.render(
        <StrictMode>
          <DesktopSetup />
        </StrictMode>,
      )
      return
    }
    setApiBase(saved)
  } else {
    const saved = getServerAddress()
    if (saved) setApiBase(saved)
  }
  renderApp()
}

void bootstrap()
