import { useCallback, useEffect, useMemo, useState } from 'react'
import Modal from './Modal'
import EpisodeReelPlayer from './EpisodeReelPlayer'
import { Loading } from './Empty'
import { ApiError, downloadFile, get, post } from '../lib/api'
import { isTerminal } from '../lib/format'
import { useAsk, useToast } from '../lib/store'
import { useTaskWatch } from '../lib/useTasks'
import { buildReel, clock, reelStats } from '../lib/episodeReel'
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

/**
 * 整集粗剪：按片段顺序连播整集（每段当前版本），一键导出成一个 MP4。
 * 导出是后台任务（comic.export_episode），进度在这里和任务中心都能看到，完成后可下载。
 */
export default function EpisodeReelModal({
  open,
  onClose,
  projectId,
  episodeId,
  projectTitle = '',
  ratio = '9:16',
}: {
  open: boolean
  onClose: () => void
  projectId: string
  episodeId: string | null
  projectTitle?: string
  ratio?: string
}) {
  const toast = useToast()
  const ask = useAsk()
  const [data, setData] = useState<EpisodeData | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [plan, setPlan] = useState<ExportPlan | null>(null)
  const [planErr, setPlanErr] = useState('')
  const [taskId, setTaskId] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const task = useTaskWatch(open ? taskId : null)
  const caps = useCapabilities()

  const planUrl = `/projects/${projectId}/episodes/${episodeId}/export-plan`

  /** 读导出预检；失败时返回给用户看的原因（404 且不是「不存在」= 后端还没重启） */
  const loadPlan = useCallback(async (): Promise<{ plan: ExportPlan | null; error: string }> => {
    try {
      const p = await get<ExportPlan>(planUrl)
      setPlan(p)
      setPlanErr('')
      if (p.active_task) setTaskId(p.active_task.id)
      return { plan: p, error: '' }
    } catch (e) {
      const error = e instanceof ApiError && e.status === 404 && !/不存在/.test(e.message) ? RESTART_HINT : humanMsg(e, '导出计划没读到：确认后端在运行后，关掉弹窗再打开')
      setPlan(null)
      setPlanErr(error)
      return { plan: null, error }
    }
  }, [planUrl])

  useEffect(() => {
    if (!open || !episodeId) return
    let stop = false
    setData(null)
    setLoadErr('')
    setTaskId(null)
    get<EpisodeData>(`/projects/${projectId}/episodes/${episodeId}/fragments`)
      .then((out) => {
        if (!stop) setData({ episode: out.episode, items: out.items || [], clips: out.clips || [] })
      })
      .catch((e: Error) => {
        if (!stop) setLoadErr(humanMsg(e, '这一集的片段没读到：确认后端在运行后，关掉弹窗再打开'))
      })
    void loadPlan()
    return () => {
      stop = true
    }
  }, [open, projectId, episodeId, loadPlan])

  const segments = useMemo(() => (data ? buildReel(data.clips, data.items) : []), [data])
  const stats = useMemo(() => reelStats(segments), [segments])
  /* 未出片提示按位置编号，和时间轴上的「片段01/02」对齐（片段号 index 合并 / 删除后可能有空洞，不能直接拿来显示） */
  const pos = (i: number) => String(i + 1).padStart(2, '0')
  /* 11-24：连续的段合成区间（「片段06–24」），不再一长串逐个列出（用户：样式没优化好） */
  const missingLabel = (indexes?: number[]) => {
    const pick = indexes ? new Set(indexes) : null
    const hit = segments
      .map((seg, i) => ((pick ? pick.has(seg.index) : !seg.ready) ? i + 1 : 0))
      .filter((n) => n > 0)
    if (!hit.length) return indexes?.length ? `第 ${indexes.join('、')} 段` : ''
    const ranges: string[] = []
    let start = hit[0]
    let prev = hit[0]
    for (const n of [...hit.slice(1), Number.NaN]) {
      if (n === prev + 1) {
        prev = n
        continue
      }
      ranges.push(start === prev ? `片段${pos(start - 1)}` : `片段${pos(start - 1)}–${pos(prev - 1)}`)
      start = n
      prev = n
    }
    const text = ranges.length > 4 ? `${ranges.slice(0, 4).join('、')} 等` : ranges.join('、')
    return `${text}（${hit.length} 段）`
  }
  const epIndex = data?.episode?.index
  const live = !!task && !isTerminal(task.status)
  const assembly = task?.status === 'succeeded' ? ((task.result?.assembly as Assembly | undefined) ?? null) : null

  async function exportMp4() {
    if (!episodeId) return
    setSubmitting(true)
    try {
      const { plan: p, error } = await loadPlan()
      if (!p) {
        toast.err(error || RESTART_HINT)
        return
      }
      if (!p.ready) {
        toast.warn(p.warning || '这一集还没有出片的片段，先出片再导出')
        return
      }
      let skip = false
      if (p.missing_count > 0) {
        const ok = await ask.confirm({
          title: `有 ${p.missing_count} 段未出片`,
          body:
            `${p.warning || missingLabel(p.missing)}\n` +
            `跳过这些段，用已出片的 ${p.ready} 段继续导出？`,
          okText: '跳过继续',
          cancelText: '取消',
        })
        if (!ok) return
        skip = true
      }
      const out = await post<{ task: Task; reused: boolean }>(
        `/projects/${projectId}/episodes/${episodeId}/export-task`,
        { skip_missing: skip, plan_version: p.plan_version },
      )
      setTaskId(out.task.id)
      toast.push(out.reused ? '这一集已经在导出了，继续显示进度' : '已开始导出，完成后可在这里或任务中心下载')
    } catch (e) {
      const msg = e instanceof ApiError && e.status === 404 && !/不存在/.test(e.message) ? RESTART_HINT : humanMsg(e, '导出没提交上：连不上后端，请稍后重试')
      toast.err(msg)
    } finally {
      setSubmitting(false)
    }
  }

  async function exportSeason() {
    const ok = await ask.confirm({
      title: '导出全部分集？',
      body: '每一集各导出一个 MP4：未出片的段自动跳过，一段都没出片的集不导出。进度在任务中心查看。',
      okText: '开始导出',
      cancelText: '取消',
    })
    if (!ok) return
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
  if (planErr) hint = { tone: 'err', text: planErr }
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
  } else if (stats.missing.length && stats.ready) {
    /* 上方统计栏已经列了哪几段没出片，这里只说导出时怎么处理，不再重复一遍 */
    hint = { tone: 'warn', text: `有 ${stats.missing.length} 段还没出片，导出时可选择跳过` }
  } else if (data && !stats.ready) {
    /* 打磨17：「导出 MP4」灰着的原因原来只在悬停里，这里直接写出来 */
    hint = { tone: 'warn', text: stats.total ? '这一集还没有出好的片段，「导出 MP4」先灰着：在工作台出片后再来导出' : '这一集还没有片段：先在工作台拆分镜、出片，再来导出' }
  }

  const footer = (
    <div className="sf-reel-foot">
      {live ? (
        <div className="sf-reel-progress" role="status" aria-live="polite">
          <span className={!task || task.status === 'queued' ? 'is-queued' : undefined}>{task?.stage || '排队中'}</span>
          <span className="sf-reel-pbar">
            <i style={{ width: `${Math.max(4, Math.min(100, Number(task?.progress) || 0))}%` }} />
          </span>
          <span>{Math.round(Number(task?.progress) || 0)}%</span>
        </div>
      ) : hint ? (
        <span className={`sf-reel-hint${hint.tone ? ` ${hint.tone}` : ''}`}>{hint.text}</span>
      ) : (
        <span className="sf-reel-hint">导出会按片段顺序拼成一个 MP4，统一到项目画幅和第一段的规格，没声音的段补静音。</span>
      )}
      <span className="sf-grow" />
      <button type="button" className="sf-btn ghost sm" onClick={() => void exportSeason()} disabled={noFfmpeg}
        title={noFfmpeg ? noFfmpegText : '每一集各导出一个 MP4（后台任务）'}>
        导出全部分集
      </button>
      {assembly?.url ? (
        <button type="button" className="sf-btn sm" onClick={() => void download()}>
          下载 MP4
        </button>
      ) : null}
      <button
        type="button"
        className="sf-btn primary sm"
        onClick={() => void exportMp4()}
        disabled={submitting || live || !episodeId || (!!data && stats.ready === 0) || noFfmpeg}
        title={live ? '正在导出，完成后在这里下载' : submitting ? '正在提交，稍等' : noFfmpeg ? noFfmpegText : stats.ready === 0 ? '这一集还没有出片的片段' : '按片段顺序拼成一个 MP4（后台任务）'}
      >
        {live ? '导出中…' : submitting ? '提交中…' : assembly ? '重新导出' : '导出 MP4'}
      </button>
    </div>
  )

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`整集预览${epIndex ? ` · 第 ${epIndex} 集` : ''}`}
      sub={data?.episode?.title || undefined}
      width={920}
      footer={footer}
    >
      {loadErr ? (
        <div className="sf-reel-hint err">{loadErr}</div>
      ) : !data ? (
        <Loading text="正在读取本集片段" />
      ) : (
        <div className="sf-reel">
          <div className="sf-reel-stats">
            <span className="sf-reel-chip">
              已出片 <b>{stats.ready}</b>/{stats.total} 段
            </span>
            <span className="sf-reel-chip" title="按片段声明时长估算；播放过的段按真实时长">
              总时长 <b>{clock(stats.totalSeconds)}</b>
              {stats.missing.length ? <>（已出片 {clock(stats.readySeconds)}）</> : null}
            </span>
            {stats.missing.length ? (
              <span className="sf-reel-chip warn">{missingLabel()} 未出片</span>
            ) : null}
            {plan?.stale_count ? <span className="sf-reel-chip warn">{plan.stale_count} 段是旧稿成片</span> : null}
          </div>
          <EpisodeReelPlayer segments={segments} ratio={ratio} />
        </div>
      )}
    </Modal>
  )
}
