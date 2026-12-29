import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { get, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import type { TaskFeed } from '../lib/useTasks'
import type { ListOut, Task } from '../lib/types'
import { formatElapsedSeconds, isTerminal, parseServerDate, relativeTime } from '../lib/format'
import { projectViewPath } from '../lib/projectView'
import { chainClipId, chainStopReason, taskMultiTarget, taskShot } from '../lib/taskShot'
import { usesVideoStage, videoTaskStage } from '../lib/videoGenerationState'
import { taskProgressText } from '../lib/taskProgress'
import { useJustBecame } from '../lib/useJustBecame'
import { etaText, foldChildTasks, taskEtaSeconds, videoProgressOf } from '../lib/taskFamily'
import { copyText } from '../lib/clipboard'
import { friendlyError as configFixOf } from '../lib/friendlyError'
import { nextStepLine, taskFailureOf, taskSizeNote } from '../lib/taskFailure'
import { retryAllConfirmOf, retryConfirmOf, summarizeRetryCost } from '../lib/taskCost'
import { openSettings } from '../lib/settingsEvents'
import { loadLibraryProjects } from '../lib/libraryProjects'
import { loadModelLabels, prettyModel } from '../lib/modelLabels'
import type { LibraryProject } from '../components/LibraryAssetDetail'
import TopBar from '../components/TopBar'
import ChipSelect, { type ChipOption } from '../components/ChipSelect'
import Empty from '../components/Empty'
import PromptRetryDialog, { isPromptRetry } from './comic-workspace/PromptRetryDialog'
import { IconChevron, IconClose, IconCopy, IconRefresh } from '../components/Icons'
import '../styles/tasks-page.css'
import '../styles/q-canvas.css'

/* ------------------------------------------------------------------ 常量与工具 */

type Filter = 'all' | 'active' | 'failed' | 'succeeded' | 'canceled'
const FILTERS: { key: Filter; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '进行中' },
  { key: 'failed', label: '失败' },
  { key: 'succeeded', label: '已完成' },
  { key: 'canceled', label: '已取消' },
]
const FILTER_KEY = 'sf_tasks_filter_v2'
const RETRIED_KEY = 'sf_tasks_retried_v1'
const SCROLL_KEY = 'sf_tasks_scroll_v1'
const PAGE = 50
const PINNED_FAILED = 5

const DOMAIN_LABEL: Record<string, string> = {
  chat: '对话',
  image: '图片',
  video: '视频',
  audio: '音频',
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
  generate_clip_prompt: '生成片段提示词',
  split_looks: '拆形象',
  synthesize_voice: '配音',
  compose: '合成成片',
  /* 后端任务类型是 export_episode（旧写法 episode_export 保留，免得历史记录露英文） */
  export_episode: '整集导出',
  episode_export: '整集导出',
  concat: '拼接视频',
  precompile_h3: '准备英文稿',
  junction_verify: '衔接核验',
  character_check: '人物一致性检查',
}

const STATUS_TEXT: Record<string, string> = {
  pending: '排队中',
  leased: '准备中',
  running: '生成中',
  awaiting_poll: '等待模型返回',
  requeued: '继续处理中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
}

const isFilter = (v: string | null): v is Filter => !!v && FILTERS.some((f) => f.key === v)

