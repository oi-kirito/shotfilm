import { memo, useEffect, useState } from 'react'
import {
  dotTone,
  formatElapsedSeconds,
  parseServerDate,
  statusText,
  statusTone,
} from '../lib/format'
import type { Task } from '../lib/types'
import { taskTypeLabel } from '../lib/taskLabels'
import { mediaUrl, post } from '../lib/api'
import { useToast } from '../lib/store'
import { IconClose } from './Icons'
import { taskMultiTarget, taskShot, type TaskShot } from '../lib/taskShot'
import { usesVideoStage, videoTaskStage } from '../lib/videoGenerationState'
import { progressGlideStyle, taskProgressText } from '../lib/taskProgress'
import { etaText, videoProgressOf } from '../lib/taskFamily'
import { friendlyError } from '../lib/friendlyError'
import { useJustBecame } from '../lib/useJustBecame'

const DOMAIN_LABEL: Record<string, string> = {
  chat: '对话',
  image: '图片',
  video: '视频',
  audio: '音频',
  comic: '漫剧',
  comfyui: 'ComfyUI',
  canvas: '画布',
}

const TYPE_LABEL: Record<string, string> = {
  generate: '生成',
  analyze_script: '剧本分析',
  extract_assets: '素材出图',
  auto_episode: '整集生成',
  render_episode: '整集出片',
  generate_storyboard: '生成分镜',
  render_fragment: '出片',
  precompile_h3: '准备英文稿',
  junction_verify: '衔接核验',
  character_check: '人物一致性检查',
  export_episode: '整集导出',
  generate_clip_prompt: '生成片段提示词',
  split_looks: '拆形象',
  synthesize_voice: '配音',
}

const SCENE_LABEL: Record<string, string> = {
  text_generation: '文本',
  image_generation: '图像',
  video_generation: '视频',
  audio_generation: '音频',
}

/**
 * 这个任务实际调用的模型。
 *
 * 「生成本集」「重新出片」一个任务横跨文本 / 图像 / 视频三个场景，payload 里是
 * 按场景分好的 `models`；只涉及一个场景的任务只有 `model_str`。以前任务卡完全不显示，
 * 上游报 404 时根本看不出是哪个模型打过去的 —— 用户要求「每个任务也要看到当前调用的模型」。
 */
function modelLine(task: Task): string {
  const p = (task.payload || {}) as Record<string, unknown>
  const models = p.models
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    const parts = Object.entries(models as Record<string, string>)
      .filter(([, v]) => typeof v === 'string' && v)
      .map(([k, v]) => `${SCENE_LABEL[k] || k} ${v}`)
    if (parts.length) return parts.join(' · ')
  }
  return typeof p.model_str === 'string' ? p.model_str : ''
}

/* 历史任务没有「已用时」可说，改成它什么时候结束的 */
function fmtWhen(iso: string): string {
  const d = parseServerDate(iso)
  if (!d) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/* 结束了的任务：开始到结束一共用了多久（缺开始时间的老任务不写） */
function usedText(task: Task): string {
  const a = parseServerDate(task.started_at || task.created_at)?.getTime()
  const b = parseServerDate(task.finished_at)?.getTime()
  if (!a || !b || b < a) return ''
  return `用时 ${formatElapsedSeconds((b - a) / 1000)}`
}

function TaskElapsed({ anchor }: { anchor: string | null }) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  const anchorTime = parseServerDate(anchor)?.getTime()
  const elapsedSec = anchorTime ? Math.max(0, Math.floor((now - anchorTime) / 1000)) : 0
  return <span className="sf-task-elapsed">已用时 {formatElapsedSeconds(elapsedSec)}</span>
}

