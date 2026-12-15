import { memo, useSyncExternalStore } from 'react'
import { relativeTime } from '../lib/format'

/* 全页共享的分钟计时器：只有一个 setInterval，所有实例订阅它；页面不可见时暂停，回到前台立刻补一次 */
const listeners = new Set<() => void>()
let minute = Math.floor(Date.now() / 60000)
let timer: ReturnType<typeof setInterval> | null = null

function tick() {
  const m = Math.floor(Date.now() / 60000)
  if (m === minute) return
  minute = m
  listeners.forEach((fn) => fn())
}
function onVisible() {
  if (document.hidden) {
    if (timer) { clearInterval(timer); timer = null }
  } else {
    tick()
    if (!timer && listeners.size) timer = setInterval(tick, 60000)
  }
}
function subscribe(fn: () => void) {
  listeners.add(fn)
  if (listeners.size === 1) {
    document.addEventListener('visibilitychange', onVisible)
    if (!document.hidden) { tick(); timer = setInterval(tick, 60000) }
  }
  return () => {
    listeners.delete(fn)
    if (listeners.size === 0) {
      document.removeEventListener('visibilitychange', onVisible)
      if (timer) { clearInterval(timer); timer = null }
    }
  }
}
const getMinute = () => minute

/** 「x 分钟前更新」：自己每分钟刷新，只重渲染这个小组件，不连累整张卡片 */
function RelativeUpdatedText({ iso }: { iso?: string | null }) {
  useSyncExternalStore(subscribe, getMinute)
  const t = relativeTime(iso)
  return <>{t ? `${t}更新` : '尚未更新'}</>
}

export default memo(RelativeUpdatedText)
