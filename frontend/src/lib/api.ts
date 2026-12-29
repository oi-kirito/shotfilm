/* 统一 API 客户端：token 持久化、错误归一化、401 自动登出 */

const DEFAULT_BASE = (import.meta.env.VITE_API_BASE as string | undefined) || '/api/v1'
const TOKEN_KEY = 'sf_token'
const SERVER_KEY = 'sf_server'

let token: string = globalThis.localStorage?.getItem(TOKEN_KEY) || ''
let onUnauthorized: (() => void) | null = null
let apiBase = DEFAULT_BASE
export let desktopVersion = ''

function normalizeApiBase(value: string) {
  const trimmed = value.trim().replace(/\/+$/, '')
  if (!trimmed) return DEFAULT_BASE
  return trimmed.endsWith('/api/v1') ? trimmed : `${trimmed}/api/v1`
}

export function setApiBase(value: string | null | undefined) {
  if (!value) {
    apiBase = DEFAULT_BASE
    window.shotfilmDesktop?.setSession?.({ apiBase, token })
    return
  }
  apiBase = normalizeApiBase(value)
  localStorage.setItem(SERVER_KEY, value.trim())
  window.shotfilmDesktop?.setSession?.({ apiBase, token })
}

/** 桌面版端口和凭据随进程变化，不能沿用旧地址，也不将凭据写入浏览器存储。 */
export function setLocalSession(session: { apiBase: string; token: string; version: string }) {
  apiBase = normalizeApiBase(session.apiBase)
  token = session.token
  desktopVersion = session.version
  if (location.protocol === 'shotfilm:') {
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(SERVER_KEY)
  }
}

export function getApiBase() {
  return apiBase
}

export function getServerAddress() {
  return localStorage.getItem(SERVER_KEY) || ''
}

function serverOrigin() {
  if (!apiBase.startsWith('http')) return ''
  try {
    return new URL(apiBase).origin
  } catch {
    return ''
  }
}

/** 随客户端打包的公开资源，不能跟着远程后端地址走。 */
function bundledAssetUrl(path: string) {
  const rel = path.replace(/^\.?\//, '')
  if (window.location.protocol === 'file:') {
    return new URL(rel, document.baseURI).toString()
  }
  return `/${rel}`
}

function isBundledAsset(path: string) {
  const rel = path.replace(/^\.?\//, '')
  return (
    rel.startsWith('voice_samples/') ||
    rel.startsWith('comic-styles/') ||
    rel === 'favicon.svg'
  )
}

export function getToken() {
  return token
}

export function setToken(next: string | null) {
  token = next || ''
  if (window.shotfilmDesktop?.getLocalSession) return
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
  window.shotfilmDesktop?.setSession?.({ apiBase, token })
}

export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
}

/** 401：清掉本地登录并交给 store 跳登录页。api() 和不走 api() 的流式请求（lib/generationStream）共用，行为一致。
 *  requestToken = 发请求时用的 token；这期间已经重新登录 / 换了账号（token 变了）就不踢。 */
export function notifyUnauthorized(requestToken: string = token) {
  if (token !== requestToken) return
  setToken(null)
  onUnauthorized?.()
}

/** 401 时给用户看的话 */
export const UNAUTHORIZED_MESSAGE = '登录已失效，请重新登录'

/* ---------- 后端连接状态：连续 2 次连不上就算「断开」，断开期间每 3 秒探一次 /health，通了自动恢复 ---------- */
type BackendListener = (down: boolean) => void
let backendFailures = 0
let backendDown = false
let backendProbeTimer: number | null = null
const backendListeners = new Set<BackendListener>()

function setBackendDown(next: boolean) {
  if (backendDown === next) return
  backendDown = next
  backendListeners.forEach((fn) => fn(next))
  if (next) scheduleBackendProbe()
  else if (backendProbeTimer !== null) {
    window.clearTimeout(backendProbeTimer)
    backendProbeTimer = null
  }
}

function noteBackendFailure() {
  backendFailures += 1
  if (backendFailures >= 2) setBackendDown(true)
}

function noteBackendOk() {
  backendFailures = 0
  setBackendDown(false)
}

async function probeBackend() {
  try {
    const res = await fetch(`${apiBase}/health`, { cache: 'no-store' })
    const text = await res.text()
    if (res.ok || (res.status < 500 && text)) {
      noteBackendOk()
      return true
    }
  } catch {
    /* 还是连不上 */
  }
  return false
}

function scheduleBackendProbe(delay = 3000) {
  if (backendProbeTimer !== null) window.clearTimeout(backendProbeTimer)
  backendProbeTimer = window.setTimeout(async () => {
    backendProbeTimer = null
    if (!backendDown) return
    if (!(await probeBackend())) scheduleBackendProbe()
  }, delay)
}

/** 订阅后端是否断开；返回取消订阅函数。订阅时立刻回调一次当前状态 */
export function subscribeBackendDown(fn: BackendListener) {
  backendListeners.add(fn)
  fn(backendDown)
  return () => {
    backendListeners.delete(fn)
  }
}

/** 断开提示条上的「立即重试」 */
export function retryBackendNow() {
  return probeBackend().then((ok) => {
    if (!ok && backendDown) scheduleBackendProbe()
    return ok
  })
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    if (backendDown) void retryBackendNow()
  })
}

