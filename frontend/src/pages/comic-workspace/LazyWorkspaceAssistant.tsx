/* 剧本工作台 · AI 助手面板按需加载（q1125h 打磨 6）。
   WorkspaceAssistant 有近 1400 行（流式对话、修改建议对比、历史会话），以前跟工作台一起下载、一起解析。
   现在第一次要用时才下载：
   - 上次离开时助手是开着的（localStorage sh.wa.open=1）→ 进工作台就加载，行为和以前一样；
   - 否则等顶栏「AI 助手」（或任何 openWorkspaceAssistant 调用）发来 WORKSPACE_ASSISTANT_EVENT 再加载。
     加载期间先替面板接住事件（handled=true，顶栏不会走兜底），右上角显示「AI 助手加载中…」；
     面板挂好、它自己的监听装上之后，把这次事件原样补发一遍（toggle 改成「打开」，因为用户点的时候面板还没出现）。
     加载期间又点了一次（开→关）就两次抵消，加载完不弹出来。
   - 下载失败（断网 / 前端刚更新旧文件没了）只在右上角提示刷新，不让整个工作台崩掉。
   事件名、detail 结构都沿用 lib/aiAssistant.ts，没有改。 */
import { Suspense, lazy, useEffect, useRef, useState, type ComponentProps, type ComponentType, type MutableRefObject } from 'react'
import type WorkspaceAssistantComponent from '../../components/WorkspaceAssistant'
import { WORKSPACE_ASSISTANT_EVENT, emitAiState, type WorkspaceAssistantEventDetail } from '../../lib/aiAssistant'

type AssistantProps = ComponentProps<typeof WorkspaceAssistantComponent>

/** 下载失败时顶替面板：提示刷新；之后再点顶栏「AI 助手」会再提示一次 */
function AssistantLoadFailed(_props: AssistantProps) {
  const [shown, setShown] = useState(true)
  useEffect(() => {
    const onEvent = (event: Event) => {
      const detail = (event as CustomEvent<WorkspaceAssistantEventDetail>).detail
      if (detail) detail.handled = true
      setShown(true)
    }
    window.addEventListener(WORKSPACE_ASSISTANT_EVENT, onEvent)
    return () => window.removeEventListener(WORKSPACE_ASSISTANT_EVENT, onEvent)
  }, [])
  if (!shown) return null
  return (
    <div className="sh-wa-loading err" role="alert">
      <span>AI 助手没加载出来（可能是网络断了，或前端刚更新过），刷新页面后再试</span>
      <button type="button" aria-label="关闭提示" onClick={() => setShown(false)}>×</button>
    </div>
  )
}

const WorkspaceAssistant = lazy<ComponentType<AssistantProps>>(() =>
  import('../../components/WorkspaceAssistant').catch(() => ({ default: AssistantLoadFailed })),
)

function storedOpen() {
  try {
    return window.localStorage.getItem('sh.wa.open') === '1'
  } catch {
    return false
  }
}

/** 和面板一起挂上（排在它后面，effect 在面板的事件监听装好之后才跑）：把加载期间接住的事件补发给面板 */
function FlushPending({ readyRef, pendingRef }: {
  readyRef: MutableRefObject<boolean>
  pendingRef: MutableRefObject<WorkspaceAssistantEventDetail | null>
}) {
  useEffect(() => {
    readyRef.current = true
    const detail = pendingRef.current
    pendingRef.current = null
    if (!detail) return
    window.dispatchEvent(new CustomEvent<WorkspaceAssistantEventDetail>(WORKSPACE_ASSISTANT_EVENT, {
      detail: { ...detail, toggle: false, handled: false },
    }))
  }, [readyRef, pendingRef])
  return null
}

export default function LazyWorkspaceAssistant(props: AssistantProps) {
  const [load, setLoad] = useState(storedOpen)
  /* 用户点了才显示加载占位；进页面自动恢复打开的那种不显示，免得一闪 */
  const [waiting, setWaiting] = useState(false)
  const readyRef = useRef(false)
  const pendingRef = useRef<WorkspaceAssistantEventDetail | null>(null)

  useEffect(() => {
    const onEvent = (event: Event) => {
      if (readyRef.current) return
      const detail = (event as CustomEvent<WorkspaceAssistantEventDetail>).detail || {}
      detail.handled = true
      const prev = pendingRef.current
      if (prev?.toggle && detail.toggle && !prev.text && !detail.text) {
        pendingRef.current = null
        setWaiting(false)
        emitAiState({ open: false, source: 'workspace' })
        return
      }
      pendingRef.current = { ...detail }
      setWaiting(true)
      setLoad(true)
    }
    window.addEventListener(WORKSPACE_ASSISTANT_EVENT, onEvent)
    if (!readyRef.current && !pendingRef.current) emitAiState({ open: false, source: 'workspace' })
    return () => window.removeEventListener(WORKSPACE_ASSISTANT_EVENT, onEvent)
  }, [])

  if (!load) return null
  return (
    <Suspense
      fallback={waiting ? (
        <div className="sh-wa-loading" role="status" aria-live="polite">
          <i className="sf-spin" aria-hidden="true" />
          AI 助手加载中…
        </div>
      ) : null}
    >
      <WorkspaceAssistant {...props} />
      <FlushPending readyRef={readyRef} pendingRef={pendingRef} />
    </Suspense>
  )
}
