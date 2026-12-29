import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { get, mediaUrl, post, thumbUrl } from '../lib/api'
import { useAsk } from '../lib/store'
import './ClipJunction.css'
import './ClipJunctionVerify.css'
import './ClipJunctionHints.css'

/* 上下镜衔接标记：时间轴两个片段之间的小圆点。
   绿 = 台账一致且抽帧核验通过；黄 = 有提醒 / 光线跳变 / 未核验；红 = 有冲突 / 首帧没接上 / 衔接可能失效；灰 = 还没有分镜结构。
   数据来自 GET /projects/:id/episodes/:eid/junctions（纯代码比对，不调模型）。
   抽帧核验：出片后后端自动排队；这里发现「未核验」也会自动补一次（POST …/junctions/verify，只抽帧比对，不花钱）。
   AI 复核：只在用户点「让 AI 复核」时调用（会产生一次看图模型调用）。 */

export type JunctionKind = 'continuous' | 'cut' | 'scene_change' | 'time_jump'

export interface JunctionConflict {
  rule: string
  severity: 'error' | 'warn' | 'info'
  label: string
  subject: string
  previous: string
  current: string
  suggestion: string
  fuzzy?: boolean
}

export interface JunctionReviewConflict {
  field: string
  subject: string
  previous: string
  current: string
  severity: 'error' | 'warn'
  suggestion: string
}

export interface JunctionReview {
  status: 'ok' | 'conflicts' | 'error'
  summary: string
  conflicts: JunctionReviewConflict[]
  model_label?: string
  checked_at?: string
}

export interface JunctionVerify {
  status: 'passed' | 'warn' | 'failed' | 'unavailable' | 'error' | 'unverified' | 'skipped'
  message: string
  method?: 'code' | 'rule'
  kind?: JunctionKind
  checked_at?: string
  prev_frame_url?: string
  cur_frame_url?: string
  metrics?: { hash?: number; hist?: number; luma?: number; cast?: number; dark?: boolean }
  review?: JunctionReview
}

export interface Junction {
  clip_id: string
  previous_clip_id: string
  kind: JunctionKind
  kind_label: string
  source: 'manual' | 'declared' | 'inferred'
  reason: string
  status: 'green' | 'yellow' | 'red' | 'gray'
  status_text: string
  strategy: { label: string; summary: string; inherit: string[] }
  conflicts: JunctionConflict[]
  notes: string[]
  invalidation: { status: string; message: string }
  signature: string
  acked: boolean
  override: string
  previous_tail: string
  verify?: JunctionVerify | null
  /* 拿不准（只靠缺省规则猜的）：标黄，生成提示词后会重新判断；旧后端没有这些字段 */
  uncertain?: boolean
  uncertain_reason?: string
  /* 分镜写了「连续」但出片规则判定不接时，建议改成的衔接类型 */
  suggest_kind?: JunctionKind | ''
  /* p12 长链拆分 C：用户在这里设了断点（本段不接上一段尾帧，「连续生成」到这里停）；旧后端没有这个字段 */
  breakpoint?: boolean
  /* 出片时真会接上一段尾帧（衔接类型 + 首帧设置）；旧后端没有这个字段 */
  follows_previous?: boolean | null
  /* 前段重出时会标记本段成片过期，同场换机位也可能受影响。 */
  invalidated_by_previous?: boolean
}

type JunctionAction = 'set_kind' | 'ignore' | 'clear' | 'set_break' | 'clear_break'

interface ReviewAvailability {
  available: boolean
  reason: string
  model_label?: string
}

const KIND_ICON: Record<JunctionKind, string> = {
  continuous: '⇢',
  cut: '⧉',
  scene_change: '⤳',
  time_jump: '⏱',
}

/* 11-26：原生 <select> 换成弹窗里的一排选项按钮（用户：样式得优化）。short 是按钮上的字，label / hint 放悬停说明 */
const KIND_OPTIONS: Array<{ value: JunctionKind | ''; label: string; short: string; hint: string }> = [
  { value: '', label: '自动判断', short: '自动', hint: '按分镜和场景自动判断（下面写着现在判成了什么）' },
  { value: 'continuous', label: '同机位连续（接上一镜尾帧）', short: '同机位连续', hint: '本段开头接上一段最后一帧，要等上一段出完' },
  { value: 'cut', label: '同场切镜（只继承状态）', short: '同场切镜', hint: '同一场戏换个机位：不接尾帧，人物位置、造型、道具状态保持一致' },
  { value: 'scene_change', label: '换场', short: '换场', hint: '换到别的场景：重新建立开场，只继承造型、伤势等' },
  { value: 'time_jump', label: '时间跳跃', short: '时间跳跃', hint: '同一地点但时间跳了（如几天后）：重新建立开场' },
]