export class ApiError extends Error {
  status: number
  detail: unknown
  /** 请求超时（没等到后端回应），不是后端拒绝 */
  timeout: boolean
  constructor(status: number, message: string, detail?: unknown, timeout = false) {
    super(message)
    this.status = status
    this.detail = detail
    this.timeout = timeout
  }
}

type Options = {
  method?: string
  body?: unknown
  query?: Record<string, unknown>
  signal?: AbortSignal
  raw?: boolean
  /** 超时毫秒数，0 = 不设超时。不传时按请求类型取默认值（见 requestTimeout） */
  timeoutMs?: number
  /** 幂等 GET 遇到网络错误或 502/503/504 时自动重试的次数，默认 2 */
  retries?: number
}

/* ---------- 超时 / 自动重试 / 中文报错（q1125） ---------- */
/** 普通读请求：30 秒 */
const READ_TIMEOUT_MS = 30_000
/** 保存类（PUT / PATCH / DELETE）：超时后改动不一定没生效，给宽一点；SQLite 写锁最多也要等 30 秒 */
const WRITE_TIMEOUT_MS = 60_000
/** 查上游 / 扫工作流这类慢的读请求 */
const SLOW_READ_TIMEOUT_MS = 120_000
/** POST 大多是生成 / 上传 / 解析，后端照样在跑、前端掐断只会让人重复点，所以默认不设超时；只有这些又快又能重复点的按普通请求算 */
const QUICK_POST = /^\/(auth\/(login|register|logout)|tasks\/[^/]+\/(cancel|retry))(\?|$)/
// 这些接口只返回排队结果，视频本身在后台生成。超时后不能自动重投。
const VIDEO_QUEUE = /^\/projects\/[^/]+\/episodes\/[^/]+\/(auto|render|fragments\/[^/]+\/render)(\?|$)/
const SLOW_READ = /\/(export|package|download|discover|upstream)(\/|\?|$)/
/** 幂等 GET 的重试间隔（退避） */
const RETRY_DELAYS_MS = [600, 1600]
const RETRY_STATUS = new Set([502, 503, 504])
/** 网络错误 / 代理空包 / 502-504：可以自动重试的报错 */
const transientErrors = new WeakSet<ApiError>()

function relativePath(path: string) {
  if (!path.startsWith('http')) return path
  try {
    return new URL(path).pathname.replace(/^\/api\/v1/, '')
  } catch {
    return path
  }
}

