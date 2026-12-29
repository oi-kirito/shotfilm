import { useEffect, useRef } from 'react'

/** 后端退出前提交最新编辑。工坊也可在画布内嵌打开，页面卸载时解除注册。 */
export function useDesktopClose(save: () => Promise<boolean>) {
  const current = useRef(save)
  current.current = save
  useEffect(() => {
    const unregister = window.shotfilmDesktop?.beforeClose?.(async () => {
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      await new Promise(resolve => window.setTimeout(resolve, 0))
      return current.current()
    })
    if (!unregister) return
    window.addEventListener('pagehide', unregister)
    return () => {
      window.removeEventListener('pagehide', unregister)
      unregister()
    }
  }, [])
}
