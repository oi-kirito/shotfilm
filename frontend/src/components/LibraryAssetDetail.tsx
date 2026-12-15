import { useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { get, mediaUrl, patch, thumbUrl, videoUrl } from '../lib/api'
import { assetSourceTag, assetTitle } from '../lib/assetDisplay'
import { useToast } from '../lib/store'
import { friendlyError } from '../lib/friendlyError'
import type { Asset, Task } from '../lib/types'
import { formatBytes, formatSec, parseServerDate } from '../lib/format'
import { projectViewPath } from '../lib/projectView'
import { copyText, isTypingTarget } from '../lib/clipboard'
import Modal from './Modal'
import Lightbox from './Lightbox'
import { IconCheck, IconCopy, IconDownload, IconEdit, IconExpand, IconStar, IconTrash } from './Icons'

export type LibraryProject = {
  id: string
  title: string
  type?: string
  deleted?: boolean
  count?: number
}

const TYPE_TEXT: Record<string, string> = { image: '图片', video: '视频', audio: '音频' }

function fullTime(iso?: string | null) {
  const d = parseServerDate(iso)
  if (!d) return '—'
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 素材来自哪个任务就尽量定位到那一集 / 那一镜，拿不到就打开项目本身 */
const taskCache = new Map<string, Task | null>()
async function sourcePath(asset: Asset): Promise<string> {
  const pid = asset.project_id
  if (!pid) return ''
  let task: Task | null = null
  if (asset.task_id) {
    if (taskCache.has(asset.task_id)) task = taskCache.get(asset.task_id) ?? null
    else {
      try {
        task = (await get<{ task: Task }>(`/tasks/${asset.task_id}`)).task
      } catch {
        task = null
      }
      taskCache.set(asset.task_id, task)
    }
  }
  const p = (task?.payload || {}) as Record<string, unknown>
  const r = (task?.result || {}) as Record<string, unknown>
  const episode = typeof p.episode_id === 'string' ? p.episode_id : ''
  if (task?.domain === 'comic' && episode) {
    const q = new URLSearchParams({ episode })
    const clip =
      (typeof r.clip_id === 'string' && r.clip_id) ||
      (Array.isArray(p.clip_ids) && p.clip_ids.length === 1 ? String(p.clip_ids[0]) : '')
    const fragment =
      (typeof p.fragment_id === 'string' && p.fragment_id) ||
      (Array.isArray(p.fragment_ids) && p.fragment_ids.length === 1 ? String(p.fragment_ids[0]) : '')
    if (clip) q.set('clip', clip)
    else if (fragment) q.set('fragment', fragment)
    return `/comic/${pid}?${q}`
  }
  return projectViewPath(pid)
}

export default function LibraryAssetDetail({
  asset,
  index,
  count,
  project,
  trashed,
  onClose,
  onPrev,
  onNext,
  onPatched,
  onDownload,
  onTrash,
  onRestore,
  onPurge,
  onFilterProject,
}: {
  asset: Asset | null
  index: number
  count: number
  project: LibraryProject | null
  trashed: boolean
  onClose: () => void
  onPrev?: () => void
  onNext?: () => void
  onPatched: (asset: Asset) => void
  onDownload: (asset: Asset) => Promise<void>
  onTrash: (asset: Asset) => Promise<void>
  onRestore: (asset: Asset) => Promise<void>
  onPurge: (asset: Asset) => Promise<void>
  onFilterProject?: (projectId: string) => void
}) {
  const toast = useToast()
  const nav = useNavigate()
  const [zoom, setZoom] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [copied, setCopied] = useState(false)
  const [locating, setLocating] = useState(false)
  const [busy, setBusy] = useState<'' | 'download' | 'trash' | 'restore' | 'purge' | 'fav'>('')
  const composing = useRef(false)
  const savingRef = useRef(false)
  const copiedTimer = useRef<number | null>(null)

  useEffect(() => {
    setEditing(false)
    setDraft(asset?.title || '')
    setCopied(false)
    setZoom(false)
  }, [asset?.id])

  useEffect(() => () => {
    if (copiedTimer.current) window.clearTimeout(copiedTimer.current)
  }, [])

  /* ← / → 切换上一个、下一个；焦点在输入框或视频控件上时不抢按键 */
  useEffect(() => {
    if (!asset || zoom) return
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || editing || isTypingTarget(e.target)) return
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'VIDEO' || tag === 'AUDIO') return
      if (e.key === 'ArrowLeft' && onPrev) {
        e.preventDefault()
        onPrev()
      } else if (e.key === 'ArrowRight' && onNext) {
        e.preventDefault()
        onNext()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [asset, zoom, editing, onPrev, onNext])

  if (!asset) return null
  const a = asset
  const src = a.cdn_url || a.url
  const isVideo = a.type === 'video'
  const isAudio = a.type === 'audio'
  const title = assetTitle(a)
  const sourceTag = assetSourceTag(a)

  async function saveTitle() {
    if (savingRef.current) return
    const next = draft.trim()
    if (!next || next === (a.title || '')) {
      /* q1126u：名字清空后原来悄悄改回原名，看着像保存成功了 */
      if (!next && a.title) toast.warn('素材名称不能为空，已改回原来的名字')
      setEditing(false)
      setDraft(a.title || '')
      return
    }
    savingRef.current = true
    setSaving(true)
    try {
      const out = await patch<{ asset: Asset }>(`/assets/${a.id}`, { title: next })
      /* 改过名就不再用旧的展示标题（老后端返回里没有 display_title） */
      onPatched({ ...out.asset, display_title: out.asset.display_title ?? null })
      setEditing(false)
      toast.ok('已重命名')
    } catch (e) {
      toast.err(`重命名失败：${friendlyError(e).text}`)
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  async function copyPrompt() {
    if (!a.source_prompt) return
    if (await copyText(a.source_prompt)) {
      setCopied(true)
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1600)
      toast.ok('提示词已复制')
    } else {
      toast.err('复制失败：浏览器不允许访问剪贴板，请手动选中文字复制')
    }
  }

  async function locate() {
    if (!a.project_id || locating) return
    setLocating(true)
    try {
      const path = await sourcePath(a)
      if (path) nav(path)
    } finally {
      setLocating(false)
    }
  }

  async function run(kind: typeof busy, fn: () => Promise<void>) {
    if (busy) return
    setBusy(kind)
    try {
      await fn()
    } finally {
      setBusy('')
    }
  }

  async function toggleFav() {
    await run('fav', async () => {
      try {
        const out = await patch<{ asset: Asset }>(`/assets/${a.id}`, { is_favorited: !a.is_favorited })
        onPatched(out.asset)
        toast.ok(out.asset.is_favorited ? '已收藏' : '已取消收藏')
      } catch (e) {
        toast.err(`${a.is_favorited ? '取消收藏' : '收藏'}没成功：${friendlyError(e).text}`)
      }
    })
  }

  const size = a.width && a.height ? `${a.width} × ${a.height}` : ''
  const projectDeleted = !!project?.deleted

  return (
    <>
      <Modal
        open
        title="素材详情"
        sub={count > 1 ? `第 ${index + 1} / ${count} 个 · ← → 切换` : undefined}
        width={1080}
        onClose={() => {
          /* 正在改名时 Esc / 点外面先退出改名，别把整个弹窗关掉、丢了输入 */
          if (editing) {
            setEditing(false)
            setDraft(a.title || '')
            return
          }
          onClose()
        }}
        footer={
          <>
            {trashed ? (
              <>
                <button className="sf-btn" disabled={!!busy} onClick={() => void run('restore', () => onRestore(a))}>
                  {busy === 'restore' && <span className="sf-spin" />}恢复
                </button>
                <button className="sf-btn danger" disabled={!!busy} onClick={() => void run('purge', () => onPurge(a))}>
                  {busy === 'purge' && <span className="sf-spin" />}彻底删除
                </button>
              </>
            ) : (
              <>
                <button
                  className={`sf-btn${a.is_favorited ? ' al-fav-on' : ''}`}
                  disabled={!!busy}
                  onClick={() => void toggleFav()}
                  title={a.is_favorited ? '取消收藏' : '收藏'}
                >
                  <IconStar size={14} />
                  {a.is_favorited ? '已收藏' : '收藏'}
                </button>
                <button className="sf-btn" disabled={!!busy} onClick={() => void run('trash', () => onTrash(a))} title="移入回收站，可随时恢复">
                  {busy === 'trash' ? <span className="sf-spin" /> : <IconTrash size={14} />}
                  删除
                </button>
              </>
            )}
            <span className="sf-grow" />
            {a.project_id && !trashed && (
              <button
                className="sf-btn"
                disabled={locating || projectDeleted}
                title={projectDeleted ? '来源项目已被删除' : '打开来源项目，能定位到镜头时直接跳到镜头'}
                onClick={() => void locate()}
              >
                {locating && <span className="sf-spin" />}定位到项目
              </button>
            )}
            {!src ? <span className="al-detail-nofile-note">没有文件，不能下载</span> : null}
            <button className="sf-btn primary" disabled={!src || !!busy} title={!src ? '这个素材没有文件，不能下载' : undefined} onClick={() => void run('download', () => onDownload(a))}>
              {busy === 'download' ? <span className="sf-spin" /> : <IconDownload size={14} />}
              下载
            </button>
          </>
        }
      >
        <div className="al-detail">
          <div className={`al-detail-stage${isAudio ? ' audio' : ''}`}>
            {!src ? (
              /* 打磨17（q1126z）：没有文件时原来会露出浏览器的裂图 / 黑色空播放器 */
              <div className="al-detail-nofile" role="img" aria-label="没有文件">
                这个素材没有文件（可能已被删除，或还没生成好），不能预览，也不能下载。
              </div>
            ) : isVideo ? (
              <video key={a.id} src={videoUrl(src)} controls autoPlay muted playsInline className="al-detail-media" />
            ) : isAudio ? (
              <div className="al-detail-audio">
                <div className="al-wave lg" aria-hidden />
                <audio key={a.id} src={mediaUrl(src)} controls preload="metadata" />
              </div>
            ) : (
              <img
                key={a.id}
                className="al-detail-media sf-zoomable"
                src={thumbUrl(src, 1280)}
                alt={title}
                decoding="async"
                title="点击查看原图"
                onClick={() => setZoom(true)}
                onError={(e) => {
                  /* 打磨17（q1126z）：缩略图读不出来先换原图，再读不出来就藏起来，不露裂图 */
                  const el = e.currentTarget
                  if (!el.dataset.fallback) {
                    el.dataset.fallback = '1'
                    el.src = mediaUrl(src)
                  } else el.style.visibility = 'hidden'
                }}
              />
            )}
            {!isAudio && src && (
              <button className="sf-iconbtn al-detail-zoom" title={isVideo ? '全屏播放' : '查看原图'} aria-label="放大" onClick={() => setZoom(true)}>
                <IconExpand size={13} />
              </button>
            )}
            {onPrev && (
              <button className="al-detail-nav prev" title="上一个（←）" aria-label="上一个" onClick={onPrev}>
                ‹
              </button>
            )}
            {onNext && (
              <button className="al-detail-nav next" title="下一个（→）" aria-label="下一个" onClick={onNext}>
                ›
              </button>
            )}
          </div>

          <div className="al-detail-info">
            <div className="al-detail-title-row">
              {editing ? (
                <input
                  className="sf-input"
                  autoFocus
                  onFocus={(e) => e.currentTarget.select()}
                  value={draft}
                  maxLength={255}
                  disabled={saving}
                  onChange={(e) => setDraft(e.target.value)}
                  onCompositionStart={() => (composing.current = true)}
                  onCompositionEnd={() => (composing.current = false)}
                  onBlur={() => void saveTitle()}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || composing.current) return
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      void saveTitle()
                    }
                  }}
                />
              ) : (
                <>
                  <h4 className="al-detail-title" title={title}>{title}</h4>
                  {sourceTag && <span className="sf-tag al-src-tag">{sourceTag}</span>}
                  {!trashed && (
                    <button className="sf-iconbtn" title="重命名" aria-label="重命名" onClick={() => setEditing(true)}>
                      <IconEdit size={13} />
                    </button>
                  )}
                </>
              )}
            </div>

            <dl className="al-detail-meta">
              <dt>来源项目</dt>
              <dd>
                {a.project_id ? (
                  project ? (
                    <span className="al-detail-project">
                      <span className="al-ellipsis" title={project.title}>{project.title}</span>
                      {projectDeleted ? (
                        <span className="sf-tag">已删除</span>
                      ) : onFilterProject ? (
                        <button className="al-link" onClick={() => onFilterProject(a.project_id as string)} title="只看这个项目的素材">
                          只看此项目
                        </button>
                      ) : null}
                    </span>
                  ) : (
                    '项目名还没读到（还在读取，或项目已被删除）'
                  )
                ) : a.conversation_id ? (
                  '对话生成'
                ) : (
                  '手动上传（未归属项目）'
                )}
              </dd>
              <dt>类型</dt>
              <dd>{TYPE_TEXT[a.type] || a.type}</dd>
              {size && (
                <>
                  <dt>尺寸</dt>
                  <dd>{size}</dd>
                </>
              )}
              {a.duration_sec ? (
                <>
                  <dt>时长</dt>
                  <dd>{formatSec(a.duration_sec)}</dd>
                </>
              ) : null}
              <dt>大小</dt>
              <dd>{formatBytes(a.file_size_bytes)}</dd>
              <dt>模型</dt>
              <dd className="al-ellipsis" title={a.source_model || ''}>{a.source_model_label || a.source_model || '—'}</dd>
              <dt>创建时间</dt>
              <dd>{fullTime(a.created_at)}</dd>
            </dl>

            <div className="al-detail-prompt-head">
              <span>提示词</span>
              {a.source_prompt ? (
                <button className={`sf-btn sm${copied ? ' al-copied' : ''}`} onClick={() => void copyPrompt()}>
                  {copied ? <IconCheck size={12} /> : <IconCopy size={12} />}
                  {copied ? '已复制' : '复制'}
                </button>
              ) : null}
            </div>
            <div className={`al-detail-prompt${a.source_prompt ? '' : ' empty'}`}>
              {a.source_prompt || '这个素材没有记录提示词（上传或外部导入的素材不带提示词）。'}
            </div>
          </div>
        </div>
      </Modal>
      <Lightbox
        open={zoom}
        src={isVideo ? videoUrl(src) : mediaUrl(src)}
        previewSrc={isVideo ? undefined : thumbUrl(src, 1280)}
        kind={isVideo ? 'video' : 'image'}
        title={title}
        onClose={() => setZoom(false)}
      />
    </>
  )
}