const SOURCE_LABEL = { manual: '手动指定', declared: '分镜声明', inferred: '自动推断' }

const VERIFY_LABEL: Record<JunctionVerify['status'], string> = {
  passed: '抽帧核验通过',
  warn: '抽帧核验：有提醒',
  failed: '抽帧核验：没接上',
  unavailable: '无法抽帧核验',
  error: '抽帧核验出错',
  unverified: '还没核验',
  skipped: '不需要核验',
}

const REVIEW_LABEL: Record<JunctionReview['status'], string> = {
  ok: 'AI 复核：没有发现穿帮',
  conflicts: 'AI 复核：发现可能穿帮',
  error: 'AI 复核没完成',
}

function pct(value: number | undefined) {
  return typeof value === 'number' ? `${Math.round(value * 100)}%` : '—'
}

function timeText(iso: string | undefined) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  return date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

/* 11-26 打磨16：报错给人看。后端回英文（Not Found / Failed to fetch）时换成能照着做的一句中文 */
function humanError(exc: unknown, fallback: string) {
  const msg = (exc as Error)?.message || ''
  if (/[\u4e00-\u9fff]/.test(msg)) return msg
  if (/not found|404/i.test(msg)) return `${fallback}：后端还没有这个功能，重启后端（双击 _check_and_run.cmd）后再试`
  if (/fetch|network/i.test(msg)) return `${fallback}：连不上后端，确认后端在运行后重试`
  return `${fallback}，请重试`
}

const availabilityCache = new Map<string, Promise<ReviewAvailability>>()
function reviewAvailability(projectId: string) {
  let pending = availabilityCache.get(projectId)
  if (!pending) {
    pending = get<ReviewAvailability>(`/projects/${projectId}/junction/review-availability`)
      .catch(() => ({ available: false, reason: '后端还没有 AI 复核接口，重启后端后可用' }))
    availabilityCache.set(projectId, pending)
  }
  return pending
}

