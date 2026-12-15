/* 生成过程面板：AI 写内容 / 出片时，实时显示正在写什么、进行到哪一步。

   一个组件管所有「等 AI」的地方（写故事稿、剧本分析、拆分镜、写提示词、AI 调整、画布文本节点、一键成片、出片）：
   - 顶行：状态点 + 标题 + 当前阶段 + 已用时间 + 预计剩余；
   - 步骤条：正在分析剧本 → 正在拆分镜头 → …（✓ 已完成、● 进行中、○ 未开始）；
   - 进度条：给了 percent 就按数走，没给就是来回走的不确定条（不会停在 0%）；
   - 正文：边生成边显示（打字机效果），自动滚到底；用户往上翻就不再强拉；
   - 思考：只显示「正在构思…（思考过程不显示）」，不露出内容；
   - 逐条出现的卡片：分镜 / 片段 / 人物，写完一条出一条；
   - 中间预览帧（出片）；
   - 按钮：停止（已写好的部分留着）、复制、采用已写部分、重试。
   界面状态全部由调用方传入，组件本身不发请求；配套的数据来源见 lib/generationStream.ts。 */

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useJustBecame } from '../lib/useJustBecame'
import type { GenItem, GenStatus, GenStep } from '../lib/generationStream'
import './GenerationProgress.css'

export type GenerationProgressProps = {
  /** 「AI 正在写故事稿」 */
  title?: string
  status: GenStatus
  steps?: GenStep[]
  /** 当前阶段一句话（后端 stage）：「正在拆镜 第 3/12 段 · 预计约 60 秒」「高采样 5/8 步」 */
  stage?: string
  /** 阶段文字的完整原文（悬停提示）；不传就用 stage */
  stageTitle?: string
  /** 已写出的正文（已去掉思考内容） */
  text?: string
  thinking?: boolean
  /** 0–100；不传 / null = 不确定进度条 */
  percent?: number | null
  /** 不显示进度条（纯文字流时） */
  hideBar?: boolean
  /** 「预计还要约 2 分钟」 */
  eta?: string
  /** 开始时间（毫秒），显示「已用 1 分 05 秒」 */
  startedAt?: number | null
  error?: string | null
  /** 重试 / 修正时的说明 */
  attemptLabel?: string
  items?: GenItem[]
  itemsTitle?: string
  renderItem?: (item: GenItem, index: number) => ReactNode
  /** 输出是 JSON 时不显示原文，只显示卡片 */
  hideText?: boolean
  /** 还没出字时的提示 */
  placeholder?: string
  /** 中间预览帧地址（出片） */
  previewUrl?: string | null
  previewCaption?: string
  onStop?: () => void
  /** 停止按钮文字，默认「停止」 */
  stopLabel?: string
  onRetry?: () => void
  /** 采用已写好的部分（只给散文类：故事稿、剧本正文） */
  onAdopt?: (text: string) => void
  adoptLabel?: string
  /** 显示「复制」按钮，默认有正文就显示 */
  copyable?: boolean
  /** 「丢弃」按钮（不在生成时显示），例如丢掉上次没写完的故事稿 */
  onDiscard?: () => void
  discardLabel?: string
  /** 已停止时的那行说明，默认「已停止，上面是停止前写好的部分（还没有保存）」 */
  stoppedNote?: string
  compact?: boolean
  /** 正文区最大高度（px），默认 260 */
  maxTextHeight?: number
  className?: string
}

const STATUS_TEXT: Record<GenStatus, string> = {
  idle: '准备开始',
  running: '生成中',
  done: '已完成',
  stopped: '已停止',
  error: '没有完成',
}

const STEP_MARK: Record<GenStep['state'], string> = {
  todo: '○',
  doing: '●',
  done: '✓',
  error: '!',
  skipped: '–',
}

function pad(n: number) {
  return n < 10 ? `0${n}` : String(n)
}