function requestTimeout(method: string, path: string, body: unknown, explicit?: number) {
  if (explicit !== undefined) return Math.max(0, explicit)
  if (body instanceof FormData || body instanceof Blob) return 0
  const rel = relativePath(path)
  if (method === 'GET' || method === 'HEAD') return SLOW_READ.test(rel) ? SLOW_READ_TIMEOUT_MS : READ_TIMEOUT_MS
  if (method === 'POST') return QUICK_POST.test(rel) || VIDEO_QUEUE.test(rel) ? READ_TIMEOUT_MS : 0
  return WRITE_TIMEOUT_MS
}

function hasCjk(text: string) {
  return /[\u4e00-\u9fff]/.test(text)
}

function isLocalBackend() {
  try {
    const host = new URL(apiBase, window.location.href).hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

/** 「下一步怎么做」：桌面版重开应用；本机开发重启后端；线上联系管理员 */
export function restartHint() {
  if (window.shotfilmDesktop) return '请关闭后重新打开 ShotFilm'
  if (isLocalBackend()) return '请重启后端（双击仓库根目录的 _check_and_run.cmd）'
  return '请稍后再试；一直不行请联系管理员'
}

function networkMessage() {
  if (window.shotfilmDesktop) return '本地服务暂时不可用，请关闭后重新打开 ShotFilm'
  return isLocalBackend()
    ? '无法连接服务器：后端没有响应。请确认后端已启动（双击仓库根目录的 _check_and_run.cmd），连上后页面会自动恢复'
    : '无法连接服务器：请检查网络，连上后页面会自动恢复'
}

function timeoutMessage(method: string, timeoutMs: number) {
  const seconds = Math.round(timeoutMs / 1000)
  if (method === 'GET' || method === 'HEAD') {
    return `读取超时：${seconds} 秒没有响应，后端可能正忙。请稍后重试；一直这样的话${restartHint()}`
  }
  return `请求超时：${seconds} 秒没有响应，这次改动不一定已保存。请刷新页面确认后再试`
}

/** FastAPI / 代理给的通用英文短语：本身没信息量，不往中文提示里带 */
const GENERIC_HTTP_TEXT =
  /^(bad request|unauthorized|forbidden|not authenticated|conflict|payload too large|request entity too large|unprocessable entity|too many requests|internal server error|bad gateway|service unavailable|gateway timeout|请求失败（\d+）)$/i

/** 后端没写中文说明的报错，按状态码换成中文 + 下一步怎么做；后端写好的中文原样保留 */
function chineseHttpMessage(status: number, message: string): string {
  const text = message.trim()
  /* 404 / 405 的原文不改：好几处页面按「Not Found」判断「后端还没加载这个接口」 */
  if (status === 404 || status === 405) return text || `请求失败（${status}）`
  if (text && hasCjk(text)) return text
  const tech = text && !GENERIC_HTTP_TEXT.test(text) ? `（${text.slice(0, 200)}）` : ''
  if (status === 400) return `请求内容有误${tech}。请检查填写的内容后重试`
  if (status === 403) return `没有权限做这个操作${tech}。请确认登录的账号`
  if (status === 408) return `请求超时${tech}。请稍后重试`
  if (status === 409) return `数据已经被别处改过${tech}。请刷新页面后再试`
  if (status === 413) return `文件或内容太大，服务器拒收${tech}。请换小一点的文件再试`
  if (status === 422) return `提交的数据没通过检查${tech}。请刷新页面后重试；还不行请把这条信息发给开发者`
  if (status === 429) return `请求太频繁${tech}，请稍等几秒再试`
  if (RETRY_STATUS.has(status)) return `后端暂时不可用（可能正在重启或太忙）${tech}。请稍等几秒再试`
  if (status >= 500) return `后端出错了${tech}。请稍后重试；反复出现请把这条信息发给开发者`
  return `请求失败（${status}）${tech}。请稍后重试`
}

function abortError() {
  return new DOMException('请求已取消', 'AbortError')
}

/** 可被调用方 signal 打断的等待 */
function waitFor(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError())
      return
    }
    const onAbort = () => {
      window.clearTimeout(timer)
      reject(abortError())
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const recentErrorAt = new Map<string, number>()

/** 同一条报错 5 秒内只提示一次：返回 true 表示这次该弹出来 */
export function shouldReportError(message: string, windowMs = 5000) {
  const key = message.trim()
  if (!key) return false
  const now = Date.now()
  if (now - (recentErrorAt.get(key) ?? 0) < windowMs) return false
  recentErrorAt.set(key, now)
  if (recentErrorAt.size > 100) {
    for (const [k, at] of recentErrorAt) {
      if (now - at > 60_000) recentErrorAt.delete(k)
    }
  }
  return true
}

/** 现在是否处于「连不上后端」状态（顶部重连条正在显示） */
export function isBackendDown() {
  return backendDown
}

function buildUrl(path: string, query?: Record<string, unknown>) {
  const url = path.startsWith('http') ? path : apiBase + path
  if (!query) return url
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    qs.append(k, String(v))
  }
  const s = qs.toString()
  return s ? `${url}${url.includes('?') ? '&' : '?'}${s}` : url
}

/** detail 可能是字符串、数组（Pydantic）或对象，统一转成可读文案 */
function normalizeDetail(detail: unknown, fallback: string): string {
  if (!detail) return fallback
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    const parts = detail
      .map((d) => {
        if (typeof d === 'string') return d
        if (d && typeof d === 'object' && 'msg' in d) {
          const item = d as { msg?: string; loc?: unknown[] }
          const loc = Array.isArray(item.loc) ? item.loc.slice(1).join('.') : ''
          return loc ? `${loc}: ${item.msg}` : String(item.msg)
        }
        return JSON.stringify(d)
      })
      .filter(Boolean)
    if (parts.length) return parts.join('；')
  }
  if (typeof detail === 'object') {
    const obj = detail as Record<string, unknown>
    if (typeof obj.msg === 'string') return obj.msg
    if (typeof obj.message === 'string') return obj.message
    return JSON.stringify(detail)
  }
  return fallback
}

