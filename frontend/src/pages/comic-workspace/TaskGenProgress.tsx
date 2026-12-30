/* 后台文本任务（剧本分析、拆分镜、写提示词、一键成片）的生成过程：
   步骤条 + 当前阶段 + 已用时间 + 这一步预计耗时 + 停止。
   数据来自任务本身（stage / progress / started_at）；后端有生成看板时（GET /tasks/{id}/stream，q1125b）
   再叠上看板内容：拆分镜逐镜出现、官方英文稿边写边显示。订阅不到（接口不存在 / 没开看板 / 出错）就退回只看任务状态。
   切走页面再回来，任务还在跑就照样接着显示（任务在后端跑，页面只是读状态）。 */

import GenerationProgress from '../../components/GenerationProgress'
import { stepsForTask, type GenItem, type GenStep } from '../../lib/generationStream'
import { useContext } from 'react'
import { TaskFeedContext } from '../../lib/useTasks'
import type { Task } from '../../lib/types'
import { useTaskLiveBoard } from './useTaskLiveBoard'

const ITEM_TITLE_KEYS = ['title', 'name', 'label', 'shot_title'] as const
const ITEM_BODY_KEYS = ['description', 'visual', 'content', 'action', 'scene', 'picture', 'prompt', 'video_prompt', 'text', 'dialogue', 'narration'] as const

