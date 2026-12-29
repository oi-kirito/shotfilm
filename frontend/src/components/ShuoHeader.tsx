import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CircleUserRound, FolderOpen, LayoutGrid, Monitor, SlidersHorizontal } from 'lucide-react'
import { Link, useLocation, useNavigate } from 'react-router-dom'
import { useAuth } from '../lib/store'
import { ApiError, desktopVersion, get } from '../lib/api'
import { useTaskFeed } from '../lib/useTasks'
import pkg from '../../package.json'
import { AI_STATE_EVENT, CANVAS_AGENT_EVENT, WORKSPACE_ASSISTANT_EVENT, type AiStateDetail, type AiToggleDetail } from '../lib/aiAssistant'
import { CANVAS_TABS_RESET_EVENT, openSettings } from '../lib/settingsEvents'
import TaskBell from './TaskBell'

/* 全站顶栏（照 shuo 截图）：左 logo（画布页带标签栏）、右侧 AI 助手 / 模型服务 / 任务中心 / 账号 */
/* 顶部中间原来的「画布模式 / 我的项目」切换菜单已去掉：项目卡片上就有「工作台 / 画布」，
   工作台有「◀ 剧本项目」返回，画布有标签栏，这个菜单只是重复入口，还会盖住首页标题 */

function Logo() {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true">
      <defs>
        <linearGradient id="sh-logo-g" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#ff5fa2" />
          <stop offset="0.5" stopColor="#a35bff" />
          <stop offset="1" stopColor="#4b7bff" />
        </linearGradient>
      </defs>
      <path
        d="M22 5.5c-4.6-2.2-13.5-1-13.5 5 0 6.4 14.8 4.6 14.8 11 0 6-9.6 6.6-14.3 3.6"
        fill="none"
        stroke="url(#sh-logo-g)"
        strokeWidth="6"
        strokeLinecap="round"
      />
    </svg>
  )
}

/* ---------- 画布标签页：最近打开的项目画布，像浏览器标签一样切换 ---------- */
type CanvasTab = { id: string; title: string }
const TABS_KEY = 'sh.canvasTabs'
const MAX_TABS = 8
function readTabs(): CanvasTab[] {
  try {
    const raw = JSON.parse(window.localStorage.getItem(TABS_KEY) || '[]')
    return Array.isArray(raw) ? raw.filter((t) => t && typeof t.id === 'string').slice(0, MAX_TABS) : []
  } catch {
    return []
  }
}
function writeTabs(tabs: CanvasTab[]) {
  try {
    window.localStorage.setItem(TABS_KEY, JSON.stringify(tabs.slice(0, MAX_TABS)))
  } catch {
    /* 存不了就只在本次会话里有效 */
  }
}

/** 画布页通过这个事件把标题和保存状态告诉顶栏 */
export type CanvasMetaDetail = {
  id: string
  title: string
  save: 'saved' | 'saving' | 'error' | 'idle'
  saveText?: string
  beforeLeave?: () => Promise<boolean>
}
export const CANVAS_META_EVENT = 'shuo:canvas-meta'

/** 本次页面加载里已经核对过是否还存在的项目 id（见 CanvasTabs） */
const checkedTabIds = new Set<string>()

