import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { get, mediaUrl, post, thumbUrl } from '../lib/api'
import { useAsk } from '../lib/store'
import { recheckClipCharacters } from './useClipCharacterChecks'
import './ClipJunction.css'
import './ClipJunctionVerify.css'
import './ClipCharacterCheck.css'

/* 人物一致性标记：片段卡底部的小圆点，和衔接圆点同一套样式。
   绿 = 服装颜色和定妆图一致；黄 = 存疑（可能换了衣服 / 颜色）；灰 = 代码分辨不出 / 未检查。不报红。
   数据来自 GET /projects/:id/episodes/:eid/character-checks（抽帧 + 颜色比对，不调模型，不花钱）。
   出片后后端自动排队检查；这里发现「未检查」也会自动补一次整集检查（同样不花钱）。
   AI 复核：只在用户点「让 AI 复核」时调用（会产生一次看图模型调用）。 */

export type CharacterCheckStatus =
  | 'passed' | 'warn' | 'unknown' | 'error' | 'unavailable' | 'unchecked' | 'skipped' | 'ignored'

export interface CharacterCheckBand {
  band: 'upper' | 'lower'
  label: string
  name: string
  hex: string
  status: 'passed' | 'warn' | 'unknown'
  judged: boolean
  reason: string
  ratios?: number[]
  threshold?: number
  scene_ratio?: number | null
}

export interface CharacterCheckCharacter {
  asset_id: string
  name: string
  image_url?: string
  status: 'passed' | 'warn' | 'unknown'
  message: string
  bands: CharacterCheckBand[]
  fallback?: boolean
}

export interface CharacterCheckFrame {
  url?: string
  at?: number
  kind?: string
  usable: boolean
  reason: string
  leak?: boolean
}

export interface CharacterCheckReview {
  status: 'ok' | 'conflicts' | 'error'
  summary: string
  conflicts: Array<{ subject: string; field: string; expected: string; actual: string; severity: 'error' | 'warn' }>
  absent?: string[]
  model_label?: string
  checked_at?: string
}

export interface CharacterCheck {
  status: CharacterCheckStatus
  status_label: string
  message: string
  valid: boolean
  signature?: string
  code_status?: string
  checked_at?: string
  characters?: CharacterCheckCharacter[]
  frames?: CharacterCheckFrame[]
  scenes?: string[]
  review?: CharacterCheckReview
}

interface ReviewAvailability {
  available: boolean
  reason: string
  model_label?: string
}

const TONE: Record<CharacterCheckStatus, 'green' | 'yellow' | 'gray'> = {
  passed: 'green',
  warn: 'yellow',
  unknown: 'gray',
  error: 'gray',
  unavailable: 'gray',
  unchecked: 'gray',
  skipped: 'gray',
  ignored: 'green',
}

const CHAR_LABEL: Record<CharacterCheckCharacter['status'], string> = {
  passed: '一致',
  warn: '存疑',
  unknown: '分辨不出',
}