function readJSON<T>(store: Storage, key: string, fallback: T): T {
  try {
    const raw = store.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}
function writeJSON(store: Storage, key: string, value: unknown) {
  try {
    store.setItem(key, JSON.stringify(value))
  } catch {
    /* 存储不可用只是记不住 */
  }
}

const P = (t: Task) => (t.payload || {}) as Record<string, unknown>
const R = (t: Task) => (t.result || {}) as Record<string, unknown>
const str = (v: unknown) => (typeof v === 'string' ? v : '')

function projectIdOf(t: Task) {
  return str(P(t).project_id) || str(R(t).project_id)
}

function baseName(t: Task) {
  if (t.task_type === 'render_episode' && P(t).render_parent_id) return '出片 · 明细'
  if (P(t).canvas_merge) return '合并视频'
  /* ComfyUI 子任务：按产出写「出片 / 出图」，不写笼统的「生成」 */
  if (t.domain === 'comfyui' && t.task_type === 'generate') return `ComfyUI · ${P(t).expected_output_type === 'image' ? '出图' : '出片'}`
  /* 没登记的内部类型名（英文）不直接露给用户 */
  const ascii = (v: string) => /^[\x00-\x7f]*$/.test(v)
  const type = TYPE_LABEL[t.task_type] || (ascii(t.task_type) ? '处理' : t.task_type)
  if (t.domain === 'comic') return type
  return `${DOMAIN_LABEL[t.domain] || (ascii(t.domain) ? '任务' : t.domain)} · ${type}`
}

function taskName(t: Task) {
  const shot = taskShot(t, {})
  const base = baseName(t)
  if (shot && !R(t).render_children) return `${base} · 第 ${shot.index} 镜`
  /* 一次处理多个片段：写「N 个片段」，不写成「第 N 镜」 */
  const multi = shot ? null : taskMultiTarget(t)
  return multi ? `${base} · ${multi.count} 个${multi.unit}` : base
}

function fullTime(iso?: string | null) {
  const d = parseServerDate(iso)
  if (!d) return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function durationOf(t: Task) {
  const a = parseServerDate(t.started_at || t.created_at)?.getTime()
  const b = parseServerDate(t.finished_at)?.getTime()
  if (!a || !b || b < a) return ''
  /* p12ui2：检查类任务瞬间完成，原来显示「0秒」像是没跑 */
  if (b - a < 1000) return '不到 1 秒'
  return formatElapsedSeconds((b - a) / 1000)
}

/** 同一个任务（同类型、同参数）的指纹，用来认出「这条失败的已经重试过了」 */
function sigOf(t: Task) {
  return `${t.domain}|${t.task_type}|${JSON.stringify(t.payload || {})}`
}

function modelIds(t: Task): string[] {
  const p = P(t)
  const models = p.models
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    const ids = Object.values(models as Record<string, unknown>).filter((v): v is string => typeof v === 'string' && !!v)
    if (ids.length) return [...new Set(ids)]
  }
  return str(p.model_str) ? [str(p.model_str)] : []
}

/** 跳转目标：能定位到镜头就到镜头，其次到这一集，再其次打开项目 */
function jumpOf(t: Task): { path: string; label: string } | null {
  const pid = projectIdOf(t)
  if (!pid) return null
  const p = P(t)
  const r = R(t)
  /* 素材出图：进素材设定那一步，并定位到（第一个）素材 */
  if (t.task_type === 'extract_assets') {
    const q = new URLSearchParams({ step: 'assets' })
    const aid = (Array.isArray(p.asset_ids) && p.asset_ids.length ? String(p.asset_ids[0]) : '') || str(r.asset_id)
    if (aid) q.set('asset', aid)
    return { path: `/comic/${pid}?${q}`, label: '定位到素材' }
  }
  const episode = str(p.episode_id)
  if (t.domain === 'comic' && episode) {
    const q = new URLSearchParams({ episode })
    const clip = chainClipId(t) || str(r.clip_id) || (Array.isArray(p.clip_ids) && p.clip_ids.length === 1 ? String(p.clip_ids[0]) : '')
    const fragment =
      str(p.fragment_id) || (Array.isArray(p.fragment_ids) && p.fragment_ids.length === 1 ? String(p.fragment_ids[0]) : '')
    if (clip) q.set('clip', clip)
    else if (fragment) q.set('fragment', fragment)
    return { path: `/comic/${pid}?${q}`, label: clip || fragment ? '定位到镜头' : '打开这一集' }
  }
  if (t.domain === 'comic') return { path: `/comic/${pid}`, label: '打开项目' }
  return { path: projectViewPath(pid), label: '打开项目' }
}

/** 资产生成：任务只负责 payload 里那几个资产；result 的 ready/total 是整个项目的资产就绪数 */
function assetScope(t: Task) {
  if (t.task_type !== 'extract_assets') return null
  const ids = P(t).asset_ids
  const r = R(t)
  return {
    mine: Array.isArray(ids) ? ids.length : 0,
    ready: typeof r.ready === 'number' ? r.ready : null,
    total: typeof r.total === 'number' ? r.total : null,
  }
}

/** latest=false 时不提「项目资产已就绪 x/y」：那是当时的快照，后来补齐了再显示会误导 */
function summaryOf(t: Task, latest = true): string {
  const scope = assetScope(t)
  if (scope && t.status === 'succeeded') {
    const mine = scope.mine ? `本次生成 ${scope.mine} 个素材` : '素材已生成'
    return scope.total && latest ? `${mine} · 项目素材已就绪 ${scope.ready ?? 0}/${scope.total}` : mine
  }
  return videoTaskStage(t.stage) || t.stage || ''
}

/* ---------------- 失败原因：翻成人话 + 下一步怎么做 ---------------- */

type Explained = { title: string; hint: string; detail: string }

/* 后端错误里夹着的能力名（video_generation 等）翻成中文，界面上不出现英文内部名 */
const CAP_LABEL: Record<string, string> = { video_generation: '视频生成', image_generation: '图片生成', text_generation: '文本生成', audio_generation: '音频生成' }
const zhCaps = (s: string) => s.replace(/\b(?:video|image|text|audio)_generation\b/g, (m) => CAP_LABEL[m] || m)

function cleanError(raw: string) {
  let s = raw
  const jsonMsg = /"message"\s*:\s*"([^"]+)"/.exec(s)?.[1]
  s = s.replace(/（\{[\s\S]*$/, '').replace(/\(\{[\s\S]*$/, '')
  s = s.replace(/[：:]\s*\{[\s\S]*$/, '').replace(/\{[\s\S]*\}/g, '')
  s = s.replace(/\b[A-Z][A-Za-z]*(?:Error|Exception)\s*:\s*/g, '')
  s = s.replace(/\(?request id:[^)）]*[)）]?/gi, '')
  s = s.trim()
  if (jsonMsg && !s.includes(jsonMsg)) {
    const msg = jsonMsg.replace(/\(request id:[^)]*\)/i, '').trim()
    s = s ? `${s}：${msg}` : msg
  }
  return zhCaps(s || raw)
}

function explainError(raw: string | null): Explained {
  const text = raw || ''
  const detail = cleanError(text)
  const tail = detail.split(/[；;]/).pop() || detail
  const is = (re: RegExp) => re.test(text)
  if (is(/余额|额度|insufficient|quota|balance|欠费/i))
    return { title: '模型平台账户余额不足', hint: '到对应的模型平台（服务商）充值，或点右上角「◎ 模型服务」换一个可用的模型后点重试。', detail }
  if (is(/comfy/i) && is(/没有|离线|不可用|在线|offline|connect/i))
    /* p12ui2：原来一律说「本地 ComfyUI」，用云机的人会看糊涂 */
    return { title: '没有能用的 ComfyUI 机器', hint: '点右上角「◎ 模型服务」→ ComfyUI：本机的先启动 ComfyUI，云机先点「开机」；点「测试连接」通了以后，回来点重试。', detail }
  if (is(/comfy/i) && is(/执行失败|execution|node|节点|out of memory|显存/i))
    return { title: 'ComfyUI 运行工作流时出错', hint: '常见原因是工作流缺模型 / 节点或显存不够：可以先直接重试，反复失败再到 ComfyUI 页面看具体报错。', detail }
  if (is(/\b401\b|\b403\b|未开通|权限不足|拒绝访问|unauthori|forbidden|api[ _-]?key|密钥/i))
    return { title: '模型没有调用权限', hint: '点右上角「◎ 模型服务」检查密钥是否正确、这个模型是否已开通，改好后点重试。', detail }
  if (is(/\b429\b|rate.?limit|频繁|too many/i))
    return { title: '请求太频繁，被模型平台限流', hint: '等 1 分钟左右再点重试。', detail }
  if (is(/\b50[0-4]\b|上游服务异常|bad gateway|service unavailable|overload|system load|excessive|busy|繁忙/i))
    return { title: '模型平台暂时不可用', hint: '一般是对方服务繁忙，稍后点重试即可；连续失败可换一个模型。', detail }
  if (is(/timeout|timed out|超时/i))
    return { title: '等待模型返回超时', hint: '可以直接重试；反复超时的话换一个更快的模型或缩短时长。', detail }
  /* r04：后端代码更新后没重启时常见；原文是一长串 Python 路径，用户看不懂 */
  if (is(/importerror|modulenotfounderror|cannot import name|no module named/i))
    return { title: '后端程序版本对不上', hint: '多半是代码刚更新、后端还没重启：双击 _check_and_run.cmd 重启后端后再点重试。', detail }
  if (is(/\b400\b/) && is(/parameter|参数/i))
    return { title: '模型平台不接受这次的请求参数（400）', hint: '可以换一个模型再试；一直失败就点「复制原因」发给技术支持。', detail }
  if (is(/首帧/))
    return { title: '首帧图片没有生成出来', hint: '检查图片模型是否可用、这一镜的参考素材是否齐全，然后点重试。', detail }
  if (is(/接收上游文本流失败|all connection attempts failed/i))
    return { title: '连不上文本模型', hint: '通常是网络或模型平台临时不通，稍等片刻点重试即可；反复失败再点右上角「◎ 模型服务」检查地址和网络。', detail }
  if (is(/network|ECONN|getaddrinfo|连接失败|无法连接/i))
    return { title: '网络连接失败', hint: '检查网络或代理设置后点重试。', detail }
  if (is(/对白|原文|校验|覆盖/))
    return { title: '内容校验没有通过', hint: '打开对应镜头，检查原文、对白和提示词，修改后再重试。', detail }
  if (is(/没有可用的?\s*\w*\s*模型|未配置.{0,12}模型/))
    return { title: tail.replace(/[，,]\s*请到后台检查模型配置$/, '').replace(/\s*video_generation\s*/g, '视频').replace(/\s*image_generation\s*/g, '图像').replace(/\s*text_generation\s*/g, '文本').replace(/\s*audio_generation\s*/g, '音频') || '没有可用的模型', hint: '点右上角「◎ 模型服务」添加并启用这一类模型，再点重试。', detail }
  if (is(/\b404\b|not found/i))
    return { title: '模型接口地址不对（404）', hint: '点右上角「◎ 模型服务」检查这个渠道的接口地址和模型名，改好后点重试。', detail }
  if (is(/没有生成任何成片|工作流/))
    return { title: '没有生成出成片', hint: '检查视频模型或工作流设置后点重试。', detail }
  if (is(/还没有资产|请先/))
    return { title: '前置步骤还没完成', hint: tail, detail }
  const plain = tail.replace(/^上游返回错误（\d+）[：:]?\s*/, '')
  const short = plain.length > 46 ? `${plain.slice(0, 46)}…` : plain
  return {
    title: short || '任务执行失败',
    /* 通用说明不再每张卡都写一遍，统一放在「需要处理」标题旁 */
    hint: '',
    detail,
  }
}

/* ------------------------------------------------------------------ 子组件 */

/* 页面在后台时计时器不走（切回来补一次），省得后台标签页每秒重渲染 */
function useVisibleTick(ms: number, setNow: (v: number) => void) {
  useEffect(() => {
    const tick = () => { if (!document.hidden) setNow(Date.now()) }
    const id = window.setInterval(tick, ms)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(id)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [ms, setNow])
}

/* 工作流名字：同一会话里 1 分钟内反复进出任务记录页只拉一次 /comfy/workflows */
let workflowNamesCache: { at: number; job: Promise<{ items: { id: string; name: string }[] } | null> } | null = null
function loadWorkflowNames() {
  if (workflowNamesCache && Date.now() - workflowNamesCache.at < 60_000) return workflowNamesCache.job
  const job = get<{ items: { id: string; name: string }[] }>('/comfy/workflows').catch(() => {
    workflowNamesCache = null
    return null
  })
  workflowNamesCache = { at: Date.now(), job }
  return job
}

function Elapsed({ from }: { from: string | null }) {
  const [now, setNow] = useState(() => Date.now())
  useVisibleTick(1000, setNow)
  const start = parseServerDate(from)?.getTime()
  return <>{start ? `已用时 ${formatElapsedSeconds(Math.max(0, (now - start) / 1000))}` : ''}</>
}

/** 出片的整体预计剩余（含后面的采样段和解码）：优先后端按整条流程给的预计，其次按看到的每步耗时估算 */
function SampleEta({ t, all }: { t: Task; all: Task[] }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    setNow(Date.now())
  }, [t.id, t.stage, t.progress])
  useVisibleTick(5000, setNow)
  const video = videoProgressOf(t, all, now)
  const text = video
    ? (video.slow && /比预计慢/.test(video.stage) ? '' : etaText(video.etaSec, video.slow))
    : etaText(taskEtaSeconds(t, all, now))
  return text ? <span className="tk-eta" title="整条流程的预计剩余：本段剩下的采样步 + 后面的采样段 + 解码合成">{text}</span> : null
}

