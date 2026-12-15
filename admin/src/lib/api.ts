const BASE = (import.meta.env.VITE_API_BASE as string | undefined) || '/api/v1'
const TOKEN_KEY = 'sf_admin_token'

let token: string = localStorage.getItem(TOKEN_KEY) || ''
let onUnauthorized: (() => void) | null = null

export function getToken() {
  return token
}

export function setToken(next: string | null) {
  token = next || ''
  if (token) localStorage.setItem(TOKEN_KEY, token)
  else localStorage.removeItem(TOKEN_KEY)
}

export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorized = fn
}

export class ApiError extends Error {
  status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

type Options = { method?: string; body?: unknown; query?: Record<string, unknown> }

function buildUrl(path: string, query?: Record<string, unknown>) {
  const url = path.startsWith('http') ? path : BASE + path
  if (!query) return url
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    qs.append(k, String(v))
  }
  const s = qs.toString()
  return s ? `${url}${url.includes('?') ? '&' : '?'}${s}` : url
}

const hasChinese = (s: string) => /[\u4e00-\u9fa5]/.test(s)

/** 后端没给中文原因（英文、HTML 错误页、空）时，按状态码给一句人话 */
export function statusFallback(status: number): string {
  if (status === 400) return '提交的内容有问题，检查一下再试'
  if (status === 403) return '没有管理员权限'
  if (status === 404) return '要找的内容不存在（可能已被删除）'
  if (status === 409) return '和当前状态冲突了，刷新一下再试'
  if (status === 413) return '内容太大，传不上去'
  if (status === 422) return '提交的内容格式不对'
  if (status === 429) return '操作太频繁了，稍等一下再试'
  if (status === 502 || status === 503 || status === 504) return `后端暂时连不上（${status}），稍后再试`
  if (status >= 500) return `后端出错了（${status}），可以看一下后端日志`
  return `请求没成功（${status}）`
}

function normalizeDetail(detail: unknown, fallback: string): string {
  if (!detail) return fallback
  if (typeof detail === 'string') {
    // 中文原因原样给；英文短句（Not Found）/ HTML 错误页 / 代理报错一律换成状态码兜底
    return hasChinese(detail) && !detail.trimStart().startsWith('<') ? detail : fallback
  }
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
    if (parts.length) return `填写的内容不符合要求：${parts.join('；')}`
  }
  if (typeof detail === 'object') {
    const o = detail as Record<string, unknown>
    if (typeof o.msg === 'string') return o.msg
    if (typeof o.message === 'string') return o.message
    return JSON.stringify(detail)
  }
  return fallback
}

export async function api<T = unknown>(path: string, opts: Options = {}): Promise<T> {
  const { method = 'GET', body, query } = opts
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  let payload: BodyInit | undefined
  if (body instanceof FormData) payload = body
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }

  let res: Response
  try {
    res = await fetch(buildUrl(path, query), { method, headers, body: payload })
  } catch {
    throw new ApiError(0, '连不上后端：确认后端在运行（没开就双击项目文件夹里的 _check_and_run.cmd），再刷新页面')
  }

  // 登录 / 演示登录接口自己返回 401 = 账号或密码不对，不是「登录失效」；
  // 以前一律清登录态并提示「登录已失效」，密码输错时让人摸不着头脑
  const isAuthCall = path.startsWith('/auth/login') || path.startsWith('/auth/demo')
  if (res.status === 401 && !isAuthCall) {
    setToken(null)
    onUnauthorized?.()
    throw new ApiError(401, '登录已失效，请重新登录')
  }

  const text = await res.text()
  let data: unknown = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  if (!res.ok) {
    const detail =
      data && typeof data === 'object' && 'detail' in (data as object)
        ? (data as { detail: unknown }).detail
        : data
    // 403 也读后端原因：「账号已停用」比笼统的「没有管理员权限」更准
    throw new ApiError(res.status, normalizeDetail(detail, statusFallback(res.status)))
  }
  return data as T
}

export const get = <T = unknown>(p: string, q?: Record<string, unknown>) => api<T>(p, { query: q })
export const post = <T = unknown>(p: string, b?: unknown) => api<T>(p, { method: 'POST', body: b })
export const patch = <T = unknown>(p: string, b?: unknown) => api<T>(p, { method: 'PATCH', body: b })
export const put = <T = unknown>(p: string, b?: unknown) => api<T>(p, { method: 'PUT', body: b })
export const del = <T = unknown>(p: string, q?: Record<string, unknown>) =>
  api<T>(p, { method: 'DELETE', query: q })

export function mediaUrl(p: string | null | undefined): string {
  if (!p) return ''
  if (p.startsWith('http') || p.startsWith('data:')) return p
  return p.startsWith('/') ? p : `/static/${p}`
}
