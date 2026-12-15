import { useEffect, useMemo, useState } from 'react'
import { get, mediaUrl, post, thumbUrl, videoUrl } from '../lib/api'
import { formatBytes, formatSec } from '../lib/format'
import { useToast } from '../lib/store'
import { friendlyError } from '../lib/friendlyError'
import type {
  ListOut,
  Project,
  ProjectCaseMedia,
  ProjectCaseSummary,
} from '../lib/types'
import Modal from './Modal'
import { IconCopy, IconFilm, IconRefresh } from './Icons'

type CaseCopyProgress = {
  stage: 'preparing' | 'downloading' | 'importing' | 'done' | 'error'
  percent: number
  downloaded_bytes: number
  total_bytes: number
  completed_files: number
  total_files: number
  message: string
}

export default function CaseLibraryModal({
  open,
  onClose,
  onCopied,
}: {
  open: boolean
  onClose: () => void
  onCopied: (project: Project) => void
}) {
  const toast = useToast()
  const [items, setItems] = useState<ProjectCaseSummary[]>([])
  const [activeId, setActiveId] = useState('')
  const [activeMediaId, setActiveMediaId] = useState('')
  const [loading, setLoading] = useState(false)
  const [copying, setCopying] = useState(false)
  const [copyProgress, setCopyProgress] = useState<CaseCopyProgress | null>(null)
  const [error, setError] = useState('')

  const active = useMemo(
    () => items.find((item) => item.id === activeId) || items[0] || null,
    [activeId, items],
  )
  const activeMedia = useMemo<ProjectCaseMedia | null>(() => {
    if (!active) return null
    return (
      active.preview_media.find((item) => item.id === activeMediaId) ||
      active.preview_media[0] ||
      (active.preview_url
        ? {
            id: 'preview',
            kind: 'video',
            url: active.preview_url,
            thumbnail_url: active.cover_url,
            title: active.title,
            width: null,
            height: null,
            duration_sec: active.duration_sec,
          }
        : null)
    )
  }, [active, activeMediaId])

  async function load() {
    setLoading(true)
    setError('')
    try {
      const out = await get<ListOut<ProjectCaseSummary>>('/project-cases/library')
      const next = out.items || []
      setItems(next)
      setActiveId((current) =>
        next.some((item) => item.id === current) ? current : next[0]?.id || '',
      )
      setActiveMediaId('')
    } catch (loadError) {
      setError(`案例列表没读出来：${friendlyError(loadError).text}`)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    if (open) void load()
  }, [open])

  async function copyCase() {
    if (!active || copying) return
    const progressId =
      globalThis.crypto?.randomUUID?.() ||
      `case-${Date.now()}-${Math.random().toString(16).slice(2)}`
    let stopped = false
    let polling = false
    setCopying(true)
    setCopyProgress({
      stage: 'preparing',
      percent: 0,
      downloaded_bytes: 0,
      total_bytes: 0,
      completed_files: 0,
      total_files: 0,
      message: '正在准备案例',
    })

    const pollProgress = async () => {
      if (stopped || polling) return
      polling = true
      try {
        const next = await get<CaseCopyProgress>(
          `/project-cases/library/copy-progress/${encodeURIComponent(progressId)}`,
        )
        if (!stopped) setCopyProgress(next)
      } catch {
        /* 首次轮询可能早于请求进入后端，后续轮询会继续 */
      } finally {
        polling = false
      }
    }
    const timer = window.setInterval(() => void pollProgress(), 250)
    void pollProgress()

    try {
      const out = await post<{ project: Project }>(
        `/project-cases/library/${encodeURIComponent(active.id)}/copy?progress_id=${encodeURIComponent(progressId)}`,
      )
      toast.ok('案例已复制，正在打开画布')
      onCopied(out.project)
    } catch (copyError) {
      toast.err(`案例没复制成功：${friendlyError(copyError).text}`)
    } finally {
      stopped = true
      window.clearInterval(timer)
      setCopying(false)
      setCopyProgress(null)
    }
  }

  return (
    <Modal
      open={open}
      title="案例库"
      sub="在线预览完整画布，复制后直接继续编辑"
      onClose={() => {
        /* q1126u：复制进行中按 Esc / 点外面不关，免得以为取消了（其实后台还在复制，复制完会自动打开画布） */
        if (copying) {
          toast.warn('正在复制案例，复制完会自动打开画布，请稍等')
          return
        }
        onClose()
      }}
      width={1080}
      footer={
        <>
          {copying ? (
            <div
              className="sf-case-copy-status"
              role="progressbar"
              aria-label="案例复制进度"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={copyProgress?.percent || 0}
            >
              <div className="sf-case-copy-status-head">
                <span>{copyProgress?.message || '正在准备案例'}</span>
                <b>{copyProgress?.percent || 0}%</b>
              </div>
              <div className="sf-case-copy-bar">
                <i style={{ width: `${copyProgress?.percent || 0}%` }} />
              </div>
              {copyProgress?.total_files ? (
                <small>
                  {copyProgress.completed_files}/{copyProgress.total_files} 个素材
                  <span>
                    {formatBytes(copyProgress.downloaded_bytes)} /{' '}
                    {formatBytes(copyProgress.total_bytes)}
                  </span>
                </small>
              ) : null}
              {/* 打磨17（q1126z）：「关闭」灰掉的原因原来只在悬停提示里 */}
              <span className="sf-case-copy-lock">复制完成前不能关闭这个窗口，完成后会自动打开画布</span>
            </div>
          ) : null}
          <button className="sf-btn" onClick={onClose} disabled={copying} title={copying ? '复制完成前不能关闭，复制完会自动打开画布' : undefined}>
            关闭
          </button>
          <button
            className="sf-btn primary"
            onClick={() => void copyCase()}
            disabled={!active || copying}
          >
            {copying ? <span className="sf-spin" /> : <IconCopy size={14} />}
            {copying
              ? `复制中 ${copyProgress?.percent || 0}%`
              : '复制到我的项目'}
          </button>
        </>
      }
    >
      {loading ? (
        <div className="sf-case-library-state">
          <span className="sf-spin" />
          正在加载案例
        </div>
      ) : error ? (
        <div className="sf-case-library-state error">
          <span>{error}</span>
          <button className="sf-btn sm" onClick={() => void load()}>
            <IconRefresh size={13} />
            重试
          </button>
        </div>
      ) : !active ? (
        <div className="sf-case-library-state">
          <IconFilm size={22} />
          暂时没有可用的案例（在线案例读不到时也会这样，可以稍后再打开看看）
        </div>
      ) : (
        <div className="sf-case-library">
          {items.length > 1 ? (
            <div
              className="sf-case-library-tabs"
              role="tablist"
              aria-label="选择案例"
              onKeyDown={(e) => {
                /* 打磨17（q1126z）：案例标签之间用 ← → 切换，Tab 只停在选中的那个上 */
                if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
                e.preventDefault()
                const i = Math.max(0, items.findIndex((item) => item.id === active.id))
                const j = (i + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
                setActiveId(items[j].id)
                setActiveMediaId('')
                e.currentTarget.querySelectorAll<HTMLButtonElement>('button')[j]?.focus()
              }}
            >
              {items.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="tab"
                  aria-selected={item.id === active.id}
                  tabIndex={item.id === active.id ? 0 : -1}
                  title={item.title}
                  className={item.id === active.id ? 'on' : ''}
                  onClick={() => {
                    setActiveId(item.id)
                    setActiveMediaId('')
                  }}
                >
                  {item.title}
                </button>
              ))}
            </div>
          ) : null}

          <div className="sf-case-preview">
            <div className="sf-case-stage">
              {activeMedia?.kind === 'video' ? (
                <video
                  key={activeMedia.url}
                  src={videoUrl(activeMedia.url)}
                  poster={thumbUrl(activeMedia.thumbnail_url || activeMedia.url, 960)}
                  controls
                  playsInline
                  preload="metadata"
                />
              ) : activeMedia?.kind === 'audio' ? (
                <div className="sf-case-audio">
                  <IconFilm size={28} />
                  <span>{activeMedia.title || '案例音频'}</span>
                  <audio src={mediaUrl(activeMedia.url)} controls preload="metadata" />
                </div>
              ) : activeMedia?.url ? (
                <img
                  src={mediaUrl(activeMedia.url)}
                  alt={activeMedia.title || active.title}
                />
              ) : (
                <div className="sf-case-stage-empty">
                  <IconFilm size={26} />
                </div>
              )}
            </div>

            {active.preview_media.length > 0 ? (
              <div className="sf-case-media-strip" aria-label="案例媒体">
                {active.preview_media.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={item.id === activeMedia?.id ? 'on' : ''}
                    aria-pressed={item.id === activeMedia?.id}
                    onClick={() => setActiveMediaId(item.id)}
                    title={item.title || (item.kind === 'video' ? '视频' : '图片')}
                  >
                    <img
                      src={thumbUrl(item.thumbnail_url || item.url, 260)}
                      alt=""
                      loading="lazy"
                    />
                    {item.kind === 'video' ? <span>视频</span> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <aside className="sf-case-info">
            <div className="sf-case-source">
              {active.source === 'r2' ? '在线案例' : '内置案例'}
            </div>
            <h4>{active.title}</h4>
            <p>{active.description || '完整画布、提示词和媒体示例'}</p>
            <div className="sf-case-stats">
              <span>
                <b>{active.node_count}</b>
                节点
              </span>
              <span>
                <b>{active.edge_count}</b>
                连线
              </span>
              <span>
                <b>{active.asset_count}</b>
                素材
              </span>
              <span>
                <b>{formatSec(active.duration_sec)}</b>
                成片
              </span>
            </div>
            <dl>
              <div>
                <dt>媒体</dt>
                <dd>
                  {active.image_count} 图 · {active.video_count} 视频
                  {active.audio_count ? ` · ${active.audio_count} 音频` : ''}
                </dd>
              </div>
              <div>
                <dt>包大小</dt>
                <dd>{formatBytes(active.size_bytes)}</dd>
              </div>
            </dl>
            <p className="sf-case-copy-note">
              桌面版会把图片、视频和音频完整复制到本机，不会重新生成已有结果，也不调用模型。复制好的项目会放进「我的项目」，并直接打开它的画布。
            </p>
          </aside>
        </div>
      )}
    </Modal>
  )
}