type RowCtx = {
  projects: Map<string, LibraryProject>
  labels: Map<string, string>
  retrying: Set<string>
  canceling: Set<string>
  retriedBy: Map<string, Task>
  /** 每个项目最近一次资产生成任务的 id：只有它才显示「还有几个未生成 / 去补齐」 */
  latestAssets: Set<string>
  onRetry: (t: Task) => void
  /** 合并显示的失败组「全部重试」：先确认，再逐个提交 */
  onRetryGroup: (list: Task[]) => void
  onCancel: (t: Task) => void
  onCopy: (t: Task) => void
  onJump: (path: string) => void
  onProject: (pid: string) => void
  /** 全部在跑的任务（含被折叠的子任务）：出片卡顺着它找 ComfyUI 子任务的整体进度 */
  all: Task[]
  /** 本页看着从「进行中」结束的任务 id → 结束时间（引用不变，只读写不触发渲染） */
  endedAt: Map<string, number>
}

/** 结果卡挂载时：这条任务是不是刚在本页从「进行中」结束的（15 秒内）。是的话返回 true 约 700ms，只触发一次。
    任务结束后会从进行中卡片换成失败卡 / 历史行（换了组件），useJustBecame 看不到这次变化，所以由页面记下结束时间。
    打开页面时本来就失败 / 完成的任务不在表里，不会集体抖动、闪光。 */
function useEndedJustNow(endedAt: Map<string, number>, id: string, ms = 700) {
  const [on, setOn] = useState(() => {
    const at = endedAt.get(id)
    return at !== undefined && Date.now() - at < 15_000
  })
  useEffect(() => {
    if (!on) return
    endedAt.delete(id)
    const timer = window.setTimeout(() => setOn(false), ms)
    return () => window.clearTimeout(timer)
  }, [on, endedAt, id, ms])
  return on
}

function ProjectChip({ t, ctx }: { t: Task; ctx: RowCtx }) {
  const pid = projectIdOf(t)
  if (!pid) return null
  const p = ctx.projects.get(pid)
  const title = p?.title || '项目'
  return (
    <button
      className="tk-proj"
      title={p?.deleted ? `${title}（项目已删除，不能再按它筛选）` : `${title} · 点击只看这个项目的任务`}
      disabled={!!p?.deleted}
      onClick={(e) => {
        e.stopPropagation()
        ctx.onProject(pid)
      }}
    >
      {title}{p?.deleted ? '（已删除）' : ''}
    </button>
  )
}

const COMFY_PREFIX = '__comfy_workflow__:'

function ModelText({ t, ctx }: { t: Task; ctx: RowCtx }) {
  const ids = modelIds(t)
  if (!ids.length) return null
  /* ComfyUI 工作流的模型串是「前缀 + 工作流 id」，不能按模型名美化（会显示一串 id） */
  const names = [...new Set(ids.map((id) =>
    id.startsWith(COMFY_PREFIX) ? ctx.labels.get(id) || 'ComfyUI 工作流' : prettyModel(id, ctx.labels)))]
  return (
    <span className="tk-model" title={`模型：${ids.join('、')}`}>
      {names.join(' · ')}
    </span>
  )
}

const LiveCard = memo(function LiveCard({ t, ctx }: { t: Task; ctx: RowCtx }) {
  const running = ['running', 'leased', 'awaiting_poll'].includes(t.status)
  /* 出片任务：用最底下那条 ComfyUI 任务的整体进度（和片段卡、铃铛同一个数） */
  const video = usesVideoStage(t) ? videoProgressOf(t, ctx.all) : null
  const progress = video ? video.percent : Math.max(0, Math.min(100, Number(t.progress) || 0))
  const stageOnly = usesVideoStage(t) && !video
  const indeterminate = progress === 0 || progress >= 100
  const stage = (video ? video.stage : videoTaskStage(t.stage)) || t.stage || (t.status === 'pending' ? '排队等待空闲的执行通道' : '')
  const jump = jumpOf(t)
  const busy = ctx.canceling.has(t.id)
  return (
    <div className="tk-card live">
      <div className="tk-head">
        <span className={`tk-dot ${running ? 'run' : 'warn'}`} />
        <span className="tk-name" title={taskName(t)}>{taskName(t)}</span>
        <ProjectChip t={t} ctx={ctx} />
        <span className={`tk-tag ${running ? 'accent' : 'warn'}`}>{STATUS_TEXT[t.status] || t.status}</span>
        <span className="tk-grow" />
        <span className="tk-time"><Elapsed from={t.started_at || t.created_at} /></span>
        {!stageOnly && <span className="tk-pct" title={progress >= 100 ? '主体已生成，正在保存结果' : undefined}>{progress >= 100 ? '收尾中' : video ? `${progress}%` : taskProgressText(t)}</span>}
      </div>
      {!stageOnly && (
        <div className={`tk-bar${indeterminate ? ' indeterminate' : ''}`} role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
          {/* transform 进度（和任务中心一致）：<i> 宽 100%，translateX(进度-100%)；不定进度仍走 tk-indet 动画 */}
          <i
            className={indeterminate ? undefined : 'sf-m-fill'}
            style={indeterminate ? undefined : { width: '100%', transform: `translateX(${progress - 100}%)` }}
          />
        </div>
      )}
      <div className="tk-sub">
        {stage && <span>{stage}</span>}
        {usesVideoStage(t) && running ? <SampleEta t={t} all={ctx.all} /> : null}
        <ModelText t={t} ctx={ctx} />
      </div>
      <div className="tk-actions">
        {jump && (
          <button className="sf-btn sm" onClick={() => ctx.onJump(jump.path)}>
            {jump.label}
          </button>
        )}
        <span className="tk-grow" />
        <button className="sf-btn sm" disabled={busy} onClick={() => ctx.onCancel(t)} title="停止这个任务；之后可以在「已取消」里重试">
          {busy ? <span className="sf-spin" /> : <IconClose size={11} />}
          {busy ? '正在取消…' : '取消任务'}
        </button>
      </div>
    </div>
  )
})