async function requestOnce<T>(path: string, opts: Options, method: string, timeoutMs: number): Promise<T> {
  const { body, query, signal } = opts
  const url = buildUrl(path, query)
  const requestToken = desktopVersion && new URL(url).origin !== serverOrigin() ? '' : token
  const headers: Record<string, string> = {}
  if (requestToken) headers.Authorization = `Bearer ${requestToken}`
  let payload: BodyInit | undefined
  if (body instanceof FormData) {
    payload = body
  } else if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }

  /* 调用方的 signal 和超时合成一个：谁先到就掐断，事后能分清是哪一个 */
  const controller = new AbortController()
  let timedOut = false
  const onCallerAbort = () => controller.abort()
  if (signal?.aborted) controller.abort()
  else signal?.addEventListener('abort', onCallerAbort, { once: true })
  const timer = timeoutMs > 0
    ? window.setTimeout(() => {
        timedOut = true
        controller.abort()
      }, timeoutMs)
    : null
  const cleanup = () => {
    if (timer !== null) window.clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
  const failed = (error: unknown): never => {
    cleanup()
    if (signal?.aborted) throw error
    if (method === 'POST' && VIDEO_QUEUE.test(relativePath(path))) {
      if (!timedOut) noteBackendFailure()
      const reason = timedOut ? '出片提交超时' : '出片提交时连接中断'
      throw new ApiError(0, reason + '，任务可能已经创建。请先查看任务中心，避免重复提交', undefined, timedOut)
    }
    if (timedOut) throw new ApiError(0, timeoutMessage(method, timeoutMs), undefined, true)
    noteBackendFailure()
    const err = new ApiError(0, networkMessage())
    transientErrors.add(err)
    throw err
  }

  let res: Response
  try {
    res = await fetch(url, {
      method: opts.method || 'GET',
      headers,
      body: payload,
      cache: 'no-store',
      signal: controller.signal,
    })
  } catch (error) {
    return failed(error)
  }

  if (res.status === 401) {
    cleanup()
    notifyUnauthorized(requestToken)
    throw new ApiError(401, UNAUTHORIZED_MESSAGE)
  }

  let text: string
  try {
    text = await res.text()
  } catch (error) {
    return failed(error)
  }
  cleanup()

  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  /* 后端没起来时：开发 / 预览服务器的代理回 5xx 空包，nginx 这类网关回 502/503/504 的 HTML 页；
     后端自己的报错一定是 JSON 说明 */
  const proxyEmpty = res.status >= 500 && !text.trim()
  const gatewayDown = !proxyEmpty && RETRY_STATUS.has(res.status) && !(data && typeof data === 'object')
  if (proxyEmpty || gatewayDown) noteBackendFailure()
  else noteBackendOk()

  if (!res.ok) {
    const detail = data && typeof data === 'object' && 'detail' in (data as object)
      ? (data as { detail: unknown }).detail
      : data
    const raw = gatewayDown ? '' : normalizeDetail(detail, `请求失败（${res.status}）`)
    const err = new ApiError(
      res.status,
      proxyEmpty ? networkMessage() : chineseHttpMessage(res.status, raw),
      detail,
    )
    /* 502-504 带了后端写的中文说明（比如上游模型报错）时重试也是同样结果，不重试 */
    if (proxyEmpty || gatewayDown || (RETRY_STATUS.has(res.status) && !hasCjk(raw))) transientErrors.add(err)
    throw err
  }
  return data as T
}