function CanvasTabs({ currentId, meta, leave }: {
  currentId: string
  meta: CanvasMetaDetail | null
  leave: (proceed: () => void) => void
}) {
  const nav = useNavigate()
  const [tabs, setTabs] = useState<CanvasTab[]>(readTabs)
  const latestTabs = useRef(tabs)
  latestTabs.current = tabs

  useEffect(() => {
    setTabs((prev) => {
      if (prev.some((t) => t.id === currentId)) return prev
      const next = [...prev, { id: currentId, title: '画布' }].slice(-MAX_TABS)
      writeTabs(next)
      return next
    })
  }, [currentId])

  /*
   * 标签只记在本机（localStorage）。项目在别处被删掉（项目列表、接口、别的设备）后，标签还挂着，
   * 点进去是空页面。打开画布页时把每个标签核对一遍：接口回 404 的就移除；网络失败、其他错误不动。
   * 每个 id 每次加载页面只核对一次。
   */
  useEffect(() => {
    const pending = tabs.filter((t) => !checkedTabIds.has(t.id))
    pending.forEach((t) => checkedTabIds.add(t.id))
    pending.forEach((t) => {
      get(`/projects/${t.id}`).catch((error: unknown) => {
        if (!(error instanceof ApiError) || error.status !== 404) return
        setTabs((prev) => {
          const next = prev.filter((item) => item.id !== t.id)
          if (next.length !== prev.length) writeTabs(next)
          return next
        })
      })
    })
  }, [tabs])

  useEffect(() => {
    if (!meta?.title || meta.id !== currentId) return
    setTabs((prev) => {
      if (!prev.some(t => t.id === currentId && t.title !== meta.title)) return prev
      const next = prev.map(t => t.id === currentId ? { ...t, title: meta.title } : t)
      writeTabs(next)
      return next
    })
  }, [currentId, meta?.id, meta?.title])

  /* 设置里点了「清空标签」：重读（当前画布仍保留一个标签） */
  useEffect(() => {
    const onReset = () => {
      const next = [{ id: currentId, title: meta?.id === currentId ? meta.title || '画布' : '画布' }]
      writeTabs(next)
      setTabs(next)
    }
    window.addEventListener(CANVAS_TABS_RESET_EVENT, onReset)
    return () => window.removeEventListener(CANVAS_TABS_RESET_EVENT, onReset)
  }, [currentId, meta])

  function close(id: string) {
    // 保存当前画布时，用户可能已经关掉旁边的标签。
    const index = latestTabs.current.findIndex((t) => t.id === id)
    const next = latestTabs.current.filter((t) => t.id !== id)
    setTabs(next)
    writeTabs(next)
    if (id !== currentId) return
    const fallback = next[Math.min(index, next.length - 1)]
    nav(fallback ? `/projects/${fallback.id}/canvas` : '/projects?list=1')
  }

  return (
    <div className="sh-ctabs" role="tablist" aria-label="已打开的画布">
      {tabs.map((t) => {
        const on = t.id === currentId
        const state = on && meta?.id === t.id ? meta.save : 'idle'
        return (
          <div key={t.id} className={`sh-ctab${on ? ' on' : ''}`} role="tab" aria-selected={on}>
            <button type="button" className="sh-tab-main" onClick={() => !on && leave(() => nav(`/projects/${t.id}/canvas`))}
              title={on && meta?.saveText ? `${t.title} · ${meta.saveText}` : t.title}>
              {on && state !== 'idle' ? <i className={`sh-tab-dot ${state}`} aria-hidden="true" /> : null}
              <span>{t.title}</span>
            </button>
            <button type="button" className="sh-tab-x" aria-label={`关闭 ${t.title}`} onClick={() => on ? leave(() => close(t.id)) : close(t.id)}>×</button>
          </div>
        )
      })}
      <button type="button" className="sh-tab-add" title="回到项目列表，打开或新建画布" aria-label="回到项目列表，打开或新建画布" onClick={() => leave(() => nav('/projects?list=1'))}>
        +
      </button>
    </div>
  )
}

