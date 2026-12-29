import { useEffect, useState } from 'react'
import Modal from './Modal'
import EpisodeReelPlayer from './EpisodeReelPlayer'
import { Loading } from './Empty'
import { ApiError, downloadFile, get, post } from '../lib/api'
import { isTerminal } from '../lib/format'
import { useAsk, useToast } from '../lib/store'
import { useTaskWatch } from '../lib/useTasks'
import { buildReel, clock, reelFromPlan, reelRanges, reelStats, type ExportSegment, type ReelSegment } from '../lib/episodeReel'
import { ffmpegBlockReason, ffmpegMessageText, useCapabilities } from '../lib/capabilities'
import { nextStepLine, taskNextStep } from '../lib/taskFailure'
import type { Clip, Fragment, Task } from '../lib/types'
import '../styles/episode-reel.css'

type EpisodeData = {
  episode?: { id: string; index: number; title?: string | null }
  items: Fragment[]
  clips: Clip[]
}

/** 后端 GET /export-plan 的返回（与 services/video_concat.export_summary 对齐） */
type ExportPlan = {
  episode?: EpisodeData['episode']
  ratio?: string
  segments?: ExportSegment[]
  plan_version?: string
  total: number
  ready: number
  missing: number[]
  missing_count: number
  stale_count: number
  ffmpeg_ok: boolean
  ffmpeg_message: string | null
  warning: string | null
  active_task: Task | null
}

type Assembly = {
  url?: string
  filename?: string
  warning?: string | null
  seconds?: number | null
  clips?: number
}

const RESTART_HINT = '后端还没加载导出功能：请重启后端（双击 _check_and_run.cmd）后再导出'
/* 用户定了本机不装 ffmpeg：只说明做不了，不引导安装 */
const FFMPEG_HINT = '本机没有视频处理组件（ffmpeg），导出视频暂时用不了'
/* 11-26 打磨16：后端回英文（Failed to fetch 等）时换成一句人话 */
function humanMsg(e: unknown, fallback: string) {
  const msg = (e as Error)?.message || ''
  return /[\u4e00-\u9fff]/.test(msg) ? msg : fallback
}

type ReelData = {
  episode?: EpisodeData['episode']
  segments: ReelSegment[]
  plan?: ExportPlan
  planErr?: string
}

async function readReel(url: string): Promise<ReelData> {
  let plan: ExportPlan | undefined
  let planErr = ''
  try {
    plan = await get<ExportPlan>(url + '/export-plan')
  } catch (e) {
    planErr = e instanceof ApiError && e.status === 404 && !/不存在/.test(e.message)
      ? RESTART_HINT : humanMsg(e, '导出预检失败，当前仅可预览')
  }
  // 旧后端没有返回预览地址，或暂时无法预检时，保留原先的分镜预览。
  let fallback: EpisodeData | undefined
  if (!plan?.segments || plan.segments.some(s => s.ready && !s.preview_urls)) {
    fallback = await get<EpisodeData>(url + '/fragments')
  }
  const old = fallback ? buildReel(fallback.clips || [], fallback.items || []) : []
  const segments = plan?.segments ? reelFromPlan(plan.segments, old) : old
  if (plan && (segments.length !== plan.total || segments.filter(s => s.ready).length !== plan.ready)) {
    throw new Error('片段和预检结果不一致，请刷新清单')
  }
  return { episode: plan?.episode || fallback?.episode, segments, plan, planErr }
}

/**
 * 整集粗剪：按片段顺序连播整集（每段当前版本），一键导出成一个 MP4。
 * 导出是后台任务（comic.export_episode），进度在这里和任务中心都能看到，完成后可下载。
 */
