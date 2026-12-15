import { Component, Fragment, type ErrorInfo, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { copyText } from '../lib/clipboard'
import '../styles/app-guard.css'

/**
 * 页面级兜底（q1125）：某个页面渲染时崩了，只把这一块换成中文兜底页，
 * 顶栏、别的页面照常能用；不会整站白屏。
 *
 * - 「重试」：重新挂载这一块（新开一份组件状态）。页面文件更新后懒加载失败的，改为刷新整页。
 * - 「回到首页」：跳到项目首页。
 * - 「复制错误信息」：位置 / 地址 / 时间 / 报错 / 调用栈 / 组件栈，方便发给开发者。
 * - 换了页面（路径变了）自动清掉错误。
 */

type Variant = 'page' | 'silent'

type CoreProps = {
  children: ReactNode
  /** 出错位置，写进错误信息，例如「工作台」 */
  scope: string
  /** 这个值变了就清掉错误（一般是路由路径） */
  resetKey: string
  /** page：整块兜底页；silent：出错时这一块直接不显示（顶栏、提示条这类附属区域） */
  variant: Variant
  onHome: () => void
}

type CoreState = {
  error: Error | null
  componentStack: string
  copied: '' | 'ok' | 'fail'
  generation: number
}

const CHUNK_ERROR =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Loading chunk \S+ failed|Unable to preload CSS/i

function isChunkError(error: Error) {
  return CHUNK_ERROR.test(`${error.name} ${error.message}`)
}

function toError(value: unknown): Error {
  if (value instanceof Error) return value
  return new Error(typeof value === 'string' ? value : JSON.stringify(value) || '未知错误')
}

class ErrorBoundaryCore extends Component<CoreProps, CoreState> {
  state: CoreState = { error: null, componentStack: '', copied: '', generation: 0 }

  static getDerivedStateFromError(error: unknown): Partial<CoreState> {
    return { error: toError(error), copied: '' }
  }

  componentDidCatch(error: unknown, info: ErrorInfo) {
    this.setState({ componentStack: info.componentStack || '' })
    console.error(`[ShotFilm] ${this.props.scope}渲染出错`, error, info.componentStack)
  }

  componentDidUpdate(prev: CoreProps) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.reset()
  }

  reset() {
    this.setState((s) => ({ error: null, componentStack: '', copied: '', generation: s.generation + 1 }))
  }

  retry = () => {
    const { error } = this.state
    if (error && isChunkError(error)) {
      window.location.reload()
      return
    }
    this.reset()
  }

  goHome = () => {
    this.props.onHome()
    this.reset()
  }

  copy = async () => {
    const ok = await copyText(this.reportText())
    this.setState({ copied: ok ? 'ok' : 'fail' })
  }

  reportText() {
    const { error, componentStack } = this.state
    const lines = [
      'ShotFilm 页面出错',
      `位置：${this.props.scope}`,
      `地址：${window.location.href}`,
      `时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      `错误：${error ? `${error.name}: ${error.message}` : '未知'}`,
    ]
    if (error?.stack) lines.push('', '调用栈：', error.stack.split('\n').slice(0, 15).join('\n'))
    if (componentStack) lines.push('', '组件：', componentStack.trim().split('\n').slice(0, 12).join('\n'))
    lines.push('', `浏览器：${navigator.userAgent}`)
    return lines.join('\n')
  }

  render() {
    const { error, copied, generation } = this.state
    if (!error) return <Fragment key={generation}>{this.props.children}</Fragment>
    if (this.props.variant === 'silent') return null
    const chunk = isChunkError(error)
    return (
      <div className="sf-crash" role="alert">
        <div className="sf-crash-card">
          <div className="sf-crash-icon" aria-hidden="true">!</div>
          <h2 className="sf-crash-title">
            {chunk ? '页面文件刚更新过，需要重新加载' : `「${this.props.scope}」出了点问题`}
          </h2>
          <p className="sf-crash-sub">
            {chunk
              ? '点「重试」会刷新页面，载入最新版本。已经保存的内容不受影响。'
              : '已经拦下来了，顶栏和其他页面照常能用，已保存的内容不受影响。先点「重试」；还不行就回到首页，或把错误信息复制给开发者。'}
          </p>
          <div className="sf-crash-actions">
            <button type="button" className="sf-crash-btn primary" onClick={this.retry}>
              重试
            </button>
            <button type="button" className="sf-crash-btn" onClick={this.goHome}>
              回到首页
            </button>
            <button type="button" className="sf-crash-btn" onClick={() => void this.copy()}>
              复制错误信息
            </button>
            {copied === 'ok' ? <span className="sf-crash-copied">已复制</span> : null}
            {copied === 'fail' ? (
              <span className="sf-crash-copied bad">复制失败，请展开下面的详情手动复制</span>
            ) : null}
          </div>
          <details className="sf-crash-detail" open={copied === 'fail'}>
            <summary>错误详情</summary>
            <pre>{this.reportText()}</pre>
          </details>
        </div>
      </div>
    )
  }
}

/**
 * 只在开发环境（npm run dev）生效的自测开关：地址里带 `?sf_crash_test` 时，页面级兜底故意抛一次错，
 * 用来在浏览器里看兜底页长什么样、顶栏是否还在。线上构建里 import.meta.env.DEV 为 false，不会触发。
 */
function CrashProbe() {
  if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('sf_crash_test')) {
    throw new Error('兜底页测试（地址里带了 sf_crash_test，去掉就恢复）')
  }
  return null
}

/** 必须放在 Router 里面（要用路由跳回首页、按路径自动复位） */
export default function AppErrorBoundary({
  children,
  scope = '页面',
  variant = 'page',
}: {
  children: ReactNode
  scope?: string
  variant?: Variant
}) {
  const location = useLocation()
  const navigate = useNavigate()
  const probe = variant === 'page' && scope !== '应用'
  return (
    <ErrorBoundaryCore
      scope={scope}
      variant={variant}
      resetKey={location.pathname}
      onHome={() => navigate('/projects')}
    >
      {probe ? <CrashProbe /> : null}
      {children}
    </ErrorBoundaryCore>
  )
}