export async function api<T = unknown>(path: string, opts: Options = {}): Promise<T> {
  const method = (opts.method || 'GET').toUpperCase()
  const idempotent = method === 'GET' || method === 'HEAD'
  const timeoutMs = requestTimeout(method, path, opts.body, opts.timeoutMs)
  /* 已经显示「正在重连后端」时不再逐个重试，直接失败，等重连条探测恢复 */
  const retries = idempotent && !backendDown
    ? Math.max(0, Math.min(opts.retries ?? RETRY_DELAYS_MS.length, RETRY_DELAYS_MS.length))
    : 0
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await requestOnce<T>(path, opts, method, timeoutMs)
    } catch (error) {
      const retryable = error instanceof ApiError && transientErrors.has(error)
      if (!retryable || attempt >= retries || opts.signal?.aborted) throw error
      await waitFor(RETRY_DELAYS_MS[attempt] + Math.round(Math.random() * 200), opts.signal)
    }
  }
}

type FileHandle = {
  createWritable: () => Promise<{
    write: (data: Uint8Array) => Promise<void>
    close: () => Promise<void>
    abort?: () => Promise<void>
  }>
}

type SavePickerAcceptType = {
  description: string
  accept: Record<string, string[]>
}

type SavePickerWindow = Window & {
  showSaveFilePicker?: (options: {
    suggestedName?: string
    types?: SavePickerAcceptType[]
  }) => Promise<FileHandle>
}

const DOWNLOAD_FILE_TYPES: Record<
  string,
  { description: string; mime: string }
> = {
  mp4: { description: 'MP4 视频', mime: 'video/mp4' },
  webm: { description: 'WebM 视频', mime: 'video/webm' },
  mov: { description: 'MOV 视频', mime: 'video/quicktime' },
  m4v: { description: 'M4V 视频', mime: 'video/x-m4v' },
  mp3: { description: 'MP3 音频', mime: 'audio/mpeg' },
  wav: { description: 'WAV 音频', mime: 'audio/wav' },
  m4a: { description: 'M4A 音频', mime: 'audio/mp4' },
  aac: { description: 'AAC 音频', mime: 'audio/aac' },
  ogg: { description: 'OGG 音频', mime: 'audio/ogg' },
  png: { description: 'PNG 图片', mime: 'image/png' },
  jpg: { description: 'JPEG 图片', mime: 'image/jpeg' },
  jpeg: { description: 'JPEG 图片', mime: 'image/jpeg' },
  webp: { description: 'WebP 图片', mime: 'image/webp' },
  gif: { description: 'GIF 图片', mime: 'image/gif' },
}