const FailedCard = memo(function FailedCard({ t, ctx }: { t: Task; ctx: RowCtx }) {
  const [open, setOpen] = useState(false)
  const ex = useMemo(() => explainError(t.error), [t.error])
  /* q1125b：后端写好的「下一步怎么做」（task.result.failure.next_step），有就优先显示 */
  const nextLine = nextStepLine(taskFailureOf(t)?.nextStep)
  /* 缺配置导致的失败：重试没用，「去设置」排第一 */
  const fix = useMemo(() => {
    const f = t.error ? configFixOf(t.error).fix : undefined
    return f?.kind === 'settings' ? f : null
  }, [t.error])
  const jump = jumpOf(t)
  const busy = ctx.retrying.has(t.id)
  const newer = ctx.retriedBy.get(t.id)
  const long = ex.detail.length > 90
  /* 刚失败：抖一次；重试的那条刚成功：闪一次（类名约定见 lib/useJustBecame.ts，动效在 motion.css） */
  const justFailed = useEndedJustNow(ctx.endedAt, t.id)
  const justDone = useJustBecame(newer?.status ?? '', 'succeeded')
  return (
    <div className={`tk-card failed${justFailed ? ' sf-just-failed' : ''}${justDone ? ' sf-just-done' : ''}`}>
      <div className="tk-head">
        <span className="tk-dot err" />
        <span className="tk-name" title={taskName(t)}>{taskName(t)}</span>
        <ProjectChip t={t} ctx={ctx} />
        <span className="tk-tag err">失败</span>
        {newer ? (
          <span className={`tk-tag ${newer.status === 'succeeded' ? 'ok' : newer.status === 'failed' ? 'err' : isTerminal(newer.status) ? '' : newer.status === 'pending' || newer.status === 'requeued' ? 'warn' : 'accent'}`}>
            已重试 · {STATUS_TEXT[newer.status] || newer.status}
          </span>
        ) : null}
        <span className="tk-grow" />
        <span className="tk-time" title={fullTime(t.finished_at || t.created_at)}>{relativeTime(t.finished_at || t.created_at)}</span>
      </div>
      <div className="tk-err">
        <div className="tk-err-title">{ex.title}</div>
        {nextLine ? <div className="tk-err-hint">{nextLine}</div> : ex.hint ? <div className="tk-err-hint">{ex.hint}</div> : null}
        {ex.detail && ex.detail !== ex.title ? (
          <div className={`tk-err-raw${open ? ' open' : ''}`} title={open ? undefined : ex.detail}>
            原始信息：{ex.detail}
          </div>
        ) : null}
      </div>
      <div className="tk-actions">
        {fix ? (
          <button className="sf-btn sm primary" onClick={() => openSettings(fix.section)} title="这类失败要先改配置，改好后再点重试">
            {fix.label}
          </button>
        ) : null}
        <button
          className="sf-btn sm"
          disabled={busy || (!!newer && !isTerminal(newer.status))}
          title={newer && !isTerminal(newer.status) ? '已经重新提交，正在运行' : '用同样的设置重新提交一次；出图、出片这类会花钱的任务，提交前会先弹窗确认'}
          onClick={() => ctx.onRetry(t)}
        >
          {busy ? <span className="sf-spin" /> : <IconRefresh size={12} />}
          {busy ? '提交中…' : newer ? '再试一次' : '重试'}
        </button>
        <button className="sf-btn sm" onClick={() => ctx.onCopy(t)} title="复制失败原因和任务编号">
          <IconCopy size={12} />
          复制原因
        </button>
        {jump && (
          <button className="sf-btn sm" onClick={() => ctx.onJump(jump.path)}>
            {jump.label}
          </button>
        )}
        <span className="tk-grow" />
        {long && (
          <button className="tk-link" onClick={() => setOpen((v) => !v)}>
            {open ? '收起原始信息' : '展开原始信息'}
          </button>
        )}
        <ModelText t={t} ctx={ctx} />
      </div>
    </div>
  )
})

type Group = { key: string; tasks: Task[] }

function groupTasks(list: Task[]): Group[] {
  const out: Group[] = []
  for (const t of list) {
    const second = (t.created_at || '').slice(0, 19)
    const key = `${t.status}|${t.domain}|${t.task_type}|${projectIdOf(t)}|${second}`
    const last = out[out.length - 1]
    if (last && last.key === key) last.tasks.push(t)
    else out.push({ key, tasks: [t] })
  }
  return out
}

function CompactRow({ t, ctx, child }: { t: Task; ctx: RowCtx; child?: boolean }) {
  const jump = jumpOf(t)
  const scope = assetScope(t)
  const blocked = Array.isArray(R(t).blocked_clip_ids) ? (R(t).blocked_clip_ids as unknown[]).length : 0
  const stopped = chainStopReason(t)
  const partial = t.status === 'succeeded' && (blocked > 0 || !!stopped)
  const tone = t.status === 'succeeded' ? (partial ? 'warn' : 'ok') : t.status === 'failed' ? 'err' : ''
  const summary = stopped || (partial ? `${summaryOf(t)} · ${blocked} 个镜头未出片` : summaryOf(t, !scope || ctx.latestAssets.has(t.id)))
  const nextLine = t.status === 'failed' ? nextStepLine(taskFailureOf(t)?.nextStep) : ''
  const sizeNote = t.status === 'succeeded' ? taskSizeNote(t) : ''
  const busy = ctx.retrying.has(t.id)
  const newer = ctx.retriedBy.get(t.id)
  /* 刚在本页结束的：失败抖一次、成功闪一次 */
  const ended = useEndedJustNow(ctx.endedAt, t.id)
  const just = !ended ? '' : t.status === 'failed' ? ' sf-just-failed' : t.status === 'succeeded' ? ' sf-just-done' : ''
  return (
    <div className={`tk-row${just}`}>
      <span className={`tk-dot ${tone}`} />
      <span className="tk-name" title={taskName(t)}>{child && scope?.mine === 1 ? '1 个素材' : taskName(t)}</span>
      {!child && <ProjectChip t={t} ctx={ctx} />}
      {partial ? <span className="tk-tag warn">{stopped ? '连续生成已停止' : '部分完成'}</span> : t.status !== 'succeeded' ? <span className={`tk-tag ${tone}`}>{STATUS_TEXT[t.status]}</span> : null}
      {newer ? <span className="tk-tag">已重试</span> : null}
      <span className="tk-summary" title={t.status === 'failed' ? [t.error || summary, nextLine].filter(Boolean).join('\n') : [summary, sizeNote].filter(Boolean).join('\n')}>
        {t.status === 'failed' ? explainError(t.error).title : summary}
        {nextLine ? <span className="tk-partial sf-task-next">（{nextLine}）</span> : null}
        {sizeNote ? <span className="tk-partial sf-size-note">（{sizeNote}）</span> : null}
      </span>
      <ModelText t={t} ctx={ctx} />
      <span className="tk-dur" title="用时">{durationOf(t)}</span>
      <span className="tk-time" title={fullTime(t.finished_at || t.created_at)}>{relativeTime(t.finished_at || t.created_at)}</span>
      <span className="tk-row-acts">
        {(t.status === 'failed' || t.status === 'canceled') && (
          <button className="sf-btn" disabled={busy || (!!newer && !isTerminal(newer.status))} onClick={() => ctx.onRetry(t)}
            title={newer && !isTerminal(newer.status) ? '已经重新提交，正在运行' : '用同样的设置重新提交一次；会花钱的任务提交前会先确认'}>
            {busy ? <span className="sf-spin" /> : null}
            {busy ? '提交中…' : '重试'}
          </button>
        )}
        {jump && (
          <button className="sf-btn" onClick={() => ctx.onJump(jump.path)} title={jump.label}>
            {jump.label === '打开项目' ? '打开' : '定位'}
          </button>
        )}
      </span>
    </div>
  )
}

