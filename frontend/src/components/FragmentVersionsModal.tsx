import { useEffect, useRef, useState } from 'react'
import { get, mediaUrl, post, thumbUrl, videoUrl } from '../lib/api'
import { parseServerDate } from '../lib/format'
import { useToast } from '../lib/store'
import type { Clip, ClipRenderVersion, Fragment, FragmentVersion } from '../lib/types'
import Modal from './Modal'

/* 11-26 打磨16：后端回英文（Failed to fetch 等）时换成一句人话 */
function humanMsg(e: unknown, fallback: string) {
  const msg = (e as Error)?.message || ''
  return /[\u4e00-\u9fff]/.test(msg) ? msg : fallback
}

type SubmittedPrompt = { id: string; created_at: string | null; prompt: string }

function fmtTime(s: string | null): string {
  const d = parseServerDate(s)
  return d ? d.toLocaleString('zh-CN', { hour12: false }) : ''
}

/**
 * 片段的历史成片版本。
 *
 * 重出是**就地覆盖** `video_url`，覆盖前旧的那一份存成历史；这里把它们列出来，
 * 可以预览、也可以「设为当前」换回去。单镜走 fragment 历史，片段级成片走 clip 历史。
 * 有当前版本时排在第 1 条（id 为 null），编号「越老越小」。
 */