export default function ShuoHeader() {
  const { user } = useAuth()
  const feed = useTaskFeed()
  const loc = useLocation()
  const canvasId = /^\/projects\/([^/]+)\/canvas/.exec(loc.pathname)?.[1] || ''
  const nav = useNavigate()
  const [meta, setMeta] = useState<CanvasMetaDetail | null>(null)
  const leaving = useRef<Promise<boolean> | null>(null)
  useEffect(() => {
    const onMeta = (event: Event) => setMeta((event as CustomEvent<CanvasMetaDetail>).detail)
    window.addEventListener(CANVAS_META_EVENT, onMeta)
    return () => window.removeEventListener(CANVAS_META_EVENT, onMeta)
  }, [])
  useEffect(() => {
    if (!canvasId) setMeta(null)
    return () => { leaving.current = null }
  }, [canvasId])
  async function leave(proceed: () => void) {
    if (leaving.current) return
    if (meta?.id === canvasId && meta.beforeLeave) {
      const pending = meta.beforeLeave()
      leaving.current = pending
      const saved = await pending
      if (leaving.current !== pending) return
      leaving.current = null
      if (!saved) return
    }
    proceed()
  }

  /* ---------- AI 助手统一入口：只在有上下文的页面出现，自动交给当前页面的面板 ---------- */
  const aiCtx: '' | 'workspace' | 'canvas' = canvasId ? 'canvas' : /^\/comic\/[^/]+/.test(loc.pathname) ? 'workspace' : ''
  const [aiOpen, setAiOpen] = useState(false)
  const pendingAi = useRef(false)
  const aiEvent = aiCtx === 'workspace' ? WORKSPACE_ASSISTANT_EVENT : CANVAS_AGENT_EVENT
  useLayoutEffect(() => {
    if (!aiCtx || pendingAi.current) setAiOpen(false)
    pendingAi.current = false
    const onState = (event: Event) => {
      const detail = (event as CustomEvent<AiStateDetail>).detail
      if (detail?.source !== aiCtx) return
      if (pendingAi.current) {
        pendingAi.current = false
        if (!detail.open) {
          window.dispatchEvent(new CustomEvent<AiToggleDetail>(aiEvent, { detail: { toggle: true } }))
          return
        }
      }
      setAiOpen(detail.open)
    }
    window.addEventListener(AI_STATE_EVENT, onState)
    return () => window.removeEventListener(AI_STATE_EVENT, onState)
  }, [aiCtx, aiEvent, loc.pathname])
  function toggleAi() {
    const detail: AiToggleDetail = { toggle: true }
    window.dispatchEvent(new CustomEvent<AiToggleDetail>(aiEvent, { detail }))
    // 顶栏先于页面模块加载。只在本页首次报告状态时兑现，连按两次抵消。
    if (!detail.handled) {
      pendingAi.current = !pendingAi.current
      setAiOpen(pendingAi.current)
    }
  }

  return (
    <header className="sh-header">
      <div className="sh-left">
        {/* 版本号不再常驻顶栏（设置 → 常规 / 错误诊断里有），悬停 logo 可看 */}
        <Link to="/projects" className="sh-logo" aria-label="ShotFilm" title={`ShotFilm V${desktopVersion || pkg.version} · 回到首页`} onClick={event => {
          if (!canvasId || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          void leave(() => nav('/projects'))
        }}>
          <Logo />
          <span>ShotFilm</span>
        </Link>
        {canvasId ? <CanvasTabs currentId={canvasId} meta={meta} leave={leave} /> : null}
      </div>
      <div className="sh-center" aria-hidden="true" />
      <div className="sh-right">
        {(loc.pathname === '/projects' || loc.pathname === '/assets') && (
          <div className="sh-pts sh-library-link">
            {loc.pathname === '/projects' ? (
              <Link to="/assets"><FolderOpen size={15} aria-hidden />素材库</Link>
            ) : (
              <Link to="/projects?list=1"><LayoutGrid size={15} aria-hidden />我的项目</Link>
            )}
          </div>
        )}
        {aiCtx ? (
          <button type="button" className={`sh-ai-entry${aiOpen ? ' on' : ''}`} aria-pressed={aiOpen}
            title={aiCtx === 'canvas' ? 'AI 助手：会带上当前画布和选中的节点' : 'AI 助手：会带上当前项目、分集和所在步骤'}
            onClick={toggleAi}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
              <path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
            </svg>
            AI 助手
          </button>
        ) : null}
        {/* 不做积分 / 付费：这里打开「模型服务API」，看各渠道的配置与连通状态 */}
        {/* 原来旁边还有一个「+」，打开的是同一个页面，重复入口已去掉 */}
        <div className="sh-pts">
          <button type="button" title="打开设置里的「服务与模型」：渠道、API Key、ComfyUI 机器和状态" onClick={() => openSettings('models')}>
            <SlidersHorizontal size={14} aria-hidden />模型服务
          </button>
        </div>
        {/* 任务中心：点铃铛弹出面板（进行中 / 失败 / 已完成），不再跳转页面 */}
        <TaskBell feed={feed} />
        <button type="button" className="sh-member" aria-label={desktopVersion ? '本机工作区' : '账号'}
          title={desktopVersion ? '本机工作区 · 数据与设置' : user?.nickname ? `账号 · ${user.nickname}` : '账号与资料'}
          onClick={() => openSettings('account')}>
          {desktopVersion ? <><Monitor size={15} aria-hidden /><span>本机</span></>
            : <><CircleUserRound size={15} aria-hidden /><span>账号</span></>}
        </button>
      </div>
    </header>
  )
}