function savePickerTypes(filename: string): SavePickerAcceptType[] | undefined {
  const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase()
  const fileType = extension ? DOWNLOAD_FILE_TYPES[extension] : undefined
  if (!extension || !fileType) return undefined
  return [
    {
      description: fileType.description,
      accept: { [fileType.mime]: [`.${extension}`] },
    },
  ]
}

function triggerBlobDownload(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000)
}

export function resolveFileDownloadUrl(path: string): string {
  if (path.startsWith('http') || path.startsWith('data:') || path.startsWith('blob:')) {
    return path
  }
  if (
    path.startsWith('/static/') ||
    path.startsWith('/preview/') ||
    path.startsWith('/thumb/')
  ) {
    return mediaUrl(path)
  }
  return buildUrl(path)
}

async function errorFromResponse(res: Response, fallback: string) {
  let detail: unknown = null
  try {
    const text = await res.text()
    if (text) {
      detail = JSON.parse(text)
    }
  } catch {
    /* 非 JSON 响应使用状态码兜底 */
  }
  const value =
    detail && typeof detail === 'object' && 'detail' in detail
      ? (detail as { detail: unknown }).detail
      : detail
  return new ApiError(res.status, normalizeDetail(value, fallback))
}

/** 下载大文件；Chromium 支持时边接收边写盘，避免把整个案例包放进内存。 */
export async function downloadFile(path: string, filename: string): Promise<boolean> {
  const url = resolveFileDownloadUrl(path)
  const extension = /\.([a-z0-9]{2,5})$/i.exec(new URL(url, window.location.href).pathname)?.[1]
  if (extension && !/\.[a-z0-9]{2,5}$/i.test(filename)) filename += `.${extension}`
  let missingNativeHandler = false
  const restartMessage = '桌面保存组件尚未加载，请等生成任务结束后退出并重新打开 ShotFilm；原视频仍保留在项目中'
  if (window.shotfilmDesktop?.saveDownload) {
    try {
      const result = await window.shotfilmDesktop.saveDownload({
        url: new URL(url, window.location.href).href, filename, token, apiBase,
      })
      return !result.canceled
    } catch (error) {
      const message = (error as Error).message || '文件保存失败'
      // A page reload can load the new preload before the main process is restarted.
      if (!message.includes("No handler registered for 'files:save-download'")) {
        throw new ApiError(0, message)
      }
      missingNativeHandler = true
    }
  }
  const picker = (window as SavePickerWindow).showSaveFilePicker
  if (missingNativeHandler && !picker) {
    throw new ApiError(0, restartMessage)
  }
  let handle: FileHandle | null = null
  if (picker) {
    try {
      handle = await picker.call(window, {
        suggestedName: filename,
        types: savePickerTypes(filename),
      })
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return false
      throw new ApiError(0, missingNativeHandler ? restartMessage : '无法选择保存位置')
    }
  }

  const headers: Record<string, string> = {}
  if (token && new URL(url, window.location.href).origin === new URL(apiBase, window.location.href).origin) {
    headers.Authorization = `Bearer ${token}`
  }
  let res: Response
  try {
    res = await fetch(resolveFileDownloadUrl(path), { headers, cache: 'no-store' })
  } catch {
    throw new ApiError(0, '无法连接服务器，请确认后端已启动')
  }
  if (res.status === 401) {
    setToken(null)
    onUnauthorized?.()
    throw new ApiError(401, '登录已失效，请重新登录')
  }
  if (!res.ok) {
    throw await errorFromResponse(res, `下载失败（${res.status}）`)
  }

  if (handle && res.body) {
    const writable = await handle.createWritable()
    const reader = res.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) await writable.write(value)
      }
      await writable.close()
    } catch (error) {
      await writable.abort?.()
      throw error
    }
  } else {
    triggerBlobDownload(await res.blob(), filename)
  }
  return true
}