export default function FragmentVersionsModal({
  open,
  projectId,
  episodeId,
  fragment,
  clip,
  onClose,
  onRestored,
  onClipRestored,
}: {
  open: boolean
  projectId: string
  episodeId: string
  fragment: Fragment | null
  /** 有片段级成片时优先展示片段历史；否则继续展示单镜成片历史 */
  clip?: Clip | null
  onClose: () => void
  /** 换回旧版本后回传最新片段，父级拿它刷新预览和状态徽标 */
  onRestored?: (f: Fragment) => void
  onClipRestored?: (c: Clip) => void
}) {
  const toast = useToast()
  const [items, setItems] = useState<Array<FragmentVersion | ClipRenderVersion>>([])
  const [submittedPrompts, setSubmittedPrompts] = useState<SubmittedPrompt[]>([])
  const [loading, setLoading] = useState(false)
  const [restoring, setRestoring] = useState<string[]>([])
  /* 打磨17：列表还空着时读取失败，把原因写在列表位置（原来只弹一下提示，列表写「还没有历史版本」会误导） */
  const [loadErr, setLoadErr] = useState('')
  /* 正在原位播放的那一版（版本 id，当前版是 'current'）。缩略图尺寸下
     <video controls> 只会缩成一颗「⋮」，用户以为得先点三个点才能播 —— 所以
     缩略图不放控件，点一下才在原位展开成播放器。 */
  const [playId, setPlayId] = useState<string | null>(null)

  const fragId = fragment?.id || ''
  const clipId = clip?.id || ''
  const useClipHistory = !!clipId && (!!clip?.video_url || (clip?.render_version_count ?? 0) > 0)
  const base = useClipHistory
    ? `/projects/${projectId}/clips/${clipId}/render-versions`
    : fragId ? `/projects/${projectId}/episodes/${episodeId}/fragments/${fragId}/versions` : ''
  const busy = restoring.includes(base)
  const activePath = useRef('')

  /* 只刷新正在看的历史。恢复途中重新打开同一片段时，等交换完成再读。 */
  useEffect(() => {
    activePath.current = open ? base : ''
    setItems([])
    setSubmittedPrompts([])
    setPlayId(null)
    setLoadErr('')
    setLoading(open && !!base && !busy)
    if (!open || !base || busy) return
    let current = true
    get<{ items: Array<FragmentVersion | ClipRenderVersion>; submitted_prompts?: SubmittedPrompt[] }>(base)
      .then((out) => {
        if (!current) return
        /* 整段接口会补一个空的当前版；单镜的仅首帧版本则需要保留。 */
        const versions = out.items || []
        setItems(useClipHistory ? versions.filter((v) => v.video_url) : versions)
        setSubmittedPrompts(out.submitted_prompts || [])
      })
      .catch((e) => {
        if (current) setLoadErr(humanMsg(e, '历史版本没读到：确认后端在运行后，关掉弹窗再打开'))
      })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [open, base, useClipHistory, busy])

  async function restore(v: FragmentVersion | ClipRenderVersion) {
    if (!v.id || !base || busy) return
    setRestoring((prev) => [...prev, base])
    try {
      if (useClipHistory) {
        const out = await post<{ clip: Clip }>(`${base}/${v.id}/restore`)
        onClipRestored?.(out.clip)
      } else {
        const out = await post<{ fragment: Fragment }>(`${base}/${v.id}/restore`)
        onRestored?.(out.fragment)
      }
      if (activePath.current === base) toast.ok(useClipHistory ? '已换回这一版成片' : '已换回这一版')
    } catch (e) {
      toast.err(activePath.current === base ? humanMsg(e, '没换成：连不上后端，请稍后重试') : '之前的片段未能换回历史版本，请重新打开该片段重试')
    } finally {
      setRestoring((prev) => prev.filter((path) => path !== base))
    }
  }

  const total = items.length
  const count = total ? ` · 共 ${total} 版${items[0].is_current ? '（当前在最上面）' : ''}` : loading ? ' · 读取中…' : ''
  return (
    <Modal
      open={open}
      title="历史版本"
      sub={
        useClipHistory && clip
          ? `分镜 ${clip.index}${clip.title ? `：${clip.title}` : ''}${count}`
          : fragment
            ? `${fragment.shot_no || `镜头 ${fragment.index}`}${count}`
          : undefined
      }
      onClose={onClose}
      width={560}
    >
      {submittedPrompts.map((item, index) => (
        <details key={item.id}>
          <summary>{index === 0 ? '最近一次提交的提示词' : '之前提交的提示词'} · {fmtTime(item.created_at)}</summary>
          <textarea className="sf-input" style={{ width: '100%' }} rows={9} readOnly value={item.prompt} aria-label="提交给视频任务的提示词" />
        </details>
      ))}
      {busy ? (
        <div className="sf-small sf-muted" role="status">正在换回历史版本…</div>
      ) : loading ? (
        <div className="sf-small sf-muted">读取中…</div>
      ) : (
        <div className="sf-pick-list">
          {items.map((v, i) => {
            const key = v.id || 'current'
            const isVideo = !!v.video_url
            const firstFrame = v.first_frame_url || null
            const isStill = !isVideo && !!firstFrame
            const shown = playId === key
            return (
              <div className="sf-pick-row" key={key}>
                {isVideo && shown ? (
                  <video
                    className="sf-ver-thumb playing"
                    src={videoUrl(v.video_url)}
                    controls
                    autoPlay
                    playsInline
                  />
                ) : isStill && shown ? (
                  /* 只有首帧的版本没有成片可播。以前这条路径的按钮是 disabled（点了没
                     反应），用户以为坏了 —— 改成点一下展开看大图，至少能看清是哪一版。 */
                  <img
                    className="sf-ver-thumb playing"
                    src={mediaUrl(v.first_frame_url || '')}
                    alt=""
                  />
                ) : (
                  <button
                    type="button"
                    className="sf-ver-thumb-btn"
                    disabled={!isVideo && !isStill}
                    onClick={() => setPlayId(shown ? null : key)}
                    title={
                      isVideo
                        ? '点一下直接播放'
                        : isStill
                          ? '这一版只有首帧，点一下看大图'
                          : '这一版没有画面'
                    }
                  >
                    {firstFrame ? (
                      <img
                        className="sf-ver-thumb"
                        src={thumbUrl(firstFrame, 160)}
                        alt=""
                        loading="lazy"
                        decoding="async"
                      />
                    ) : v.video_url ? (
                      /* 没有首帧图就拿视频自己抽第一帧当封面：不带 controls 才不会
                         缩成「⋮」，也不出声 */
                      <video
                        className="sf-ver-thumb"
                        src={videoUrl(v.video_url)}
                        preload="metadata"
                        muted
                        playsInline
                      />
                    ) : (
                      <div className="sf-ver-thumb sf-ver-empty">无画面</div>
                    )}
                    {isVideo ? (
                      <span className="sf-ver-play">▶</span>
                    ) : isStill ? (
                      <span className="sf-ver-play">⤢</span>
                    ) : null}
                  </button>
                )}
                <div className="sf-grow">
                  <div className="sf-strong">V{String(total - i).padStart(2, '0')}</div>
                  <div className="sf-small sf-muted">
                    {v.video_url ? '成片' : firstFrame ? '仅首帧' : '无成片'}
                    {fmtTime(v.created_at) ? ` · ${fmtTime(v.created_at)}` : ''}
                  </div>
                </div>
                {v.is_current ? (
                  <span className="sf-tag accent">当前</span>
                ) : (
                  <button
                    className="sf-btn"
                    onClick={() => void restore(v)}
                    title="把这一版换回当前；现在的这一版会存成历史，不会丢"
                  >
                    设为当前
                  </button>
                )}
              </div>
            )
          })}
          {!total ? <div className={loadErr ? 'sf-hint sf-err' : 'sf-small sf-muted'}>{loadErr || '还没有历史版本'}</div> : null}
        </div>
      )}
    </Modal>
  )
}
