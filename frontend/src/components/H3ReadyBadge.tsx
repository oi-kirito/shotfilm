import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'

/* U24 英文稿状态：已就绪 / 准备中 / 未就绪（出片时会先编译）。
   - 没有就绪时请求后台预编译（后端防抖 6 秒，连续改稿只编译一次）；
   - 准备中每 4 秒查一次；失败显示中文原因，可点「重试」。
   - 目标视频不是 U24 文本编译工作流时什么都不显示。 */

type H3State = 'ready' | 'queued' | 'compiling' | 'failed' | 'missing' | 'n/a'
/* 前端自己的状态：h3-status 接口本身没调通（不是编译失败），要明说，不能静默不显示 */
type BadgeState = H3State | 'fetch_failed'

interface StatusOut {
  needed: boolean
  items: Record<string, { state: H3State; error?: string; reason?: string }>
}

export default function H3ReadyBadge({
  projectId,
  episodeId,
  clipId,
  version,
}: {
  projectId: string
  episodeId: string
  clipId: string
  /* 片段版本或提示词指纹：变了就重新查状态 */
  version: string | number
}) {
  const [state, setState] = useState<BadgeState | null>(null)
  const [error, setError] = useState('')
  const [nonce, setNonce] = useState(0)
  const [pending, setPending] = useState(false)
  const requested = useRef('')
  const base = `/projects/${projectId}/episodes/${episodeId}/clips`

  const request = useCallback(async (delay: number) => {
    try {
      await post(`${base}/h3-precompile`, { clip_ids: [clipId], delay_sec: delay })
      setState('queued')
      setError('')
    } catch (exc) {
      setError((exc as Error).message || '排队失败')
    }
  }, [base, clipId])

  const check = useCallback(async () => {
    try {
      const out = await get<StatusOut>(`${base}/h3-status`, { clip_ids: clipId })
      if (!out.needed) {
        setState('n/a')
        return 'n/a' as H3State
      }
      const item = out.items[clipId]
      const next = item?.state ?? 'missing'
      setState(next)
      setError(item?.error || '')
      return next
    } catch (exc) {
      setState('fetch_failed')
      setError((exc as Error)?.message || '')
      return null
    }
  }, [base, clipId])

  useEffect(() => {
    let canceled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    async function loop() {
      const next = await check()
      if (canceled) return
      const marker = `${clipId}:${version}`
      if (next === 'missing' && requested.current !== marker) {
        requested.current = marker
        await request(6)
      }
      if (canceled) return
      if (next === 'missing' || next === 'queued' || next === 'compiling') {
        timer = setTimeout(() => void loop(), 4000)
      }
    }
    /* 11-26：切片段时不再先清空成 null —— 清空会让徽标先消失再出现，旁边「分镜描述 / 完整提示词」和「⋯」跟着左右跳
       （用户：切换片段时上面会闪一下）。新片段查到之前先留着上一个的样子、调暗，查到就换。 */
    setPending(true)
    void loop().finally(() => { if (!canceled) setPending(false) })
    return () => {
      canceled = true
      if (timer) clearTimeout(timer)
    }
  }, [check, request, clipId, version, nonce])

  if (!state || state === 'n/a') return null
  /* 打磨17：后端原话是英文（Not Found / Failed to fetch 等）时不往悬停提示里塞，换成人话 */
  const errorCjk = /[\u4e00-\u9fff]/.test(error)
  const label = state === 'ready'
    ? '英文稿已就绪'
    : state === 'fetch_failed'
      ? '英文稿状态获取失败'
      : state === 'queued' || state === 'compiling'
        ? '英文稿准备中…'
        : '英文稿未就绪'
  const title = state === 'ready'
    ? '出片时直接使用已编译的英文稿，不再等待文本模型'
    : state === 'fetch_failed'
      ? `没查到英文稿状态${errorCjk ? `（${error}）` : '（后端没连上，或者后端还是旧版本）'}。不影响出片，出片时会按需编译；可以点「重试」再查一次。`
      : state === 'failed'
      ? `后台编译没通过：${errorCjk ? error : '文本模型这次没写成'}。出片时会重新编译；也可以点「重试」。`
      : state === 'missing'
        ? '出片时会先编译英文稿（约 10～30 秒）；停止编辑几秒后会在后台自动准备'
        : '正在后台编译英文稿，完成后出片不用再等'
  return (
    <span className={`sf-h3-ready is-${state === 'fetch_failed' ? 'failed' : state}`} title={pending ? '正在查这一段的英文稿状态…' : `${label}：${title}`}
      style={pending ? { opacity: 0.45 } : undefined} aria-label={label} aria-live="polite">
      <i aria-hidden="true" />
      {/* 窄宽度下只留小圆点（文字收起，悬停看说明），见 comic-workspace-dark.css 末尾 */}
      <span className="sf-h3-ready-text">{label}</span>
      {state === 'failed' ? (
        <button type="button" className="sf-h3-ready-retry" title="重新在后台编译英文稿（会调用一次文本模型）" onClick={() => void request(0).then(() => setNonce((n) => n + 1))}>重试</button>
      ) : state === 'fetch_failed' ? (
        <button type="button" className="sf-h3-ready-retry" title="再查一次状态（不花钱）" onClick={() => setNonce((n) => n + 1)}>重试</button>
      ) : null}
    </span>
  )
}