function firstText(item: GenItem, keys: readonly string[]): string {
  for (const key of keys) {
    const value = item[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return ''
}

/** 拆镜看板里的一条镜头 */
function ShotItem({ item, index }: { item: GenItem; index: number }) {
  const no = item.index ?? item.no ?? item.shot_no ?? item.shot_index
  const label = firstText(item, ITEM_TITLE_KEYS)
  const body = firstText(item, ITEM_BODY_KEYS)
  const sec = Number(item.duration_sec ?? item.duration)
  return (
    <>
      <div className="sf-genp-item-t">
        镜头 {typeof no === 'number' || typeof no === 'string' ? no : index + 1}
        {label ? ` · ${label}` : ''}
        {Number.isFinite(sec) && sec > 0 ? ` · ${sec} 秒` : ''}
      </div>
      {body ? <div className="sf-genp-item-b">{body.length > 120 ? `${body.slice(0, 120)}…` : body}</div> : null}
    </>
  )
}

/** 正文是 JSON（拆镜时模型输出的原始数组）就不显示原文，只显示逐条卡片 */
/* 11-25 23:40：原来只看开头是不是 { / [，重试后流式文本从 JSON 中间接上（开头是「人写实。…","video_prompt":…」）
   就漏给了用户。改成任意位置出现 JSON 特征都算。 */
function looksLikeJson(text: string): boolean {
  return /^\s*(```(json)?\s*)?[[{]/.test(text) || /"[\w-]+"\s*:\s*["\[{\d tfn]|","|\{"|\[\{/.test(text)
}

/* 拆镜重试的阶段文字里带着内部校验原话（「重试：赵宣素的台词遗漏或改写：贫道…」），胶囊和阶段行只显示「重试中」，
   完整原文留在鼠标悬停提示里（后端改成短句后这里什么也不做）。 */
function shortRetry(text: string | undefined): string | undefined {
  if (!text) return text
  const cut = text.replace(/[，,；;：:\s]*重试[：:].*$/, '（重试中，正在补拆）')
  return cut.length > 40 ? cut.slice(0, 38) + '…' : cut
}

/* 拆镜 / 一键成片：上面「已写好的镜头」列表就是给人看的内容，下面不再放模型原文 */
const ITEM_TASKS = new Set(['generate_storyboard', 'auto_episode'])

/** 后端 text_wait_stage 的写法是「正在分析剧本 · 预计约 30 秒」/「… · 比预计慢，请稍候」：拆成阶段和预计两半 */
function splitStageEta(stage: string | null | undefined): { stage: string; eta: string } {
  const text = String(stage || '').trim()
  const m = text.match(/\s*·\s*(预计约\s*\d+\s*(?:秒|分钟)|比预计慢，请稍候)\s*$/)
  if (!m || m.index === undefined) return { stage: text, eta: '' }
  return { stage: text.slice(0, m.index).trim(), eta: m[1] }
}

/* 11-25 打磨13：步骤胶囊「拆分镜 正在拆镜 1/5，重试：……」又长又重复，会冲出进度框。
   - 阶段文字开头的「正在拆镜」和步骤名「拆分镜」说的是一回事：只留步骤名；
   - 顶部角标已经写了「第 1/5 段」时，胶囊和阶段文字里的「1/5」收掉，只留一处；
   - 收完和下面那行阶段文字一样，胶囊里就不再写一遍。
   完整原文放在鼠标悬停提示里（GenerationProgress 读 step.title / stageTitle）。
   后端以后改成短人话也照样能用：这里只删重复，不删信息。 */
const FRACTION_RE = /(?:第\s*)?(\d+)\s*\/\s*(\d+)\s*(?:段|镜|步|组)?/g

function fractionsOf(text: string): Set<string> {
  const out = new Set<string>()
  for (const m of String(text || '').matchAll(FRACTION_RE)) out.add(`${m[1]}/${m[2]}`)
  return out
}

function trimSeparators(text: string): string {
  return text.replace(/^[\s，,、·：:;；]+|[\s，,、·：:;；]+$/g, '').replace(/([，,、·])\s*[，,、·]+/g, '$1').replace(/\s+([，,、·：:；;])/g, '$1').replace(/\s{2,}/g, ' ')
}

/** 去掉和角标重复的「1/5」 */
function dropSharedFraction(text: string, badge: string): string {
  const shared = fractionsOf(badge)
  if (!shared.size || !text) return text
  return trimSeparators(
    text.replace(FRACTION_RE, (all, a: string, b: string) => (shared.has(`${a}/${b}`) ? '' : all)),
  )
}

/** 去掉开头和步骤名重复的说法：「拆分镜」+「正在拆镜 1/5」→「1/5」 */
function dropRepeatedLabel(detail: string, label: string): string {
  let text = detail.trim()
  const name = label.replace(/^正在/, '').trim()
  if (!name) return text
  if (text.startsWith(label)) text = text.slice(label.length)
  else if (text.startsWith(name)) text = text.slice(name.length)
  else {
    const m = text.match(/^(?:正在)?([\u4e00-\u9fa5]{2,4})/)
    if (m && [...m[1]].every((ch) => name.includes(ch))) text = text.slice(m[0].length)
  }
  return trimSeparators(text)
}

type StepWithTitle = GenStep & { title?: string }

function tidySteps(steps: GenStep[] | undefined, badge: string, stage: string): StepWithTitle[] | undefined {
  if (!steps) return steps
  return steps.map((step) => {
    if (!step.detail) return step
    const full = `${step.label} ${step.detail}`.trim()
    let detail = dropSharedFraction(dropRepeatedLabel(step.detail, step.label), badge)
    /* 和阶段文字那一行说的一样：胶囊里只留步骤名 */
    if (detail && stage && step.state === 'doing' && stage.includes(detail)) detail = ''
    return { ...step, detail: detail || undefined, title: full }
  })
}

function taskIsQueued(task: Pick<Task, 'status'>): boolean {
  return task.status === 'pending' || task.status === 'queued'
}

export default function TaskGenProgress({
  task: taskProp,
  title,
  fallbackStage,
  onStop,
  stopping = false,
  compact = false,
  className,
}: {
  task: Task
  title: string
  /** 任务还没报阶段时的说明 */
  fallbackStage: string
  onStop?: () => void
  stopping?: boolean
  compact?: boolean
  className?: string
}) {
  /* 11-26：调用方给的 task 可能是旧的（工作台的 liveTasks 只在任务列表的「签名」变了才更新，不含 stage / progress），
     进度框会落后（用户：这里写 9/18 集，铃铛里已经 13/18）。按 id 从全局任务轮询里取最新的一份；取不到就用传进来的。 */
  const feed = useContext(TaskFeedContext)
  const task = feed?.tasks.find((item) => item.id === taskProp.id) ?? taskProp
  const analysis = task.task_type === 'analyze_script'
  const { stage, eta } = splitStageEta(task.stage)
  const started = Date.parse(task.started_at || task.created_at || '')
  const pct = Number(task.progress)
  const steps = stepsForTask(task) || undefined
  const ended = task.status === 'succeeded' || task.status === 'failed' || task.status === 'canceled'
  const board = useTaskLiveBoard(task.id, (analysis || !taskIsQueued(task)) && !ended && !stopping, analysis)
  // 实时输出可能比任务轮询先到。已开始的分析在分块、换集之间也会短暂回到 pending。
  const queued = taskIsQueued(task) && !(analysis && (board.live || task.started_at))
  const boardSteps = board.live && board.steps.length ? board.steps : undefined
  const active = analysis && boardSteps?.find((step) => step.state === 'doing')
  const liveStage = active && (
    active.key === 'read' ? `正在通读原文 ${active.detail || ''}`
      : active.key === 'script' ? `正在写${active.detail || '分集'}剧本`
      : fallbackStage
  )
  const showText = analysis ? !queued && !stopping && !board.items.length
    : board.live && !!board.text.trim() && !looksLikeJson(board.text)
      && !(ITEM_TASKS.has(String(task.task_type || '')) && board.items.length > 0)
  const badge = board.live && (!active || active.detail !== board.attemptLabel) ? board.attemptLabel : ''
  const accepted = analysis && board.thinking ? '模型已接收' : ''
  const rawStage = stopping ? '正在停止…' : queued ? '排队中，马上开始' : liveStage || stage || fallbackStage
  const shownStage = analysis ? rawStage : shortRetry(dropSharedFraction(rawStage, badge) || rawStage) || rawStage
  const shownSteps = queued ? undefined : tidySteps(boardSteps || steps, badge, shownStage)
    ?.map((step) => (step.detail ? { ...step, detail: shortRetry(step.detail) } : step))
  return (
    <GenerationProgress
      /* 打磨16：排队中按全站规则用提醒橙（样式 .sf-genp.is-queued 在 comic-workspace-dark.css） */
      className={[className, queued ? 'is-queued' : ''].filter(Boolean).join(' ') || undefined}
      compact={compact}
      title={title}
      status="running"
      steps={shownSteps}
      text={showText ? board.text : undefined}
      thinking={board.live && board.thinking}
      items={board.live ? board.items : undefined}
      itemsTitle={analysis ? '分析预览' : '已写好的镜头'}
      renderItem={(item, index) => analysis ? (
        <>
          <div className="sf-genp-item-t">{String(item.title)}</div>
          {item.body ? <div className="sf-genp-item-b">{String(item.body)}</div> : null}
        </>
      ) : <ShotItem item={item} index={index} />}
      attemptLabel={badge || accepted || (analysis && board.text ? `本段 ${board.text.length} 字` : undefined)}
      placeholder={analysis ? '等待模型返回，分析内容会显示在这里…' : undefined}
      maxTextHeight={compact ? 140 : analysis ? 340 : 220}
      stage={shownStage}
      stageTitle={rawStage}
      eta={queued || !eta ? undefined : eta.startsWith('比预计慢') ? eta : `这一步${eta}`}
      /* 0% 看着像卡死：没有真实进度时用来回走的不确定条 */
      percent={queued || !(pct > 0) ? null : pct}
      startedAt={Number.isFinite(started) ? started : null}
      hideText={!showText}
      copyable={false}
      onStop={stopping ? undefined : onStop}
    />
  )
}