function GroupRow({ g, ctx, open, onToggle }: { g: Group; ctx: RowCtx; open: boolean; onToggle: () => void }) {
  const t = g.tasks[0]
  if (g.tasks.length === 1) return <CompactRow t={t} ctx={ctx} />
  const scopes = g.tasks.map(assetScope)
  const isAssets = t.task_type === 'extract_assets'
  const mine = scopes.reduce((n, s) => n + (s?.mine || 0), 0)
  const latest = scopes.reduce<{ ready: number; total: number } | null>((best, s) => {
    if (!s || s.ready === null || s.total === null) return best
    return !best || s.ready > best.ready ? { ready: s.ready, total: s.total } : best
  }, null)
  const pid = projectIdOf(t)
  const isLatest = g.tasks.some((x) => ctx.latestAssets.has(x.id))
  const remain = latest && isLatest ? latest.total - latest.ready : 0
  const ok = t.status === 'succeeded'
  /* 能重试的：失败 / 已取消、不在提交中、也没有已经重试出来还在跑的新任务 */
  const retryable = t.status === 'failed' || t.status === 'canceled'
    ? g.tasks.filter((x) => {
      const newer = ctx.retriedBy.get(x.id)
      return !ctx.retrying.has(x.id) && !(newer && !isTerminal(newer.status))
    })
    : []
  const groupBusy = g.tasks.some((x) => ctx.retrying.has(x.id))
  /* 一组并行任务：用时取最慢的那一个（就是这次操作实际等了多久） */
  const groupDur = g.tasks.reduce<{ ms: number; t: Task | null }>((best, x) => {
    const a = parseServerDate(x.started_at || x.created_at)?.getTime()
    const b = parseServerDate(x.finished_at)?.getTime()
    const ms = a && b && b >= a ? b - a : -1
    return ms > best.ms ? { ms, t: x } : best
  }, { ms: -1, t: null })
  const summary = isAssets && ok
    ? `一次生成 ${mine} 个素材，拆成 ${g.tasks.length} 路并行${latest && isLatest ? ` · 项目素材已就绪 ${latest.ready}/${latest.total}` : ''}`
    : `同一次操作拆出的 ${g.tasks.length} 个任务`
  return (
    <div className="tk-group">
      <div className="tk-row">
        <span className={`tk-dot ${ok ? 'ok' : t.status === 'failed' ? 'err' : ''}`} />
        <span className="tk-name" title={baseName(t)}>{baseName(t)}</span>
        <button className={`tk-group-toggle${open ? ' open' : ''}`} onClick={onToggle} aria-expanded={open} title={open ? '收起' : '展开查看每一项'}>
          ×{g.tasks.length}
          <IconChevron size={11} />
        </button>
        <ProjectChip t={t} ctx={ctx} />
        {!ok && <span className={`tk-tag ${t.status === 'failed' ? 'err' : ''}`}>{STATUS_TEXT[t.status]}</span>}
        <span className="tk-summary" title={summary}>
          {summary}
          {isAssets && ok && remain > 0 ? <span className="tk-partial">（还有 {remain} 个未生成）</span> : null}
        </span>
        <ModelText t={t} ctx={ctx} />
        <span className="tk-dur" title="用时（取这组里最慢的一个）">{groupDur.t ? durationOf(groupDur.t) : ''}</span>
        <span className="tk-time" title={fullTime(t.created_at)}>{relativeTime(t.finished_at || t.created_at)}</span>
        <span className="tk-row-acts">
          {retryable.length > 0 || groupBusy ? (
            <button className="sf-btn" disabled={groupBusy || !retryable.length} onClick={() => ctx.onRetryGroup(retryable)}
              title="按原来的参数把这一组逐个重新提交，提交前会再确认一次">
              {groupBusy ? <span className="sf-spin" /> : null}
              {groupBusy ? '提交中…' : `全部重试（${retryable.length}）`}
            </button>
          ) : null}
          {isAssets && ok && remain > 0 && pid ? (
            <button className="sf-btn" onClick={() => ctx.onJump(`/comic/${pid}?step=assets`)} title="打开项目的素材设定，生成剩下没出图的素材">
              去补齐
            </button>
          ) : pid ? (
            <button className="sf-btn" onClick={() => ctx.onJump(jumpOf(t)?.path || `/comic/${pid}`)}>打开</button>
          ) : null}
        </span>
      </div>
      {open && (
        <div className="tk-group-children">
          {g.tasks.map((c) => (
            <CompactRow key={c.id} t={c} ctx={ctx} child />
          ))}
        </div>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ 页面 */

type ListResp = ListOut<Task> & { counts?: Record<string, number> }

/** 后端重启中可能回空包或缺字段：只留有 id 的任务，免得渲染时崩 */
function cleanList(v: unknown): Task[] {
  return Array.isArray(v) ? v.filter((t): t is Task => !!t && typeof (t as Task).id === 'string') : []
}

export default function Tasks({ feed }: { feed: TaskFeed }) {
  const toast = useToast()
  const ask = useAsk()
  const nav = useNavigate()
  const [params, setParams] = useSearchParams()

  const [filter, setFilter] = useState<Filter>(() => {
    const fromUrl = params.get('status')
    if (isFilter(fromUrl)) return fromUrl
    const saved = readJSON<string>(localStorage, FILTER_KEY, 'all')
    return isFilter(saved) ? saved : 'all'
  })
  const projectId = params.get('project_id') || ''
  function setProjectId(value: string) {
    const next = new URLSearchParams(params)
    if (value) next.set('project_id', value)
    else next.delete('project_id')
    setParams(next, { replace: true })
  }

  const [items, setItems] = useState<Task[]>([])
  const [total, setTotal] = useState<number | null>(null)
  const [counts, setCounts] = useState<Record<string, number> | null>(null)
  const [legacy, setLegacy] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState('')
  /* 连不上后端：不弹提示，只在工具栏显示「连接中断，正在自动重连」，按 5→10→20→30 秒重试，连上后自动刷新 */
  const [offline, setOffline] = useState(false)
  const [retryRound, setRetryRound] = useState(0)
  /* 自动加载下一页失败后先停下，在底部给「重新加载」，免得滚到底时反复报错 */
  const [moreErr, setMoreErr] = useState('')

  const [projects, setProjects] = useState<LibraryProject[]>([])
  const [labels, setLabels] = useState<Map<string, string>>(() => new Map())
  const [retrying, setRetrying] = useState<Set<string>>(() => new Set())
  const [promptRetry, setPromptRetry] = useState<Task | null>(null)
  const [canceling, setCanceling] = useState<Set<string>>(() => new Set())
  const [retried, setRetried] = useState<Record<string, string>>(() => readJSON(sessionStorage, RETRIED_KEY, {}))
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())

  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const seq = useRef(0)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const lockRef = useRef<Set<string>>(new Set())
  const pendingScroll = useRef<number>(readJSON<{ filter: string; top: number } | null>(sessionStorage, SCROLL_KEY, null)?.top || 0)
  const scrollFilter = useRef<string>(readJSON<{ filter: string; top: number } | null>(sessionStorage, SCROLL_KEY, null)?.filter || '')
  if (scrollFilter.current && scrollFilter.current !== filter) pendingScroll.current = 0

  /* 记住筛选；地址栏同步（铃铛面板的「查看全部」会用 /tasks?status=failed 直接定位） */
  useEffect(() => writeJSON(localStorage, FILTER_KEY, filter), [filter])
  /* p12ui2：原来这两个 effect 会互相追：本地记住的筛选是「失败」、地址栏又没带 status（比如从顶栏点进来）时，
     同一轮里一个改地址栏、一个改筛选，来回翻个不停，页面一直闪、内容停在淡入的透明状态看不见。
     现在只在「筛选 / 项目真的变了」时写地址栏，只在「地址栏的 status 真的变了」时改筛选。 */
  const wroteRef = useRef<Filter | null>(null)
  useEffect(() => {
    const last = wroteRef.current
    if (last === filter) return
    wroteRef.current = filter
    const next = new URLSearchParams(params)
    if (filter === 'all') next.delete('status')
    else next.set('status', filter)
    if (next.toString() !== params.toString()) setParams(next, { replace: true })
  }, [filter, params, setParams])
  /* 已经在本页时再点铃铛里的「查看全部」：地址栏变了，筛选跟着变 */
  const urlStatus = params.get('status')
  const urlSeenRef = useRef(urlStatus)
  useEffect(() => {
    if (urlSeenRef.current === urlStatus) return
    urlSeenRef.current = urlStatus
    const target: Filter = isFilter(urlStatus) ? urlStatus : 'all'
    setFilter((cur) => (cur === target ? cur : target))
  }, [urlStatus])

  useEffect(() => writeJSON(sessionStorage, RETRIED_KEY, retried), [retried])

  useEffect(() => {
    let alive = true
    loadLibraryProjects().then((l) => alive && setProjects(l)).catch(() => undefined)
    Promise.all([
      loadModelLabels().catch(() => new Map<string, string>()),
      loadWorkflowNames(),
    ]).then(([m, wf]) => {
      if (!alive) return
      const next = new Map(m)
      for (const w of wf?.items || []) if (w.id && w.name) next.set(`__comfy_workflow__:${w.id}`, w.name)
      setLabels(next)
    })
    return () => {
      alive = false
    }
  }, [])

  const serverStatus = filter === 'failed' || filter === 'succeeded' || filter === 'canceled' ? filter : undefined

  const fetchPage = useCallback(
    async (offset: number, limit: number) => {
      const out = await get<ListResp>('/tasks', { limit, offset, status: serverStatus, with_counts: true, project_id: projectId || undefined })
      return out
    },
    [serverStatus, projectId],
  )

  const refresh = useCallback(
    async (mode: 'first' | 'silent' | 'manual' = 'first') => {
      const my = ++seq.current
      setLoadingMore(false)
      if (mode === 'first') {
        setLoading(true)
        setItems([])
        setTotal(null)
        setMoreErr('')
      }
      if (mode === 'manual') setRefreshing(true)
      if (mode !== 'silent') setError('')
      const limit = mode === 'first' ? PAGE : Math.min(100, Math.max(PAGE, itemsRef.current.length))
      try {
        const out: Partial<ListResp> = (await fetchPage(0, limit)) || {}
        if (my !== seq.current) return
        const got = cleanList(out.items)
        const old = out.total === undefined
        setLegacy(old)
        setItems(got)
        setTotal(old ? got.length : out.total ?? null)
        setCounts(out.counts && typeof out.counts === 'object' ? out.counts : null)
        setError('')
        setOffline(false)
        setRetryRound(0)
        setMoreErr('')
        if (mode === 'manual') toast.ok('已刷新')
      } catch (e) {
        if (my !== seq.current) return
        setOffline(true)
        setRetryRound((n) => n + 1)
        if (mode === 'manual' || mode === 'first') setError(configFixOf(e).text)
      } finally {
        if (my === seq.current) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [fetchPage, toast],
  )

  // 操作返回时，用户可能已切换筛选或离开任务页。
  const currentRefresh = useRef<typeof refresh | null>(null)
  useLayoutEffect(() => {
    currentRefresh.current = refresh
    return () => { currentRefresh.current = null }
  }, [refresh])

  useEffect(() => {
    void refresh('first')
  }, [refresh])

  /* 运行中的任务由全局轮询（约 2.5 秒）实时刷新；有任务开始或结束时，历史列表也跟着静默刷新 */
  const activeIds = feed.active.map((t) => t.id).sort().join(',')
  const firstActive = useRef(true)
  useEffect(() => {
    if (firstActive.current) {
      firstActive.current = false
      return
    }
    const id = window.setTimeout(() => void refresh('silent'), 600)
    return () => window.clearTimeout(id)
  }, [activeIds, refresh])
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === 'visible') void refresh('silent')
    }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [refresh])
  /* 断线重连：静默退避重试；网络恢复时立刻试一次 */
  useEffect(() => {
    if (!offline) return
    const delay = Math.min(30000, 5000 * 2 ** Math.min(Math.max(0, retryRound - 1), 3))
    const id = window.setTimeout(() => {
      if (document.visibilityState === 'visible') void refresh('silent')
    }, delay)
    const onOnline = () => void refresh('silent')
    window.addEventListener('online', onOnline)
    return () => {
      window.clearTimeout(id)
      window.removeEventListener('online', onOnline)
    }
  }, [offline, retryRound, refresh])

  const hasMore = !legacy && total !== null && items.length < total
  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return
    setLoadingMore(true)
    const my = seq.current
    try {
      const out = await fetchPage(itemsRef.current.length, PAGE)
      if (my !== seq.current) return
      setItems((prev) => {
        const ids = new Set(prev.map((t) => t.id))
        return [...prev, ...cleanList(out?.items).filter((t) => !ids.has(t.id))]
      })
      if (out.total !== undefined) setTotal(out.total)
      setMoreErr('')
    } catch (e) {
      if (my === seq.current) setMoreErr(configFixOf(e).text)
    } finally {
      if (my === seq.current) setLoadingMore(false)
    }
  }, [fetchPage, hasMore, loadingMore])

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || !hasMore || loading || moreErr || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver((e) => e.some((x) => x.isIntersecting) && void loadMore(), {
      root: scrollRef.current,
      rootMargin: '600px 0px',
    })
    io.observe(el)
    return () => io.disconnect()
  }, [hasMore, loading, moreErr, loadMore, items.length])

  /* 滚动位置：切走再回来保持原位 */
  useLayoutEffect(() => {
    if (loading || !pendingScroll.current || !scrollRef.current) return
    scrollRef.current.scrollTop = pendingScroll.current
    pendingScroll.current = 0
  }, [loading])
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    let raf = 0
    const onScroll = () => {
      if (raf) return
      raf = requestAnimationFrame(() => {
        raf = 0
        writeJSON(sessionStorage, SCROLL_KEY, { filter, top: el.scrollTop })
      })
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [filter])

  /* ------------------------------------------------ 派生数据 */
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects])
  const liveMap = useMemo(() => new Map(feed.active.map((t) => [t.id, t])), [feed.active])
  /* 刚结束的任务：上一次渲染还在 feed.active、这一次不在了，记下结束时间，给结果卡判断「刚失败 / 刚完成」。
     放在渲染里（不是 effect）：同一次渲染里结果卡就可能挂载，effect 会晚一步 */
  const [endedAt] = useState(() => new Map<string, number>())
  const prevLiveIds = useRef<Set<string> | null>(null)
  useMemo(() => {
    const now = new Set(feed.active.map((t) => t.id))
    const prev = prevLiveIds.current
    if (prev) {
      const at = Date.now()
      for (const id of prev) if (!now.has(id)) endedAt.set(id, at)
    }
    prevLiveIds.current = now
  }, [feed.active, endedAt])
  const inProject = useCallback((t: Task) => !projectId || projectIdOf(t) === projectId, [projectId])

  const all = useMemo(() => {
    const seen = new Set<string>()
    const out: Task[] = []
    for (const t of [...feed.active, ...items.map((x) => liveMap.get(x.id) || x)]) {
      if (seen.has(t.id)) continue
      seen.add(t.id)
      out.push(t)
    }
    return out
  }, [feed.active, items, liveMap])

  /** 每条失败 / 取消的任务，后来有没有被重新提交过（同参数的更新任务，或本页点过重试） */
  const retriedBy = useMemo(() => {
    const byId = new Map(all.map((t) => [t.id, t]))
    const bySig = new Map<string, Task[]>()
    for (const t of all) {
      const k = sigOf(t)
      const arr = bySig.get(k) || []
      arr.push(t)
      bySig.set(k, arr)
    }
    const out = new Map<string, Task>()
    for (const t of all) {
      if (t.status !== 'failed' && t.status !== 'canceled') continue
      const direct = retried[t.id] ? byId.get(retried[t.id]) : undefined
      const created = parseServerDate(t.created_at)?.getTime() || 0
      const later = (bySig.get(sigOf(t)) || []).filter((x) => x.id !== t.id && (parseServerDate(x.created_at)?.getTime() || 0) > created)
      const newest = direct || later.sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))[0]
      if (newest) out.set(t.id, newest)
    }
    return out
  }, [all, retried])

  /* 一次出片的父 / 子 / ComfyUI 三条任务只显示父任务（父任务的阶段已包含子任务进度） */
  const live = useMemo(() => foldChildTasks(feed.active.filter(inProject)), [feed.active, inProject])
  const history = useMemo(
    () =>
      foldChildTasks(all).filter((t) => isTerminal(t.status) && !liveMap.has(t.id) && inProject(t) && (!legacy || !serverStatus || t.status === serverStatus)),
    [all, liveMap, inProject, legacy, serverStatus],
  )
  const failedOpen = useMemo(() => history.filter((t) => t.status === 'failed' && !retriedBy.has(t.id)), [history, retriedBy])
  const pinned = filter === 'all' ? failedOpen.slice(0, PINNED_FAILED) : []
  const pinnedIds = useMemo(() => new Set(pinned.map((t) => t.id)), [pinned])
  const rest = useMemo(() => history.filter((t) => !pinnedIds.has(t.id)), [history, pinnedIds])
  const groups = useMemo(() => groupTasks(rest), [rest])

  const latestAssets = useMemo(() => {
    const seen = new Set<string>()
    const ids = new Set<string>()
    for (const t of history) {
      if (t.task_type !== 'extract_assets') continue
      const pid = projectIdOf(t)
      if (seen.has(pid)) continue
      seen.add(pid)
      ids.add(t.id)
    }
    return ids
  }, [history])

  const tabCount = (k: Filter): number | null => {
    if (k === 'active') return live.length
    if (!counts) {
      if (legacy) {
        if (k === 'all') return null
        return all.filter((t) => t.status === k && inProject(t)).length
      }
      return null
    }
    return counts[k] ?? null
  }

  const projectOptions = useMemo<ChipOption[]>(() => {
    const used = new Set(all.map(projectIdOf).filter(Boolean))
    if (projectId) used.add(projectId)
    const opts: ChipOption[] = [{ value: '', label: '全部项目' }]
    for (const p of projects) opts.push({ value: p.id, label: p.deleted ? `${p.title}（已删除）` : p.title })
    for (const id of used) if (!projectMap.has(id)) opts.push({ value: id, label: '未知项目' })
    return opts
  }, [all, projects, projectMap, projectId])

  /* ------------------------------------------------ 操作 */
  const lock = (set: Dispatch<SetStateAction<Set<string>>>, id: string, on: boolean) =>
    set((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const retryAccepted = useCallback((previous: Task, task: Task, duplicate = false) => {
    setRetried((m) => ({ ...m, [previous.id]: task.id }))
    toast.ok(duplicate ? '同样的任务已经在运行了，没有重复提交' : `已重新提交「${taskName(previous)}」，进度显示在「进行中」`)
    void feed.reload(task)
    void currentRefresh.current?.('silent')
  }, [feed, toast])

  const onRetry = useCallback(
    async (t: Task) => {
      const key = `retry:${t.id}`
      if (lockRef.current.has(key)) return
      if (isPromptRetry(t)) {
        setPromptRetry(t)
        return
      }
      /* G2（11-25）：出图、出片、配音、云机这类花钱的任务，重试前先确认；写稿、拆分镜等不花钱的直接重试 */
      const confirm = retryConfirmOf(t, taskName(t))
      if (confirm && !(await ask.confirm({ ...confirm, danger: true }))) return
      if (lockRef.current.has(key)) return
      lockRef.current.add(key)
      lock(setRetrying, t.id, true)
      try {
        const out = await post<{ task: Task; duplicate?: boolean }>(`/tasks/${t.id}/retry`)
        retryAccepted(t, out.task, out.duplicate)
      } catch (e) {
        toast.err(`重试没有提交成功：${configFixOf(e).text}`)
      } finally {
        lockRef.current.delete(key)
        lock(setRetrying, t.id, false)
      }
    },
    [ask, retryAccepted, toast],
  )

  const onRetryGroup = useCallback(
    async (list: Task[]) => {
      const todo = list.filter((t) => !lockRef.current.has(`retry:${t.id}`))
      if (!todo.length) return
      /* G2：确认框里写明其中几个要花钱（出图、出片、配音、云机），有花钱的默认焦点落在「先不了」 */
      const yes = await ask.confirm({ ...retryAllConfirmOf(todo), danger: summarizeRetryCost(todo).costly > 0 })
      if (!yes) return
      for (const t of todo) {
        lockRef.current.add(`retry:${t.id}`)
        lock(setRetrying, t.id, true)
      }
      let okN = 0
      let dupN = 0
      let firstErr = ''
      for (const t of todo) {
        try {
          const out = await post<{ task: Task; duplicate?: boolean }>(`/tasks/${t.id}/retry`)
          setRetried((m) => ({ ...m, [t.id]: out.task.id }))
          void feed.reload(out.task)
          if (out.duplicate) dupN += 1
          else okN += 1
        } catch (e) {
          if (!firstErr) firstErr = configFixOf(e).text
        } finally {
          lockRef.current.delete(`retry:${t.id}`)
          lock(setRetrying, t.id, false)
        }
      }
      const failN = todo.length - okN - dupN
      if (failN) toast.err(`${okN} 个已重新提交，${dupN ? `${dupN} 个已在运行，` : ''}${failN} 个没提交成功：${firstErr}`)
      else toast.ok(`已重新提交 ${okN} 个任务${dupN ? `（${dupN} 个已经在运行，没有重复提交）` : ''}，进度显示在「进行中」`)
      void currentRefresh.current?.('silent')
    },
    [ask, feed, toast],
  )

  const onCancel = useCallback(
    async (t: Task) => {
      const key = `cancel:${t.id}`
      if (lockRef.current.has(key)) return
      const yes = await ask.confirm({
        title: `取消「${taskName(t)}」？`,
        body: '正在生成的这一步会被放弃；取消后可以在「已取消」里一键重试。',
        okText: '取消任务',
        cancelText: '继续运行',
        danger: true,
      })
      if (!yes) return
      lockRef.current.add(key)
      lock(setCanceling, t.id, true)
      try {
        await feed.cancel(t.id)
        toast.warn('任务已取消')
        void currentRefresh.current?.('silent')
      } catch (e) {
        toast.err(`取消失败：${configFixOf(e).text}`)
      } finally {
        lockRef.current.delete(key)
        lock(setCanceling, t.id, false)
      }
    },
    [ask, feed, toast],
  )

  const onCopy = useCallback(
    async (t: Task) => {
      const text = [
        `任务：${taskName(t)}`,
        projectIdOf(t) ? `项目：${projectMap.get(projectIdOf(t))?.title || projectIdOf(t)}` : '',
        `时间：${fullTime(t.finished_at || t.created_at)}`,
        `失败原因：${t.error || '（没有记录）'}`,
        `任务编号：${t.id}`,
      ]
        .filter(Boolean)
        .join('\n')
      if (await copyText(text)) toast.ok('失败原因已复制')
      else toast.err('复制失败：浏览器不允许访问剪贴板，请展开原始信息后手动复制')
    },
    [projectMap, toast],
  )

  /* 性能：ctx 只在依赖变化时换新对象，LiveCard / FailedCard 的 memo 才起作用 */
  const ctx = useMemo<RowCtx>(() => ({
    projects: projectMap,
    labels,
    retrying,
    canceling,
    retriedBy,
    latestAssets,
    onRetry: (t) => void onRetry(t),
    onRetryGroup: (list) => void onRetryGroup(list),
    onCancel: (t) => void onCancel(t),
    onCopy: (t) => void onCopy(t),
    onJump: (path) => nav(path),
    onProject: (pid) => setProjectId(pid),
    all: feed.active,
    endedAt,
  }), [projectMap, labels, retrying, canceling, retriedBy, latestAssets, onRetry, onRetryGroup, onCancel, onCopy, nav, feed.active, endedAt])

  const toggleGroup = (key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })

  /* ------------------------------------------------ 渲染 */
  const sub = live.length
    ? `${live.length} 个进行中${failedOpen.length ? ` · ${failedOpen.length} 个失败待处理` : ''}`
    : failedOpen.length
      ? `${failedOpen.length} 个失败待处理`
      : '没有进行中的任务'

  const rowsBlock = groups.length ? (
    <div className="tk-rows">
      {groups.map((g) => (
        <GroupRow key={g.key + g.tasks[0].id} g={g} ctx={ctx} open={expanded.has(g.key)} onToggle={() => toggleGroup(g.key)} />
      ))}
    </div>
  ) : null

  const moreBlock = (
    <div ref={sentinelRef} className="tk-more">
      {loadingMore ? (
        <span className="tk-more-text"><span className="sf-spin" />正在加载更多…</span>
      ) : hasMore && moreErr ? (
        <span className="tk-more-text" role="status">
          加载更多失败：{moreErr}
          <button className="sf-btn sm" onClick={() => { setMoreErr(''); void loadMore() }}>重新加载</button>
        </span>
      ) : hasMore ? (
        <button className="sf-btn sm" onClick={() => void loadMore()}>加载更多（还有 {(total || 0) - items.length} 条）</button>
      ) : history.length > 12 ? (
        <span className="tk-more-text">{legacy ? '只显示最近 100 条' : '已经到底了'}</span>
      ) : null}
    </div>
  )

  const goProjects = <button className="sf-btn primary" onClick={() => nav('/projects')}>去项目列表</button>

  const hasLiveCards = (filter === 'all' || filter === 'active') && live.length > 0
  let body: ReactNode
  if (loading && !items.length && !hasLiveCards) {
    body = (
      <div className="tk-list" aria-busy>
        {Array.from({ length: 6 }, (_, i) => <div key={i} className="tk-sk" />)}
      </div>
    )
  } else if (error && !items.length && !hasLiveCards) {
    body = (
      <Empty
        icon="!"
        title="任务记录读取失败"
        hint={`${error.replace(/[。.！!]+$/, '')}。${offline ? '正在自动重连，后端恢复后会自动刷新；' : ''}请确认后端在运行（没开就双击项目文件夹里的 _check_and_run.cmd），再点「重试」。`}
        action={<button className="sf-btn" onClick={() => void refresh('first')}><IconRefresh size={14} />重试</button>}
      />
    )
  } else if (filter === 'active') {
    body = live.length ? (
      <div className="tk-list">{live.map((t) => <LiveCard key={t.id} t={t} ctx={ctx} />)}</div>
    ) : (
      <Empty
        icon="○"
        title={projectId ? '这个项目当前没有进行中的任务' : '当前没有进行中的任务'}
        hint="在项目里点「生成」后，进度会实时显示在这里，不用手动刷新。"
        action={projectId ? <button className="sf-btn" onClick={() => setProjectId('')}>查看全部项目</button> : goProjects}
      />
    )
  } else if (filter === 'failed') {
    body = history.length ? (
      <>
        <div className="tk-list">{history.map((t) => <FailedCard key={t.id} t={t} ctx={ctx} />)}</div>
        {moreBlock}
      </>
    ) : (
      <Empty icon="✓" title="没有失败的任务" hint={projectId ? '这个项目下的任务都顺利完成了。' : '最近的任务都顺利完成了。'} action={<button className="sf-btn" onClick={() => setFilter('all')}>查看全部任务</button>} />
    )
  } else if (filter === 'succeeded' || filter === 'canceled') {
    body = history.length ? (
      <>
        {rowsBlock}
        {moreBlock}
      </>
    ) : (
      <Empty
        icon="○"
        title={filter === 'succeeded' ? '还没有完成的任务' : '没有取消过的任务'}
        hint={projectId ? '换一个项目看看，或查看全部项目。' : undefined}
        action={projectId ? <button className="sf-btn" onClick={() => setProjectId('')}>查看全部项目</button> : goProjects}
      />
    )
  } else if (!live.length && !history.length) {
    body = (
      <Empty
        icon="○"
        title={projectId ? '这个项目还没有任务记录' : '还没有任务记录'}
        hint="在项目里生成剧本、素材、分镜或视频后，每一步的进度和结果都会记在这里。"
        action={projectId ? <button className="sf-btn" onClick={() => setProjectId('')}>查看全部项目</button> : goProjects}
      />
    )
  } else {
    body = (
      <>
        <section className="tk-section">
          <div className="tk-section-head">
            进行中 <span className="tk-n">{live.length}</span>
            {/* 没有进行中的任务时只留一行说明，不再占一整块虚线框 */}
            {live.length ? null : <span className="tk-n">· 当前没有，新任务开始后会自动出现在这里</span>}
          </div>
          {live.length ? (
            <div className="tk-list">{live.map((t) => <LiveCard key={t.id} t={t} ctx={ctx} />)}</div>
          ) : null}
        </section>
        {pinned.length > 0 && (
          <section className="tk-section">
            <div className="tk-section-head">
              需要处理 <span className="tk-n">最近 {pinned.length} 个失败{counts && !projectId && counts.failed > pinned.length ? `（累计 ${counts.failed} 个）` : ''}</span>
              <span className="tk-n">· 可以直接重试，一直失败就点「复制原因」发给技术支持</span>
              <span className="tk-grow" />
              {(failedOpen.length > pinned.length || (counts?.failed || 0) > pinned.length) && (
                <button className="tk-link" onClick={() => setFilter('failed')}>查看全部失败</button>
              )}
            </div>
            <div className="tk-list">{pinned.map((t) => <FailedCard key={t.id} t={t} ctx={ctx} />)}</div>
          </section>
        )}
        {rowsBlock && (
          <section className="tk-section">
            <div className="tk-section-head">最近记录</div>
            {rowsBlock}
          </section>
        )}
        {moreBlock}
      </>
    )
  }

  return (
    <>
      <TopBar title="任务记录" sub={sub}>
        <span className={`tk-live${feed.active.length ? '' : ' idle'}`} title="运行中的任务约每 2.5 秒自动更新">
          <i />
          {feed.active.length ? '自动刷新中' : '空闲'}
        </span>
        <button className="sf-btn" onClick={() => { void feed.reload(); void refresh('manual') }} disabled={refreshing} title="立即刷新任务列表">
          {refreshing ? <span className="sf-spin" /> : <IconRefresh size={14} />}
          刷新
        </button>
      </TopBar>
      <div className="sf-scroll" ref={scrollRef}>
        <div className="sf-page tk-page">
          <div className="tk-toolbar">
            <div
              className="tk-seg"
              role="tablist"
              aria-label="按状态筛选"
              onKeyDown={(e) => {
                /* 打磨17（q1126z）：状态标签之间用 ← → / Home / End 切换，Tab 只停在选中的那个上 */
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
                e.preventDefault()
                const i = Math.max(0, FILTERS.findIndex((f) => f.key === filter))
                const n = FILTERS.length
                const j = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + n) % n
                setFilter(FILTERS[j].key)
                e.currentTarget.querySelectorAll<HTMLButtonElement>('button')[j]?.focus()
              }}
            >
              {FILTERS.map((f) => {
                const n = tabCount(f.key)
                return (
                  <button key={f.key} role="tab" aria-selected={filter === f.key} tabIndex={filter === f.key ? 0 : -1} className={filter === f.key ? 'on' : ''} onClick={() => setFilter(f.key)}>
                    {f.label}
                    {n !== null && n > 0 ? <span className={`tk-n${f.key === 'failed' ? ' err' : ''}`}>{n}</span> : null}
                  </button>
                )
              })}
            </div>
            <ChipSelect
              className="tk-project-select"
              dark
              value={projectId}
              options={projectOptions}
              onChange={setProjectId}
              title="按项目筛选"
              menuWidth={280}
              menuMaxHeight={360}
            />
            <span className="tk-grow" />
            {offline ? (
              <span className="tk-more-text" role="status">连接中断，正在自动重连…{items.length ? '（下面是上次的结果）' : ''}</span>
            ) : error && items.length ? <span className="tk-more-text">刷新失败，显示的是上次的结果</span> : null}
          </div>
          {body}
        </div>
      </div>
      {promptRetry && <PromptRetryDialog
        task={promptRetry}
        textModel=""
        beforeSubmit={async () => ''}
        onClose={() => setPromptRetry(null)}
        onSubmitted={(task, _count, duplicate) => {
          setPromptRetry(null)
          retryAccepted(promptRetry, task, duplicate)
        }}
      />}
    </>
  )
}