export const get = <T = unknown>(p: string, q?: Record<string, unknown>) =>
  api<T>(p, { query: q })
export const post = <T = unknown>(p: string, b?: unknown) => api<T>(p, { method: 'POST', body: b })
export const put = <T = unknown>(p: string, b?: unknown) => api<T>(p, { method: 'PUT', body: b })
export const patch = <T = unknown>(p: string, b?: unknown) => api<T>(p, { method: 'PATCH', body: b })
export const del = <T = unknown>(p: string, q?: Record<string, unknown>) =>
  api<T>(p, { method: 'DELETE', query: q })

/** 静态资源绝对地址（后端 /static 下的相对路径） */
export function mediaUrl(p: string | null | undefined): string {
  if (!p) return ''
  if (p.startsWith('http') || p.startsWith('data:') || p.startsWith('blob:')) return p
  if (isBundledAsset(p)) return bundledAssetUrl(p)
  const rel = p.startsWith('/') ? p : `/static/${p}`
  return `${serverOrigin()}${rel}`
}

/**
 * 小位置（列表封面、资产宫格、片段首帧…）不要下原图：传 w 走 /thumb/<宽>/<路径>，
 * 后端现算一张小 JPEG。放大看/下载仍然用 mediaUrl(url) 拿原图。
 * 线上实测一张生成图 ~800KB，卡片只有 132px 高 —— 这里是卡顿大头。
 */
export function thumbUrl(p: string | null | undefined, width: number): string {
  if (!p) return ''
  if (p.startsWith('http') || p.startsWith('data:') || p.startsWith('blob:')) return p
  const rel = p.startsWith('/') ? p : `/static/${p}`
  if (!rel.startsWith('/static/')) return mediaUrl(rel)
  return `${serverOrigin()}/thumb/${width}/${rel.slice('/static/'.length)}`
}

/**
 * 视频播放用小码率预览：后端首次按需转 480p，之后直接发缓存文件。
 * 下载 / 导出仍用 mediaUrl(url) 取原片。
 */
export function videoUrl(p: string | null | undefined): string {
  const rel = mediaUrl(p)
  if (!rel.startsWith('/static/')) return rel
  const origin = serverOrigin()
  const relative = origin && rel.startsWith(origin) ? rel.slice(origin.length) : rel
  if (!relative.startsWith('/static/')) return rel
  return `${origin}/preview/video/${relative.slice('/static/'.length)}`
}

/**
 * POST 一个返回**音频流**的接口，转成能给 <audio src> 用的 blob URL。
 * <audio> 发不了 Authorization 头，所以不能直接把接口地址塞进 src。
 * 用完记得 URL.revokeObjectURL，不然试听几次就漏内存。
 */
export async function postForAudioBlob(path: string, body: unknown): Promise<string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = `Bearer ${token}`
  let res: Response
  try {
    res = await fetch(buildUrl(path), { method: 'POST', headers, body: JSON.stringify(body) })
  } catch {
    throw new ApiError(0, '无法连接服务器，请确认后端已启动')
  }
  if (res.status === 401) {
    setToken(null)
    onUnauthorized?.()
    throw new ApiError(401, '登录已失效，请重新登录')
  }
  if (!res.ok) {
    let msg = `试听失败（${res.status}）`
    try {
      const j = (await res.json()) as { detail?: unknown }
      if (j?.detail) msg = normalizeDetail(j.detail, msg)
    } catch {
      /* 非 JSON 就算了 */
    }
    throw new ApiError(res.status, msg)
  }
  return URL.createObjectURL(await res.blob())
}
