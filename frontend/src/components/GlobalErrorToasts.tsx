import { useEffect, useRef } from 'react'
import { ApiError, shouldReportError } from '../lib/api'
import { friendlyError } from '../lib/friendlyError'
import { useToast } from '../lib/store'

/**
 * 全局兜底（q1125）：没人接的 Promise 报错（unhandledrejection）和脚本报错，统一换成一条中文 Toast，
 * 同一条 5 秒内只弹一次；不出白屏、不出报错浮层。
 *
 * 不弹的：用户自己取消的请求、登录失效（会回登录页）、连不上后端（顶部有「正在重连后端」细条）、
 * 后台顺带查询碰到的 404 / 405、浏览器自身的 ResizeObserver 提示和跨域脚本的「Script error.」。
 * 这些只在控制台留一条 warn，方便排查。
 */

const CHUNK_ERROR =
  /Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module|ChunkLoadError|Loading chunk \S+ failed|Unable to preload CSS/i
const IGNORED_MESSAGE = /ResizeObserver loop|^Script error\.?$/i

function isAbort(reason: unknown) {
  return (
    (reason instanceof DOMException || reason instanceof Error) &&
    reason.name === 'AbortError'
  )
}

/** 把报错换成给用户看的一句中文；返回空串表示不弹 */
function describeUnhandled(reason: unknown): string {
  if (reason == null || isAbort(reason)) return ''
  if (reason instanceof ApiError) {
    if (reason.status === 401) return ''
    if (reason.status === 0 && !reason.timeout) return ''
    if (reason.status === 404 || reason.status === 405) return ''
    return friendlyError(reason).text
  }
  const message = (
    reason instanceof Error ? reason.message : typeof reason === 'string' ? reason : ''
  ).trim()
  if (!message) return '有一步操作没有完成，请重试；还不行请刷新页面'
  if (IGNORED_MESSAGE.test(message)) return ''
  if (CHUNK_ERROR.test(message)) return '页面文件刚更新过，请刷新页面（Ctrl+F5）后再试'
  if (!/[\u4e00-\u9fff]/.test(message)) {
    return `页面操作出错，请重试；还不行请刷新页面（${message.slice(0, 80)}）`
  }
  return friendlyError(message).text
}

export default function GlobalErrorToasts() {
  const toast = useToast()
  const errRef = useRef(toast.err)
  errRef.current = toast.err

  useEffect(() => {
    const report = (reason: unknown) => {
      const text = describeUnhandled(reason)
      if (!text || !shouldReportError(text)) return
      errRef.current(text)
    }
    const onRejection = (event: PromiseRejectionEvent) => {
      /* 自己记一条 warn 并提示用户，不让浏览器再刷一条「Uncaught (in promise)」 */
      event.preventDefault()
      console.warn('[ShotFilm] 未处理的异步错误', event.reason)
      report(event.reason)
    }
    const onError = (event: ErrorEvent) => {
      const reason: unknown = event.error ?? event.message
      if (typeof reason === 'string' && IGNORED_MESSAGE.test(reason.trim())) return
      console.warn('[ShotFilm] 未处理的脚本错误', reason)
      report(reason)
    }
    window.addEventListener('unhandledrejection', onRejection)
    window.addEventListener('error', onError)
    return () => {
      window.removeEventListener('unhandledrejection', onRejection)
      window.removeEventListener('error', onError)
    }
  }, [])

  return null
}
