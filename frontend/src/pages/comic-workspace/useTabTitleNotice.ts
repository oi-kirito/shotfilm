/* 浏览器标签页标题提醒（U3-A；工作台、首页、画布共用，q1125b）：
   - 有任务在跑：「(2) 生成中 · 项目名 - ShotFilm」；
   - 页面在后台时任务都跑完了：「✅ 已完成 · 项目名」，有失败的：「⚠ 有任务失败 · 项目名」；
   - 切回这个标签页就恢复正常标题；离开工作台还原成进来之前的标题。 */

import { useCallback, useEffect, useRef } from 'react'

const APP = 'ShotFilm'

export function useTabTitleNotice(projectTitle: string | null | undefined, liveCount: number) {
  const name = (projectTitle || '').trim()
  const baseTitle = name ? `${name} - ${APP}` : APP
  /** 页面在后台时出的结果：'' 没有；'done' 完成；'failed' 有失败。切回来清掉 */
  const noticeRef = useRef<'' | 'done' | 'failed'>('')
  const prevCount = useRef(liveCount)
  const originalRef = useRef<string | null>(null)

  const apply = useCallback(() => {
    if (typeof document === 'undefined') return
    let next = baseTitle
    if (liveCount > 0) next = `(${liveCount}) 生成中 · ${baseTitle}`
    else if (noticeRef.current === 'failed') next = `⚠ 有任务失败 · ${baseTitle}`
    else if (noticeRef.current === 'done') next = `✅ 已完成 · ${baseTitle}`
    if (document.title !== next) document.title = next
  }, [baseTitle, liveCount])

  useEffect(() => {
    if (originalRef.current === null) originalRef.current = document.title
    return () => {
      document.title = originalRef.current || APP
    }
  }, [])

  useEffect(() => {
    const before = prevCount.current
    prevCount.current = liveCount
    if (before > 0 && liveCount === 0 && document.hidden && noticeRef.current !== 'failed') noticeRef.current = 'done'
    apply()
  }, [liveCount, apply])

  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return
      noticeRef.current = ''
      apply()
    }
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('focus', onVisible)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('focus', onVisible)
    }
  }, [apply])

  /** 有任务失败时调用：页面在后台就把标题换成失败提醒 */
  const noteFailed = useCallback(() => {
    if (!document.hidden) return
    noticeRef.current = 'failed'
    apply()
  }, [apply])

  return noteFailed
}