export default function EpisodeReelModal({
  onLocate,
  onClose,
  projectId,
  episodeId,
  projectTitle = '',
  ratio = '9:16',
}: {
  onLocate: (id: string) => void
  onClose: () => void
  projectId: string
  episodeId: string
  projectTitle?: string
  ratio?: string
}) {
  const toast = useToast()
  const ask = useAsk()
  const [data, setData] = useState<ReelData | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [revision, setRevision] = useState(0)
  const [changed, setChanged] = useState(false)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [seasonBusy, setSeasonBusy] = useState(false)
  const task = useTaskWatch(taskId)
  const caps = useCapabilities()
  const url = `/projects/${projectId}/episodes/${episodeId}`
  const plan = data?.plan
  const segments = data?.segments ?? []
  const stats = reelStats(segments)
  const stale = segments.filter(s => s.stale && s.ready).length

  function refresh(conflict = false) {
    if (!live) setTaskId(null)
    setChanged(conflict)
    setLoadErr('')
    setData(null)
    setRevision(n => n + 1)
  }

  useEffect(() => {
    let stop = false
    // 同一帧内关闭、切集或 StrictMode 重新挂载时，取消尚未开始的读取。
    queueMicrotask(async () => {
      if (stop) return
      try {
        const out = await readReel(url)
        if (stop) return
        setData(out)
        if (out.plan?.active_task) setTaskId(out.plan.active_task.id)
      } catch (e) {
        if (!stop) setLoadErr(humanMsg(e, '本集片段读取失败，请稍后重试'))
      }
    })
    return () => { stop = true }
  }, [url, revision])

  const epIndex = data?.episode?.index
  const live = !!taskId && (!task || !isTerminal(task.status))
  const assembly = task?.status === 'succeeded' ? ((task.result?.assembly as Assembly | undefined) ?? null) : null

  async function exportMp4() {
    if (submitting || live || !plan?.ready || noFfmpeg) return
    setSubmitting(true)
    try {
      const skip = stats.missing.length > 0
      if (skip || stale) {
        const notes = [
          skip && `跳过片段 ${reelRanges(segments, s => !s.ready)}（共 ${stats.missing.length} 段），这些片段没有完整成片。`,
          stale && `片段 ${reelRanges(segments, s => s.ready && s.stale)}（共 ${stale} 段）将使用旧稿成片。`,
        ].filter(Boolean)
        const ok = await ask.confirm({
          title: `确认导出 ${stats.ready} 段视频？`,
          body: notes.join('\n'),
          okText: '继续导出',
          cancelText: '取消',
        })
        if (!ok) return
      }
      // 提交看到的版本。这里重新 GET 再用新版本号会绕过后端的并发保护。
      const out = await post<{ task: Task; reused: boolean }>(url + '/export-task', {
        skip_missing: skip, plan_version: plan.plan_version,
      })
      setChanged(false)
      setTaskId(out.task.id)
      toast.push(out.reused ? '这一集已经在导出了，继续显示进度' : '已开始导出，完成后可在这里或任务中心下载')
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        refresh(true)
        toast.warn(humanMsg(e, '成片清单已变化，请核对后再导出'))
        return
      }
      toast.err(humanMsg(e, '导出未提交，请稍后重试'))
    } finally {
      setSubmitting(false)
    }
  }

  async function exportSeason() {
    const ok = await ask.confirm({
      title: '导出全部分集？',
      body: '按提交时的最新清单，每集导出一个 MP4。旧稿成片会保留，缺片会跳过，没有可用成片的集不导出。进度在任务中心查看。',
      okText: '开始导出',
      cancelText: '取消',
    })
    if (!ok) return
    setSeasonBusy(true)
    try {
      const out = await post<{ tasks: Array<{ index: number }>; skipped: Array<{ index: number }> }>(
        `/projects/${projectId}/export-season-task`,
        { skip_missing: true },
      )
      toast.push(
        `已提交 ${out.tasks.length} 集导出任务` +
          (out.skipped.length ? `；第 ${out.skipped.map((s) => s.index).join('、')} 集还没有成片，已跳过` : '') +
          '，到任务中心查看进度和下载',
      )
    } catch (e) {
      const msg = e instanceof ApiError && e.status === 404 && !/不存在/.test(e.message) ? RESTART_HINT : humanMsg(e, '导出没提交上：连不上后端，请稍后重试')
      toast.err(msg)
    } finally {
      setSeasonBusy(false)
    }
  }

  async function download() {
    if (!assembly?.url) return
    const name = assembly.filename || `${projectTitle || '整集'}_第${epIndex ?? ''}集_粗剪.mp4`
    try {
      const saved = await downloadFile(assembly.url, name)
      if (saved) toast.ok('已保存整集 MP4')
    } catch (e) {
      toast.err(humanMsg(e, '下载没成功：连不上后端，请稍后重试'))
    }
  }

  /* 导出按钮旁边的一行说明：缺 ffmpeg / 后端未重启 / 任务失败 / 缺段提醒 */
  let hint: { tone: '' | 'warn' | 'err'; text: string } | null = null
  /* 本机没有 ffmpeg：以导出计划（plan.ffmpeg_ok）或能力自检（/tasks/_/capabilities）为准，提前灰掉导出按钮 */
  const noFfmpeg = (plan ? !plan.ffmpeg_ok : false) || !!ffmpegBlockReason(caps, 'export')
  const noFfmpegText = ffmpegMessageText(plan && !plan.ffmpeg_ok ? plan.ffmpeg_message : null, FFMPEG_HINT)
  if (data?.planErr) hint = { tone: 'err', text: data.planErr }
  else if (changed && data) hint = { tone: 'warn', text: '清单已更新，请核对后再导出' }
  else if (task?.status === 'failed') {
    const next = nextStepLine(taskNextStep(task))
    /* 打磨17：后台任务的原话是英文（ffmpeg 报错等）时换成人话，原话在「任务记录」里能看到 */
    hint = { tone: 'err', text: `导出失败：${humanMsg({ message: task.error || '' }, task.error ? '后台导出出错了，详细原话在「任务记录」里' : '原因没有记下来')}${next ? `。${next}` : ''}` }
  }
  else if (noFfmpeg) hint = { tone: 'err', text: noFfmpegText }
  else if (assembly) {
    hint = {
      tone: assembly.warning ? 'warn' : '',
      text: `已导出 ${assembly.clips ?? ''} 段${assembly.seconds ? ` · ${clock(assembly.seconds)}` : ''}${assembly.warning ? ` · ${assembly.warning}` : ''}`,
    }
  } else if (data && !stats.ready) {
    hint = { tone: 'warn', text: stats.total ? '本集暂无完整成片' : '请先拆分镜并出片' }
  }

  const busy = submitting || seasonBusy
  const footer = (
    <div className="sf-reel-foot">
      {live ? (
        <div className="sf-reel-progress" role="status">
          <span className={!task || task.status === 'queued' ? 'is-queued' : undefined}>{task?.stage || '排队中'}</span>
          <span className="sf-reel-pbar">
            <i style={{ width: `${Math.max(4, Math.min(100, Number(task?.progress) || 0))}%` }} />
          </span>
          <span>{Math.round(Number(task?.progress) || 0)}%</span>
        </div>
      ) : hint ? (
        <span role="status" className={`sf-reel-hint ${hint.tone}`}>{hint.text}</span>
      ) : data ? (
        <span className="sf-reel-hint">可导出 <b>{stats.ready} / {stats.total}</b> 段 · 预计 {clock(stats.readySeconds)}
          {stats.missing.length || stale ? <span>
            {[stats.missing.length && `跳过 ${stats.missing.length} 段`, stale && `含 ${stale} 段旧稿`].filter(Boolean).join(' · ')}
          </span> : null}
        </span>
      ) : null}
      <div className="sf-reel-exports">
        <button type="button" className="sf-btn ghost sm" onClick={() => void exportSeason()} disabled={noFfmpeg || busy}
          title={noFfmpeg ? noFfmpegText : '每一集各导出一个 MP4（后台任务）'}>
          {seasonBusy ? '提交中…' : '导出全部分集'}
        </button>
        {assembly?.url ? (
          <button type="button" className="sf-btn sm" onClick={() => void download()}>下载 MP4</button>
        ) : null}
        <button type="button" className="sf-btn primary sm" onClick={() => void exportMp4()}
          disabled={busy || live || !plan?.ready || noFfmpeg}
          title={live ? '正在导出，完成后在这里下载' : noFfmpeg ? noFfmpegText : '将本集可用片段按顺序拼成一个 MP4'}>
          {live ? '导出中…' : submitting ? '提交中…' : assembly ? '重新导出' : '导出 MP4'}
        </button>
      </div>
    </div>
  )

  return (
    <Modal open onClose={onClose} title={`整集预览${epIndex ? ` · 第 ${epIndex} 集` : ''}`}
      sub={data?.episode?.title || undefined} width={1060} footer={footer}>
      {loadErr ? (
        <div className="sf-reel-error" role="alert">{loadErr}
          <button type="button" className="sf-btn sm" onClick={() => refresh()}>重新读取</button>
        </div>
      ) : !data ? (
        <Loading text="正在读取本集片段" />
      ) : (
        <EpisodeReelPlayer segments={segments} ratio={plan?.ratio || ratio} onLocate={onLocate}
          onRefresh={() => refresh()} busy={busy} />
      )}
    </Modal>
  )
}