/** 「45 秒」「1 分 05 秒」「1 小时 02 分」 */
export function elapsedText(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分 ${pad(sec % 60)} 秒`
  return `${Math.floor(min / 60)} 小时 ${pad(min % 60)} 分`
}

export function ElapsedClock({ since, running }: { since: number; running: boolean }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [running])
  return <span className="sf-genp-elapsed">已用 {elapsedText(now - since)}</span>
}

function StepBar({ steps }: { steps: GenStep[] }) {
  return (
    <ol className="sf-genp-steps" aria-label="生成步骤">
      {steps.map((step) => (
        <li
          key={step.key}
          className={`sf-genp-step is-${step.state}`}
          aria-current={step.state === 'doing' ? 'step' : undefined}
          /* 文字长了会省略号截断，完整内容放悬停提示 */
          title={(step as GenStep & { title?: string }).title || [step.label, step.detail].filter(Boolean).join(' ')}
        >
          <span className="sf-genp-step-mark" aria-hidden="true">{STEP_MARK[step.state]}</span>
          <span className="sf-genp-step-label">{step.label}</span>
          {step.detail ? <span className="sf-genp-step-detail">{step.detail}</span> : null}
        </li>
      ))}
    </ol>
  )
}

function itemTitle(item: GenItem, index: number): string {
  const v = item.title ?? item.name ?? item.label
  if (typeof v === 'string' && v.trim()) return v.trim()
  const no = item.index ?? item.no
  return `第 ${typeof no === 'number' || typeof no === 'string' ? no : index + 1} 条`
}

function itemBody(item: GenItem): string {
  for (const key of ['body', 'text', 'content', 'description', 'synopsis', 'prompt', 'video_prompt']) {
    const v = item[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

function DefaultItem({ item, index }: { item: GenItem; index: number }) {
  const body = itemBody(item)
  return (
    <>
      <div className="sf-genp-item-t">{itemTitle(item, index)}</div>
      {body ? <div className="sf-genp-item-b">{body.length > 160 ? `${body.slice(0, 160)}…` : body}</div> : null}
    </>
  )
}

/** 正文区：新字进来时滚到底；用户往上翻了就不强拉，直到他自己翻回底部。 */
function StreamText({ text, running, maxHeight, placeholder, thinking }: {
  text: string
  running: boolean
  maxHeight: number
  placeholder: string
  thinking: boolean
}) {
  const box = useRef<HTMLDivElement | null>(null)
  const stick = useRef(true)
  useEffect(() => {
    const el = box.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text])
  return (
    <div
      ref={box}
      className="sf-genp-text"
      style={{ maxHeight }}
      onScroll={(e) => {
        const el = e.currentTarget
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
      }}
      aria-live="polite"
    >
      {text ? (
        <>
          {text}
          {running ? <span className="sf-genp-caret" aria-hidden="true" /> : null}
        </>
      ) : (
        <span className="sf-genp-placeholder">{running && thinking ? '正在构思…（思考过程不显示）' : placeholder}</span>
      )}
    </div>
  )
}

export default function GenerationProgress(props: GenerationProgressProps) {
  const {
    title = 'AI 正在生成',
    status,
    steps = [],
    stage,
    stageTitle,
    text = '',
    thinking = false,
    percent,
    hideBar = false,
    eta,
    startedAt,
    error,
    attemptLabel,
    items = [],
    itemsTitle = '已写好',
    renderItem,
    hideText = false,
    placeholder = '马上开始，写出来的内容会实时显示在这里',
    previewUrl,
    previewCaption = '中间预览（低清，仅看构图）',
    onStop,
    stopLabel = '停止',
    onRetry,
    onAdopt,
    adoptLabel = '采用已写部分',
    copyable,
    onDiscard,
    discardLabel = '丢弃',
    stoppedNote,
    compact = false,
    maxTextHeight = 260,
    className = '',
  } = props
  /* 打磨17：复制失败时也说一声（原来点了没反应） */
  const [copied, setCopied] = useState<'' | 'ok' | 'fail'>('')
  /* 镜头列表：新写出来的自动滚到最下面；用户自己往上翻时不强行拉回 */
  const itemsBox = useRef<HTMLOListElement | null>(null)
  const itemsStick = useRef(true)
  useEffect(() => {
    const el = itemsBox.current
    if (el && itemsStick.current) el.scrollTop = el.scrollHeight
  }, [items.length])
  const running = status === 'running'
  /* 只在「刚变成」失败 / 完成的那一刻抖一下 / 弹一下，打开时就已失败的不播 */
  const justFailed = useJustBecame<GenStatus>(status, 'error')
  const justDone = useJustBecame<GenStatus>(status, 'done')
  const hasText = !!text.trim()
  const showCopy = (copyable ?? true) && hasText && !running
  const pct = typeof percent === 'number' && Number.isFinite(percent) ? Math.max(0, Math.min(100, Math.round(percent))) : null

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setCopied('ok')
      window.setTimeout(() => setCopied(''), 1500)
    } catch {
      setCopied('fail')
      window.setTimeout(() => setCopied(''), 2500)
    }
  }

  return (
    <section
      className={`sf-genp is-${status}${justFailed ? ' sf-just-failed' : ''}${justDone ? ' sf-just-done' : ''}${compact ? ' is-compact' : ''}${className ? ` ${className}` : ''}`}
      role="status"
      aria-busy={running}
      aria-label={title}
    >
      <header className="sf-genp-head">
        <span className="sf-genp-dot" aria-hidden="true" />
        <span className="sf-genp-title">{title}</span>
        <span className="sf-genp-status">{STATUS_TEXT[status]}</span>
        {attemptLabel ? <span className="sf-genp-attempt" title={attemptLabel}>{attemptLabel}</span> : null}
        <span className="sf-genp-meta">
          {startedAt ? <ElapsedClock since={startedAt} running={running} /> : null}
          {running && eta ? <span className="sf-genp-eta">{eta}</span> : null}
          {pct !== null && !hideBar ? <span className="sf-genp-pct">{pct}%</span> : null}
        </span>
      </header>

      {steps.length ? <StepBar steps={steps} /> : null}

      {stage && running ? <div className="sf-genp-stage" title={stageTitle || stage}>{stage}</div> : null}

      {!hideBar && (running || pct !== null) ? (
        <div
          className={`sf-genp-bar${pct === null ? ' is-indeterminate' : ''}`}
          role="progressbar"
          aria-label={title}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct ?? undefined}
        >
          <i
            className={pct === null ? undefined : `sf-m-fill${running ? ' is-striped' : ''}`}
            style={pct === null ? undefined : { width: '100%', transform: `translateX(${Math.max(2, pct) - 100}%)` }}
          />
        </div>
      ) : null}

      {previewUrl ? (
        <figure className="sf-genp-preview">
          <img src={previewUrl} alt="生成中的预览画面" />
          <figcaption>{previewCaption}</figcaption>
        </figure>
      ) : null}

      {items.length ? (
        <div className="sf-genp-items">
          <div className="sf-genp-items-t">{itemsTitle} · {items.length}</div>
          <ol
            ref={itemsBox}
            onScroll={(e) => {
              const el = e.currentTarget
              itemsStick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40
            }}
          >
            {items.map((item, index) => (
              <li key={index} className="sf-genp-item">
                {renderItem ? renderItem(item, index) : <DefaultItem item={item} index={index} />}
              </li>
            ))}
          </ol>
        </div>
      ) : null}

      {!hideText && (running || hasText) ? (
        <StreamText text={text} running={running} maxHeight={maxTextHeight} placeholder={placeholder} thinking={thinking} />
      ) : null}

      {running && thinking && hasText ? <div className="sf-genp-thinking">正在构思…（思考过程不显示）</div> : null}

      {status === 'stopped' ? (
        <div className="sf-genp-note">{stoppedNote || (hasText || items.length ? '已停止，上面是停止前写好的部分（还没有保存）' : '已停止，还没有写出内容')}</div>
      ) : null}
      {status === 'error' ? (
        <div className="sf-genp-error">
          {error || '生成失败了，请重试'}
          {hasText || items.length ? '；已写好的部分保留在上面' : ''}
        </div>
      ) : null}

      {(running && onStop) || (!running && (onRetry || (onAdopt && hasText) || showCopy || onDiscard)) ? (
        <footer className="sf-genp-actions">
          {running && onStop ? (
            <button type="button" className="sf-genp-btn" onClick={onStop}>{stopLabel}</button>
          ) : null}
          {!running && showCopy ? (
            <button type="button" className="sf-genp-btn" onClick={() => void copy()}>{copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败，请手动选中复制' : '复制'}</button>
          ) : null}
          {!running && onAdopt && hasText ? (
            <button type="button" className="sf-genp-btn primary" onClick={() => onAdopt(text)}>{adoptLabel}</button>
          ) : null}
          {!running && onRetry && status !== 'done' ? (
            <button type="button" className="sf-genp-btn" onClick={onRetry}>重试</button>
          ) : null}
          {!running && onDiscard ? (
            <button type="button" className="sf-genp-btn" onClick={onDiscard}>{discardLabel}</button>
          ) : null}
        </footer>
      ) : null}
    </section>
  )
}