function TaskCard({
  task,
  episodeLabel = '',
  shots = {},
  onChanged,
  onCancel,
  related,
}: {
  task: Task
  /** 同一批在跑的任务（含子任务）：出片卡顺着它取 ComfyUI 子任务的整体进度；不传时只看自己 */
  related?: Task[]
  episodeLabel?: string
  shots?: Record<string, TaskShot>
  onChanged?: () => void
  onCancel?: (task: Task) => Promise<unknown>
}) {
  const toast = useToast()
  const [hiddenAfterCancel, setHiddenAfterCancel] = useState(false)
  /* 长报错默认只露 3 行，点「展开」看全 */
  const [errOpen, setErrOpen] = useState(false)
  const live = !['succeeded', 'failed', 'canceled'].includes(task.status)
  /* 真正在跑的（区别于「排队中」）：整卡描边 + 转圈，扫一眼就知道哪个在执行 */
  const running = ['running', 'leased', 'awaiting_poll'].includes(task.status)
  /* 只在「刚变成」失败 / 完成的那一刻抖一下 / 圆点弹一下，打开页面时就已结束的任务不播 */
  const justFailed = useJustBecame<string>(task.status, 'failed')
  const justDone = useJustBecame<string>(task.status, 'succeeded')
  const model = modelLine(task)
  const shot = taskShot(task, shots)
  const episodeShort = episodeLabel.match(/^第\s*\d+\s*集/)?.[0] || ''
  /* 一次处理多个片段：写「N 个片段」，不要显示成「第 N 镜」或整集 */
  const multi = shot ? null : taskMultiTarget(task)
  const batch = task.result?.render_children && !shot && !multi
  const name = batch ? [episodeShort, '整集生成'].filter(Boolean).join(' · ') : shot
    ? [episodeShort, `第 ${shot.index} 镜`, task.result?.render_children ? '调度' : ''].filter(Boolean).join(' · ')
    : multi
      ? [episodeShort, `${multi.count} 个${multi.unit}`, task.task_type === 'generate_clip_prompt' ? '生成提示词' : '出片'].filter(Boolean).join(' · ')
    : `${DOMAIN_LABEL[task.domain] || task.domain} · ${
      task.task_type === 'render_episode'
        ? task.payload?.render_parent_id ? '分镜出片'
          : task.result?.render_children ? '整集生成进度' : TYPE_LABEL.render_episode
        : TYPE_LABEL[task.task_type] || taskTypeLabel(task.task_type)}`
  /* 出片任务：后端按整条流程算过进度时（两段采样 + 解码），显示进度条和整体预计剩余，和任务中心同一个数 */
  const video = live && usesVideoStage(task) ? videoProgressOf(task, related || [task]) : null
  const videoEta = video && !/比预计慢/.test(video.stage) ? etaText(video.etaSec, video.slow) : ''
  const stageLine = [episodeLabel, video ? video.stage : videoTaskStage(task.stage), videoEta].filter(Boolean).join(' · ')
  const assembly = task.result?.assembly as { url?: string; warning?: string } | undefined
  const reviews = task.result?.quality_reviews
  const pendingReviews = reviews && typeof reviews === 'object' && !Array.isArray(reviews)
    ? Object.values(reviews).filter(
        (review): review is { status: string; label?: string; reason?: string } =>
          !!review && typeof review === 'object' &&
          (review as { status?: string }).status === 'pending_review',
      )
    : []

  const anchor = task.started_at || task.created_at
  const progress = video ? video.percent : Math.max(0, Math.min(100, Number(task.progress) || 0))
  const stageOnly = live && usesVideoStage(task) && !video
  const progressVisible = (live && !stageOnly) || task.status === 'succeeded'
  const progressLabel =
    task.status === 'succeeded'
      ? '100%'
      : task.status === 'failed'
        ? '未完成'
        : task.status === 'canceled'
          ? '已取消'
          : stageOnly ? '' : video ? `${progress}%` : taskProgressText(task)

  async function cancel() {
    try {
      if (onCancel) await onCancel(task)
      else await post(`/tasks/${task.id}/cancel`)
      setHiddenAfterCancel(true)
      toast.warn('已请求取消')
      onChanged?.()
    } catch (e) {
      toast.err(`取消没成功：${friendlyError(e).text}`)
    }
  }

  if (hiddenAfterCancel) return null

  return (
    <div className={`sf-task status-${task.status}${running ? ' running' : ''}${justFailed ? ' sf-just-failed' : ''}${justDone ? ' sf-just-done' : ''}`}>
      <div className="sf-task-head">
        {running ? (
          <span className="sf-dot run" />
        ) : (
          <span className={`sf-dot ${dotTone(task.status)}`} />
        )}
        <span
          className="sf-task-name"
          style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          title={[name, shot?.title].filter(Boolean).join(' · ')}
        >
          {name}
        </span>
        <span className={`sf-tag ${statusTone(task.status)}`}>{statusText(task.status)}</span>
        {live && (
          <TaskElapsed anchor={anchor} />
        )}
        {!live && task.finished_at ? (
          <span className="sf-task-elapsed" style={{ whiteSpace: 'nowrap' }} title={[`结束于 ${fmtWhen(task.finished_at)}`, usedText(task)].filter(Boolean).join(' · ')}>
            {fmtWhen(task.finished_at)}
          </span>
        ) : null}
        <span className="sf-task-pct">{progressLabel}</span>
        {live && (
          <button type="button" className="sf-iconbtn" title="取消任务（已经出好的部分会保留）" aria-label="取消任务" onClick={cancel}>
            <IconClose size={12} />
          </button>
        )}
      </div>

      {shot?.title && !task.result?.render_children && <div className="sf-task-shot-title">{shot.title}</div>}
      {!stageOnly && <div
        className={`sf-bar${live ? ' active' : ''}${live && progress === 0 ? ' indeterminate' : ''}${
          task.status === 'succeeded' ? ' succeeded' : ''
        }${task.status === 'failed' ? ' failed' : ''}`}
        aria-live={live ? 'polite' : undefined}
      >
        {progressVisible ? (
          <i className={live && progress === 0 ? undefined : `sf-m-fill${live ? ' is-striped' : ''}`}
            style={live && progress === 0 ? { width: '34%' } : progressGlideStyle(progress, live)} />
        ) : null}
      </div>}

      {model && <div className="sf-task-model" title={model}>{model}</div>}
      {stageLine && <div className="sf-task-stage">{stageLine}</div>}
      {task.status === 'succeeded' && assembly?.url && (
        <div className="sf-task-stage">
          <a href={mediaUrl(assembly.url)} target="_blank" rel="noreferrer">播放整集成片</a>
          {assembly.warning && <span> · {assembly.warning}</span>}
        </div>
      )}
      {pendingReviews.length > 0 && (
        <div className="sf-task-stage" role="status">
          <span className="sf-tag warn">{pendingReviews.length} 项画面待复核</span>
          {' '}{pendingReviews.map(review => [review.label, review.reason].filter(Boolean).join('：')).join('；')}
        </div>
      )}
      {task.error && (() => {
        const errText = friendlyError(task.error).text
        const long = errText.length > 90 || errText.split('\n').length > 3
        return (
          <div className="sf-task-stage sf-task-error" title={task.error}>
            <span
              style={long && !errOpen ? { display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' } : undefined}
            >
              {errText}
            </span>
            {long ? (
              <button
                type="button"
                className="sf-linkbtn"
                style={{ background: 'none', border: 0, padding: 0, marginTop: 2, color: 'var(--muted)', font: 'inherit', cursor: 'pointer', textDecoration: 'underline' }}
                onClick={() => setErrOpen((v) => !v)}
              >
                {errOpen ? '收起' : '展开全文'}
              </button>
            ) : null}
          </div>
        )
      })()}
    </div>
  )
}

export default memo(TaskCard)