const REVIEW_LABEL: Record<CharacterCheckReview['status'], string> = {
  ok: 'AI 复核：人物和定妆图一致',
  conflicts: 'AI 复核：发现可能不一致',
  error: 'AI 复核没完成',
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

export default function ClipCharacterCheck({
  check,
  projectId,
  clipId,
  clipLabel,
  checking,
  onChanged,
}: {
  check: CharacterCheck
  projectId: string
  clipId: string
  clipLabel: string
  /* 整集补检查正在跑 */
  checking?: boolean
  onChanged: () => void
}) {
  const ask = useAsk()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState<'' | 'check' | 'review' | 'ignore'>('')
  const [error, setError] = useState('')
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)
  const [avail, setAvail] = useState<ReviewAvailability | null>(null)
  const btnRef = useRef<HTMLButtonElement>(null)
  const popRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (!open || !btnRef.current) return
    const place = () => {
      const r = btnRef.current!.getBoundingClientRect()
      const width = 380
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, r.left + r.width / 2 - width / 2))
      const height = popRef.current?.offsetHeight || 420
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
  }, [open, check.status, check.review?.status, check.checked_at])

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

  useEffect(() => {
    if (!open || avail) return
    let canceled = false
    void reviewAvailability(projectId).then((out) => { if (!canceled) setAvail(out) })
    return () => { canceled = true }
  }, [open, avail, projectId])

  async function recheck() {
    setBusy('check')
    setError('')
    try {
      await recheckClipCharacters(projectId, clipId)
      onChanged()
    } catch (exc) {
      setError(humanError(exc, '检查失败'))
    } finally {
      setBusy('')
    }
  }

  async function review() {
    if (!(await ask.confirm({
      title: '让 AI 复核这一段的人物？',
      body: '会把定妆图和几帧画面发给看图模型核对服装、发型、脸型，会产生一次模型调用费用。',
      okText: '继续复核',
      cancelText: '先不了',
    }))) return
    setBusy('review')
    setError('')
    try {
      await post(`/projects/${projectId}/clips/${clipId}/character-check/review`)
      onChanged()
    } catch (exc) {
      setError(humanError(exc, 'AI 复核失败'))
    } finally {
      setBusy('')
    }
  }

  async function ignore() {
    if (!check.signature) return
    setBusy('ignore')
    setError('')
    try {
      await post(`/projects/${projectId}/clips/${clipId}/character-check/ignore`, { signature: check.signature })
      onChanged()
    } catch (exc) {
      setError(humanError(exc, '保存失败'))
    } finally {
      setBusy('')
    }
  }

  const tone = TONE[check.status] || 'gray'
  const running = checking && check.status === 'unchecked'
  const title = `人物一致性 · ${check.status_label}${check.message ? `：${check.message}` : ''}`
  const characters = check.characters || []
  const frames = (check.frames || []).filter((f) => f.url)
  const reviewResult = check.review
  const reviewDisabled = !!busy || !avail?.available || !check.valid
  const reviewTitle = !avail ? '正在检查有没有可用的看图模型…' : avail.available
    ? `用 ${avail.model_label || '看图模型'} 核对服装款式、颜色、发型、脸型（会产生一次调用费用）`
    : avail.reason
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`sf-charcheck is-${tone}${check.status === 'warn' ? ' is-warn' : ''}${open ? ' is-open' : ''}${running || busy === 'check' ? ' is-checking' : ''}`}
        title={title}
        aria-label={`${clipLabel}人物一致性：${check.status_label}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          setOpen((v) => !v)
        }}
      >
        <span className="sf-charcheck-icon" aria-hidden="true">人</span>
      </button>
      {open ? createPortal(
        <div
          ref={popRef}
          className="sf-junction-pop sf-charcheck-pop"
          role="dialog"
          aria-label={`${clipLabel}人物一致性`}
          tabIndex={-1}
          /* 11-26 打磨16：浮层挂在 body 上，滚轮会顺着组件树冒泡到工作台，工作台把它当成滚动整页（浮层自己滚不动）。拦在这里 */
          onWheel={(event) => event.stopPropagation()}
          style={pos ? { left: pos.left, top: pos.top, width: 380 } : { visibility: 'hidden' }}
          onPointerDown={(event) => event.stopPropagation()}
        >
          <div className="sf-junction-head">
            <span className={`sf-junction-dot is-${tone}`} aria-hidden="true" />
            <b>人物一致性</b>
            <span className="sf-junction-src">{clipLabel}</span>
            <span className="sf-junction-status">{check.status_label}</span>
          </div>
          {check.message ? <p className={`sf-charcheck-msg is-${check.status}`}>{check.message}</p> : null}

          {characters.length ? (
            <ul className="sf-charcheck-list">
              {characters.map((c) => (
                <li key={c.asset_id || c.name} className={`is-${c.status}`}>
                  {c.image_url ? <img src={thumbUrl(c.image_url, 240)} alt={`${c.name} 定妆图`} loading="lazy" /> : <span className="sf-charcheck-noimg" title="这个角色还没有定妆图" />}
                  <div className="sf-charcheck-body">
                    <div className="sf-charcheck-name">
                      <b>{c.name}</b>
                      <span className={`sf-charcheck-chip is-${c.status}`}>{CHAR_LABEL[c.status] || c.status}</span>
                    </div>
                    {c.bands.map((b) => (
                      <p key={b.band} className="sf-charcheck-band" title={b.reason}>
                        <i style={{ background: b.hex }} aria-hidden="true" />
                        <span>{b.label} · {b.name}</span>
                        <em className={`is-${b.status}`}>{b.reason.replace(`${b.label}的${b.name}`, '').replace(/^[，、]/, '') || b.reason}</em>
                      </p>
                    ))}
                    {c.fallback ? <p className="sf-charcheck-note">定妆图版式不是「头像 + 三视图」，服装区域是估的</p> : null}
                  </div>
                </li>
              ))}
            </ul>
          ) : null}

          {frames.length ? (
            <div className="sf-charcheck-frames" aria-label="抽帧画面">
              {frames.map((f, i) => (
                <figure key={`${f.url}-${i}`} className={f.usable ? '' : 'is-off'} title={f.reason || `第 ${(f.at ?? 0).toFixed(1)} 秒`}>
                  <img src={mediaUrl(f.url!)} alt={`第 ${(f.at ?? 0).toFixed(1)} 秒画面`} loading="lazy" />
                  <figcaption>{f.kind === 'head' ? '首帧' : f.kind === 'tail' ? '尾帧' : `${(f.at ?? 0).toFixed(1)}s`}{f.usable ? '' : f.leak ? ' · 混入定妆图' : ' · 不算'}</figcaption>
                </figure>
              ))}
            </div>
          ) : null}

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
                      <b>{c.subject ? `${c.subject} ` : ''}{c.field}</b>：定妆图「{c.expected || '—'}」→ 画面「{c.actual || '—'}」
                    </li>
                  ))}
                </ul>
              ) : null}
              {reviewResult.absent?.length ? <p className="sf-charcheck-note">画面里没看到：{reviewResult.absent.join('、')}</p> : null}
            </div>
          ) : null}

          <div className="sf-junction-verify-actions">
            <button
              type="button"
              className="sf-junction-btn"
              disabled={!!busy}
              title="重新抽帧，和定妆图比服装颜色（不调模型，不花钱）"
              onClick={() => void recheck()}
            >
              {busy === 'check' ? '检查中…' : '重新检查'}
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
            {(check.status === 'warn' || check.status === 'unknown') && check.signature ? (
              <button
                type="button"
                className="sf-junction-btn"
                disabled={!!busy}
                title="确认这段人物没问题；成片或定妆图变了会重新提醒"
                onClick={() => void ignore()}
              >
                忽略此提醒
              </button>
            ) : null}
            {check.checked_at ? <span className="sf-junction-verify-time">{timeText(check.checked_at)}</span> : null}
            {avail && !avail.available ? <span className="sf-junction-review-reason">{avail.reason}</span> : null}
            {avail?.available && !check.valid ? <span className="sf-junction-review-reason">「让 AI 复核」要等这一段出好片、检查出结果后才能点</span> : null}
          </div>
          <p className="sf-charcheck-note">只比服装颜色，抓得住「换了颜色 / 换了衣服」；同色系的款式变化（如短褐变长袍）要靠 AI 复核。</p>
          {error ? <p className="sf-junction-line is-red" role="alert">{error}</p> : null}
        </div>,
        document.body,
      ) : null}
    </>
  )
}
