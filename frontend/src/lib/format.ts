export function formatBytes(n?: number | null): string {
  if (!n || n <= 0) return '—'
  const u = ['B', 'KB', 'MB', 'GB']
  let i = 0
  let v = n
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${u[i]}`
}

export function formatDuration(ms?: number | null): string {
  if (!ms || ms <= 0) return '—'
  return formatSec(ms / 1000)
}

export function formatSec(sec?: number | null): string {
  if (!sec || sec <= 0) return '—'
  const s = Math.round(sec)
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const r = s % 60
  return `${m}:${String(r).padStart(2, '0')}`
}

export function formatElapsedSeconds(sec: number): string {
  const total = Math.max(0, Math.floor(sec))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return `${h}小时${String(m).padStart(2, '0')}分${String(s).padStart(2, '0')}秒`
  if (m > 0) return `${m}分${String(s).padStart(2, '0')}秒`
  return `${s}秒`
}

export function parseServerDate(iso?: string | null): Date | null {
  if (!iso) return null
  const hasTimezone = /(?:z|[+-]\d{2}:?\d{2})$/i.test(iso)
  const date = new Date(hasTimezone ? iso : `${iso}Z`)
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatTime(iso?: string | null): string {
  const d = parseServerDate(iso)
  if (!d) return ''
  const now = new Date()
  const sameDay = d.toDateString() === now.toDateString()
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  if (sameDay) return `${hh}:${mm}`
  const md = `${d.getMonth() + 1}/${d.getDate()}`
  return d.getFullYear() === now.getFullYear() ? `${md} ${hh}:${mm}` : `${d.getFullYear()}/${md}`
}

export function relativeTime(iso?: string | null): string {
  const d = parseServerDate(iso)
  if (!d) return ''
  const t = d.getTime()
  const diff = Date.now() - t
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return '刚刚'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr} 小时前`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day} 天前`
  return formatTime(iso)
}

export const STATUS_TEXT: Record<string, string> = {
  pending: '排队中',
  leased: '已领取',
  running: '生成中',
  awaiting_poll: '上游处理中',
  requeued: '续跑中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
}

export function statusText(s?: string | null): string {
  if (!s) return '—'
  return STATUS_TEXT[s] || s
}

export function statusTone(s?: string | null): 'ok' | 'warn' | 'err' | 'accent' | '' {
  switch (s) {
    case 'succeeded':
      return 'ok'
    case 'failed':
      return 'err'
    case 'canceled':
      return ''
    case 'pending':
    case 'requeued':
      return 'warn'
    case 'running':
    case 'leased':
    case 'awaiting_poll':
      return 'accent'
    default:
      return ''
  }
}

export function dotTone(s?: string | null): string {
  switch (s) {
    case 'succeeded':
      return 'ok'
    case 'failed':
      return 'err'
    case 'running':
    case 'leased':
    case 'awaiting_poll':
      return 'run'
    case 'pending':
    case 'requeued':
      return 'warn'
    default:
      return ''
  }
}

export function isTerminal(s?: string | null): boolean {
  return s === 'succeeded' || s === 'failed' || s === 'canceled'
}

export function initials(name?: string | null, email?: string | null): string {
  const src = (name || email || '?').trim()
  return src.slice(0, 1).toUpperCase()
}

export function planLabel(user: { plan_label?: string; plan?: string } | null): string {
  if (!user) return ''
  return user.plan_label || (user.plan || '').toUpperCase() || '免费'
}

export function shortId(id?: string | null, n = 8): string {
  if (!id) return '—'
  return id.length > n ? id.slice(0, n) : id
}