export default function ClipJunction({
  junction,
  projectId,
  currentVideo,
  onChanged,
  onRerender,
}: {
  junction: Junction
  projectId: string
  /* 本片段当前成片（没有抽好的首帧时用于并排看首帧） */
  currentVideo?: string | null
  onChanged: () => void
  /* 「用上一镜尾帧作首帧重出」：先改成同机位连续，再走工作台原有的重出确认框 */
  onRerender: () => void
}) {
  const ask = useAsk()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<'' | 'act' | 'verify' | 'review'>('')
  const [error, setError] = useState('')
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [avail, setAvail] = useState<ReviewAvailability | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return
    const place = () => {
      const r = btnRef.current!.getBoundingClientRect()
      const width = 360
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, r.left + r.width / 2 - width / 2))
      const height = popRef.current?.offsetHeight || 360
      const above = r.top - height - 10
      setPos({ left, top: above > 8 ? above : Math.max(8, Math.min(r.bottom + 10, window.innerHeight - height - 8)) })
    }
    place()
    window.addEventListener('resize', place)
    window.addEventListener('scroll', place, true)
    return () => {
      window.removeEventListener('resize', place)
      window.removeEventListener('scroll', place, true)
    }
  }, [open, junction.verify?.status, junction.verify?.review?.status])

  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (popRef.current?.contains(target) || btnRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      setOpen(false)
      /* 11-26 打磨16：按 Esc 关掉后焦点回到圆点，键盘用户不用从页面最上面重新 Tab */
      btnRef.current?.focus()
    }
    /* 弹窗挂在 body 末尾：打开后把焦点放进去，Tab 才走得到里面的按钮 */
    const focusFrame = window.requestAnimationFrame(() => {
      const pop = popRef.current
      if (pop && !pop.contains(document.activeElement)) pop.focus({ preventScroll: true })
    })
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      window.cancelAnimationFrame(focusFrame)
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const verify = junction.verify || null
  useEffect(() => {
    if (!open || !verify || avail) return
    let canceled = false
    void reviewAvailability(projectId).then((out) => { if (!canceled) setAvail(out) })
    return () => { canceled = true }
  }, [open, verify, avail, projectId])

  async function act(body: { action: JunctionAction; kind?: string; signature?: string }) {
    setBusy('act')
    setError('')
    try {
      await post(`/projects/${projectId}/clips/${junction.clip_id}/junction`, body)
      onChanged()
      return true
    } catch (exc) {
      setError(humanError(exc, '保存失败'))
      return false
    } finally {
      setBusy('')
    }
  }

  async function reverify() {
    setBusy('verify')
    setError('')
    try {
      await post(`/projects/${projectId}/clips/${junction.clip_id}/junction/verify`, { force: true })
      onChanged()
    } catch (exc) {
      setError(humanError(exc, '核验失败'))
    } finally {
      setBusy('')
    }
  }

  async function review() {
    if (!(await ask.confirm({
      title: '让 AI 复核这处衔接？',
      body: '会把两帧画面和台账发给看图模型做一次判断，会产生一次模型调用费用。',
      okText: '继续复核',
      cancelText: '先不了',
    }))) return
    setBusy('review')
    setError('')
    try {
      await post(`/projects/${projectId}/clips/${junction.clip_id}/junction/review`)
      onChanged()
    } catch (exc) {
      setError(humanError(exc, 'AI 复核失败'))
    } finally {
      setBusy('')
    }
  }

  const errors = junction.conflicts.filter((c) => c.severity === 'error')
  const warns = junction.conflicts.filter((c) => c.severity !== 'error')
  const title = `${junction.breakpoint ? '断点 · ' : ''}${junction.kind_label} · ${junction.status_text}`
  const prevFrame = verify?.prev_frame_url || junction.previous_tail
  const curFrame = verify?.cur_frame_url || ''
  const metrics = verify?.metrics
  const metricText = verify && metrics && verify.method === 'code' && typeof metrics.hash === 'number'
    ? (verify.kind === 'continuous'
      ? `画面结构差 ${pct(metrics.hash)} · 颜色分布差 ${pct(metrics.hist)}`
      : `亮度差 ${pct(metrics.luma)} · 冷暖偏色差 ${pct(metrics.cast)}`)
    : ''
  const reviewResult = verify?.review
  const reviewDisabled = !!busy || !avail?.available
  const reviewTitle = !avail ? '正在检查有没有可用的看图模型…' : avail.available
    ? `用 ${avail.model_label || '看图模型'} 核对服装、持物、左右关系、姿态（会产生一次调用费用）`
    : avail.reason
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`sf-junction is-${junction.status}${junction.uncertain ? ' is-uncertain' : ''}${junction.breakpoint ? ' is-break' : ''}${open ? ' is-open' : ''}${busy === 'verify' ? ' is-checking' : ''}`}
        title={title}
        aria-label={`与上一片段的衔接：${title}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((v) => !v)
        }}
      >
        <span className="sf-junction-icon" aria-hidden="true">{junction.breakpoint ? '✂' : KIND_ICON[junction.kind] || '·'}</span>
      </button>
      {open ? createPortal(
        <div
          ref={popRef}
          className="sf-junction-pop"
          role="dialog"
          aria-label="上下镜衔接"
          tabIndex={-1}
          /* 11-26：弹窗是 portal，React 的滚轮事件会冒泡回时间轴，时间轴把上下滚轮换成左右滚动（用户：上下滑动左右也跟着滑动） */
          onWheel={(event) => event.stopPropagation()}
          style={pos ? { left: pos.left, top: pos.top, width: 360 } : { visibility: 'hidden' }}
        >
          <div className="sf-junction-head">
            <span className={`sf-junction-dot is-${junction.status}`} aria-hidden="true" />
            <b>{junction.kind_label}</b>
            <span className="sf-junction-src">{SOURCE_LABEL[junction.source] || ''}</span>
            <span className="sf-junction-status">{junction.status_text}</span>
          </div>
          {junction.reason ? <p className="sf-junction-reason">{junction.reason}</p> : null}
          {/* p12 长链拆分 C：手动断点。不花钱，只改衔接设置；已出好的片不动 */}
          <div className={`sf-junction-break${junction.breakpoint ? ' is-on' : ''}`}>
            <span>
              {junction.breakpoint
                ? '这里是断点：本段不接上一段尾帧（按参考图自己起步），不用等上一段出完；上一段重出也不会把本段标成过期。「连续生成」照样会接着出它（已经出好的不重出）。'
                : '一长串接尾帧的片段只能一段等一段地出。在这里断开，本段就不接上一段尾帧、可以单独出；「连续生成」照样会接着出它。'}
            </span>
            <button
              type="button"
              className="sf-junction-btn"
              disabled={!!busy}
              title={junction.breakpoint
                ? '恢复按衔接类型判断（原来手动设过「同机位连续」的会还原）；不会自动重新出片'
                : '只改衔接设置，不会自动重新出片、不花钱；已出好的片段不动'}
              onClick={() => void act({ action: junction.breakpoint ? 'clear_break' : 'set_break' })}
            >
              {junction.breakpoint ? '取消断点' : '在这里断开'}
            </button>
          </div>
          {junction.suggest_kind === 'continuous' && junction.override !== 'continuous' ? (
            <div className="sf-junction-suggest">
              <span>分镜写了「连续」，但出片规则判定不接上一镜尾帧，建议改成同机位连续。</span>
              <button
                type="button"
                className="sf-junction-btn"
                disabled={!!busy}
                title="只改这里的衔接类型，不会自动重新出片"
                onClick={() => void act({ action: 'set_kind', kind: 'continuous' })}
              >
                改成同机位连续
              </button>
            </div>
          ) : null}
          {prevFrame || curFrame || currentVideo ? (
            <div className="sf-junction-frames">
              <figure>
                {verify?.prev_frame_url
                  ? <img src={mediaUrl(verify.prev_frame_url)} alt="上一镜尾帧" />
                  : junction.previous_tail
                    ? <img src={thumbUrl(junction.previous_tail, 320)} alt="上一镜尾帧" />
                    : <div className="sf-junction-empty">上一镜还没有成片</div>}
                <figcaption>上一镜尾帧</figcaption>
              </figure>
              <figure>
                {curFrame
                  ? <img src={mediaUrl(curFrame)} alt="本镜首帧" />
                  : currentVideo
                    ? <video src={`${mediaUrl(currentVideo).split('#')[0]}#t=0.001`} preload="metadata" muted playsInline />
                    : <div className="sf-junction-empty">本镜还没有成片</div>}
                <figcaption>本镜首帧</figcaption>
              </figure>
            </div>
          ) : null}
          {verify ? (
            <div className={`sf-junction-verify is-${verify.status}`}>
              <div className="sf-junction-verify-head">
                <b>{VERIFY_LABEL[verify.status] || '抽帧核验'}</b>
                {verify.checked_at ? <span className="sf-junction-verify-time">{timeText(verify.checked_at)}</span> : null}
              </div>
              {verify.message && verify.status !== 'unverified'
                ? <p className="sf-junction-verify-msg">{verify.message}</p>
                : verify.status === 'unverified'
                  ? <p className="sf-junction-verify-msg">两段都已出片，正在自动核验（只抽帧比对，不花钱）…</p>
                  : null}
              {metricText ? <p className="sf-junction-verify-metrics">{metricText}</p> : null}
              {reviewResult ? (
                <div className={`sf-junction-review is-${reviewResult.status}`}>
                  <div className="sf-junction-review-head">
                    <b>{REVIEW_LABEL[reviewResult.status] || 'AI 复核'}</b>
                    <span>{[reviewResult.model_label, timeText(reviewResult.checked_at)].filter(Boolean).join(' · ')}</span>
                  </div>
                  {reviewResult.summary ? <p className="sf-junction-verify-msg">{reviewResult.summary}</p> : null}
                  {reviewResult.conflicts.length ? (
                    <ul className="sf-junction-list">
                      {reviewResult.conflicts.map((c, i) => (
                        <li key={`r${i}`} className={c.severity === 'error' ? 'is-red' : 'is-yellow'}>
                          <b>{c.subject ? `${c.subject} ` : ''}{c.field}</b>：上一镜「{c.previous || '—'}」→ 本镜「{c.current || '—'}」
                          {c.suggestion ? <span>{c.suggestion}</span> : null}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              ) : null}
              <div className="sf-junction-verify-actions">
                <button
                  type="button"
                  className="sf-junction-btn"
                  disabled={!!busy}
                  title="重新抽上一镜尾帧和本镜第 0 秒画面做比对（不调模型，不花钱）"
                  onClick={() => void reverify()}
                >
                  {busy === 'verify' ? '核验中…' : '重新核验'}
                </button>
                <button
                  type="button"
                  className="sf-junction-btn"
                  disabled={reviewDisabled}
                  title={reviewTitle}
                  onClick={() => void review()}
                >
                  {busy === 'review' ? 'AI 复核中…' : '让 AI 复核'}
                </button>
                {avail && !avail.available ? <span className="sf-junction-review-reason">{avail.reason}</span> : null}
              </div>
            </div>
          ) : null}
          {junction.invalidation?.message && junction.invalidation.status !== 'ok' ? (
            <p className={`sf-junction-line ${junction.invalidation.status === 'suspect' || junction.invalidation.status === 'stale' ? 'is-red' : 'is-yellow'}`}>
              {junction.invalidation.message}
            </p>
          ) : null}
          {errors.length || warns.length || junction.notes.length ? (
            <ul className="sf-junction-list">
              {errors.map((c, i) => (
                <li key={`e${i}`} className="is-red">
                  <b>{c.subject ? `${c.subject} ` : ''}{c.label}</b>：上一镜「{c.previous || '无'}」→ 本镜「{c.current || '无'}」
                  <span>{c.suggestion}</span>
                </li>
              ))}
              {warns.map((c, i) => (
                <li key={`w${i}`} className="is-yellow">
                  <b>{c.subject ? `${c.subject} ` : ''}{c.label}</b>：上一镜「{c.previous || '无'}」→ 本镜「{c.current || '无'}」
                  <span>{c.suggestion}</span>
                </li>
              ))}
              {junction.notes.map((note, i) => <li key={`n${i}`} className="is-yellow">{note}</li>)}
            </ul>
          ) : null}
          <p className="sf-junction-plan">{junction.strategy?.summary}</p>
          <div className="sf-junction-actions">
            <div className="sf-junction-kind">
              <span className="sf-junction-kind-label">衔接类型 · 点一下就保存，不会自动重新出片</span>
              <div className="sf-junction-kind-opts" role="group" aria-label="衔接类型">
                {KIND_OPTIONS.map((o) => {
                  const on = (junction.override || '') === o.value
                  return (
                    <button
                      key={o.value || 'auto'}
                      type="button"
                      aria-pressed={on}
                      className={`sf-junction-kind-opt${on ? ' is-on' : ''}`}
                      disabled={!!busy}
                      title={`${o.label}：${o.hint}${o.value ? '。只改衔接设置，不会自动重新出片' : ''}`}
                      onClick={() => {
                        if (on) return
                        void act(o.value ? { action: 'set_kind', kind: o.value } : { action: 'clear' })
                      }}
                    >
                      {o.value ? o.short : `自动${!junction.override && junction.kind_label ? ` · ${junction.kind_label}` : ''}`}
                    </button>
                  )
                })}
              </div>
            </div>
            {junction.previous_tail ? (
              <button
                type="button"
                className="sf-junction-btn primary"
                disabled={!!busy}
                title={junction.breakpoint
                  ? '取消这里的断点并改成同机位连续，再重新生成本片段（会先弹确认）'
                  : '把这里改成同机位连续，再重新生成本片段（会先弹确认）'}
                onClick={async () => {
                  /* 有断点时也要走一次 set_kind：后端改成同机位连续会顺带取消断点 */
                  if ((junction.override !== 'continuous' || junction.breakpoint) &&
                    !await act({ action: 'set_kind', kind: 'continuous' })) return
                  setOpen(false)
                  onRerender()
                }}
              >
                用上一镜尾帧作首帧重出
              </button>
            ) : (
              <span className="sf-junction-hint">上一镜出片后才能接它的尾帧</span>
            )}
            {(junction.status === 'red' || junction.status === 'yellow') && junction.signature && !junction.acked ? (
              <button
                type="button"
                className="sf-junction-btn"
                disabled={!!busy}
                title="确认这里没问题；稿件或成片变化后会重新提醒"
                onClick={() => void act({ action: 'ignore', signature: junction.signature })}
              >
                忽略此提醒
              </button>
            ) : null}
          </div>
          {error ? <p className="sf-junction-line is-red" role="alert">{error}</p> : null}
        </div>,
        document.body,
      ) : null}
    </>
  )
}
