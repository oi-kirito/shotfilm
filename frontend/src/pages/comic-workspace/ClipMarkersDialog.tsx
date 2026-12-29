import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, Flag, Repeat2, RotateCcw, Scan, Trash2 } from 'lucide-react'
import Modal from '../../components/Modal'
import Magnifier from '../../components/MediaMagnifier'
import { api, videoUrl } from '../../lib/api'
import { copyText } from '../../lib/clipboard'
import { useAsk, useAuth, useToast } from '../../lib/store'
import { shotWindows, voiceShots } from '../../lib/shotReplay'
import { cueLabels, cueWindows, hasCuePlan, type ShotLine } from '../../lib/shotSpeech'
import type { Clip, Fragment, ProjectAsset } from '../../lib/types'
import { useShotLoop, type LoopRange } from '../../lib/useShotLoop'
import { useVoiceCheck, type Review } from './useVoiceCheck'
import ClipReferenceReview, { reviewReferences } from './ClipReferenceReview'
import { kinds, markKey, readMarks, stamp, subtitleSpans, type Mark } from './clipMarks'
import { ADJUSTMENT_LIMIT, composeReview, markId, mergeReview, shotAt, speakingNote, type Adjustment, type ReviewShot } from './reviewAdjustment'
import './ClipMarkersDialog.css'

type Take = { clipId: string; url: string; label: string }
type Group = { take: Take; marks: Mark[] }
type Props = Take & {
  projectId: string; projectTitle: string; episode?: number
  episodeId?: string | null; model?: string; time: number; onClose: () => void
  inspect?: boolean
  guide?: { lines: ShotLine[]; scriptText?: string }
  plans?: { clip?: Clip; fragments: Fragment[] }[]
  assets?: ProjectAsset[]
  adjustmentDraft?: Adjustment
  onAdjust?: (draft: Adjustment) => void
  onDraft?: (checklist: string) => void
}

export default function ClipMarkersDialog(props: Props) {
  const { projectId, projectTitle, episode, episodeId, plans, time, onClose } = props
  const toast = useToast()
  const ask = useAsk()
  const { user } = useAuth()
  // 当前版没有版本 ID。换成历史版后仍能沿用同一路径，签名与鉴权参数不落盘。
  const [{ clipId, url, label }, setTake] = useState<Take>(props)
  const key = markKey(user?.id, projectId, clipId, url)
  const [collection, setCollection] = useState<Group[] | 'loading' | 'error' | null>(null)
  const request = useRef<AbortController | null>(null)
  const wide = collection !== null
  const groups = Array.isArray(collection) ? collection : []
  const total = groups.reduce((n, group) => n + group.marks.length, 0)
  const [marks, setMarks] = useState(() => readMarks(key))
  const [active, setActive] = useState<Mark | null>(null)
  const [removed, setRemoved] = useState<Mark | null>(null)
  const [unsaved, setUnsaved] = useState(false)
  const [position, setPosition] = useState(Math.round(time * 100))
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading')
  const [slow, setSlow] = useState(false)
  const [inspect, setInspect] = useState(!!props.inspect)
  const [loop, setLoop] = useState<(LoopRange & { cue?: boolean }) | null>(null)
  const video = useRef<HTMLVideoElement>(null)
  const row = useRef<HTMLDivElement>(null)
  const lineList = useRef<HTMLDivElement>(null)
  const ready = status === 'ready'
  const plan = plans?.find(p => p.clip?.id === clipId && p.clip.video_url === url && !p.clip.prompt_stale
    && p.clip.video_status !== 'stale')
  const subtitles = subtitleSpans(plan?.clip)
  const [referenceId, setReferenceId] = useState('')
  const references = useMemo(() => reviewReferences(plan?.clip, props.assets || [], episode, plan?.fragments),
    [plan?.clip, props.assets, episode, plan?.fragments])
  const reference = references.find(item => item.id === referenceId)
  const { review, error, retry } = useVoiceCheck<Review>(plan ? '/projects/' + projectId + '/clips/' + clipId + '/voice-check' : '', props.model || '')
  const shots: ReviewShot[] = []
  const length = video.current?.duration
  if (props.guide?.lines.length && length && Number.isFinite(length)) {
    shots.push({ start: 0, end: Math.round(length * 100), label: '本镜', lines: props.guide.lines })
  }
  if (plan && review?.items) {
    const raw = voiceShots(plan.clip?.shots || [], plan.fragments)
    shotWindows(raw, plan.fragments).forEach((range, i) => {
      if (!range || range.start >= (video.current?.duration || Infinity)) return
      const item = review.items.find(row => row.index === i)
      shots.push({ start: Math.round(range.start * 100), end: Math.round(range.end * 100),
        label: item?.label || plan.fragments[i]?.shot_no || '镜头 ' + (raw[i]?.shot_number || i + 1), lines: item?.lines || [] })
    })
  }
  const shot = shotAt(shots, position)
  const duration = shot ? (shot.end - shot.start) / 100 : 0
  const timed = shot && hasCuePlan(shot.lines, duration)
  const intervals = shot ? cueWindows(shot.lines, duration, props.guide?.scriptText).map(t => ({
    start: shot.start + Math.round(t.start * 100), end: shot.start + Math.round(t.end * 100),
  })) : []
  const currentLine = intervals.findIndex(t => position >= t.start && position < t.end)
  useEffect(() => {
    const list = lineList.current
    const line = list?.children[currentLine]
    if (!list || !line) return
    const top = line.getBoundingClientRect().top - list.getBoundingClientRect().top
    if (top < 0 || top + line.clientHeight > list.clientHeight) list.scrollTop += top
  }, [shot?.start, currentLine])
  const loopingMark = loop?.label === '标记'
  const prev = shots.filter(s => s.start < (shot?.start ?? position)).at(-1)
  const next = shots.find(s => s.start > position)
  const markedShot = active && shotAt(shots, active.at)
  const note = speakingNote(markedShot)
  // 选择只影响带入调整的内容，不修改本地标记或复制出的完整清单。
  const canAdjust = !wide && !reference && !unsaved && marks.length > 0 &&
    clipId === props.clipId && url === props.url && !!props.onAdjust
  const draft = props.adjustmentDraft ?? { text: '' }
  const [omitted, setOmitted] = useState(() => {
    const last = draft.selection
    return new Set(last?.take === key ? marks.map(markId).filter(id => !last.ids.includes(id)) : [])
  })
  const selectable = canAdjust && marks.length > 1
  const picks = canAdjust ? marks.filter(m => !selectable || !omitted.has(markId(m))) : []
  const reviewText = composeReview(picks, shots)
  const mergedText = mergeReview(draft, reviewText)
  const excess = mergedText.length - ADJUSTMENT_LIMIT
  function toggleMark(mark: Mark) {
    const id = markId(mark)
    setOmitted(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  useShotLoop(video, loop, setLoop)
  useEffect(() => () => request.current?.abort(), [])

  useEffect(() => {
    // 弹窗按需加载，缓存命中时媒体可能在 React 挂载事件前就准备好了。
    const el = video.current
    if (el && !el.src) el.src = videoUrl(url)
  }, [url])

  useEffect(() => {
    if (status !== 'loading') return
    const id = window.setTimeout(() => setStatus('error'), 8000)
    return () => window.clearTimeout(id)
  }, [status, url])

  useEffect(() => {
    const item = row.current
    if (!item) return
    const reveal = () => item.scrollIntoView({ block: 'nearest' })
    const observer = new ResizeObserver(reveal)
    observer.observe(item.parentElement!)
    return () => observer.disconnect()
  }, [active?.at, active?.kind, key, wide, referenceId])

  function showTake() {
    request.current?.abort()
    setReferenceId('')
    setCollection(null)
  }

  async function showEpisode() {
    if (!episodeId || !plans || unsaved) return
    setReferenceId('')
    setLoop(null)
    video.current?.pause()
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setCollection('loading')
    try {
      const versions = await api<Record<string, string[]>>('/projects/' + projectId + '/episodes/' + episodeId + '/review-versions',
        { signal: controller.signal, timeoutMs: 8000 })
      if (controller.signal.aborted) return
      // 只认本集仍可访问的版本，不用本地存储中的地址加载视频。
      const seen = new Set<string>()
      const list: Group[] = []
      plans.forEach(({ clip }, i) => {
        if (!clip) return
        const id = clip.id
        const urls = versions[id] || []
        urls.forEach((video, j) => {
          const k = markKey(user?.id, projectId, id, video)
          if (seen.has(k)) return
          seen.add(k)
          const items = k === key ? marks : readMarks(k)
          if (!items.length) return
          const title = '片段 ' + String(i + 1).padStart(2, '0') + ' · V' + String(urls.length - j).padStart(2, '0')
          list.push({ take: { clipId: id, url: video, label: title }, marks: items })
        })
      })
      setCollection(list)
    } catch {
      if (!controller.signal.aborted) setCollection('error')
    }
  }

  function jump(group: Group, mark: Mark) {
    showTake()
    setInspect(false)
    setLoop(null)
    setRemoved(null)
    setTake(group.take)
    setMarks(group.marks)
    setActive(mark)
    if (group.take.url === url) seek(mark.at)
    else {
      video.current?.pause()
      setStatus('loading')
      setPosition(mark.at)
    }
    requestAnimationFrame(() => row.current?.querySelector('button')?.focus())
  }

  function save(next: Mark[]) {
    setMarks(next)
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next))
      else localStorage.removeItem(key)
      setUnsaved(false)
    } catch {
      setUnsaved(true)
    }
  }

  function editMark(mark: Mark, note: string) {
    const updated = { ...mark, note }
    save(marks.map(m => m === mark ? updated : m))
    setActive(updated)
  }

  function seek(at: number) {
    setLoop(null)
    const el = video.current
    if (!el || !Number.isFinite(el.duration)) return
    el.pause()
    el.currentTime = Math.max(0, Math.min(el.duration, at / 100))
    setPosition(Math.round(el.currentTime * 100))
  }

  function insert(mark: Mark) {
    setLoop(null)
    const existing = marks.find(m => m.kind === mark.kind && m.at === mark.at)
    if (!existing) save([...marks, mark].sort((a, b) => a.at - b.at))
    setActive(existing || mark)
    setRemoved(null)
  }

  function capture(kind: string, note = '') {
    const el = video.current
    if (!el || !ready) return
    showTake()
    el.pause()
    const at = Math.round(el.currentTime * 100)
    setPosition(at)
    if (reference) requestAnimationFrame(() => row.current?.querySelector('button')?.focus())
    const prior = note && marks.find(m => m.at === at && m.kind === kind)
    if (prior && !prior.note.includes(note)) {
      const next = [prior.note, note].filter(Boolean).join('\n')
      if (next.length <= 500) editMark(prior, next)
      else {
        setActive(prior)
        toast.warn('备注超过 500 字，已保留原文，请手动补充')
      }
      return
    }
    insert({ at, kind, note })
  }

  const line = (m: Mark) => stamp(m.at) + '  ' + m.kind + (m.note.trim() ? ' · ' + m.note.trim() : '')

  async function copy() {
    const heading = [projectTitle, episode && '第 ' + episode + ' 集', !wide && label, '返修清单'].filter(Boolean).join(' · ')
    const lines = wide ? groups.flatMap(g => ['', g.take.label, ...g.marks.map(line)]) : marks.map(line)
    if (await copyText([heading, ...lines].join('\n'))) toast.ok('已复制 ' + (wide ? total : marks.length) + ' 条审片标记')
    else toast.err('复制失败，请选中备注手动复制')
  }

  async function close() {
    video.current?.pause()
    if (!unsaved || await ask.confirm({
      title: '标记还没保存，仍要关闭吗？', body: '当前浏览器无法保存。建议先复制返修清单，避免丢失备注。',
      okText: '仍然关闭', cancelText: '返回审片',
    })) onClose()
  }

  return (
    <Modal open width={1060} title={'审片标记 · ' + label} onClose={close}>
      <div className="sh-mark-review">
        <div className="sh-mark-stage">
          <div className="sh-mark-screen">
            <video key={url} ref={video} controls={!inspect} playsInline aria-label="审片视频"
              onLoadedMetadata={e => {
                e.currentTarget.playbackRate = slow ? 0.5 : 1
                seek(position)
                setStatus('ready')
              }}
              onTimeUpdate={e => { if (ready) setPosition(Math.round(e.currentTarget.currentTime * 100)) }}
              onSeeking={e => {
                const at = e.currentTarget.currentTime
                if (loop?.cue && (at + 0.01 < loop.start || at >= loop.end)) setLoop(null)
              }}
              onError={() => setStatus('error')} />
            {ready && inspect && <Magnifier label="画面" />}
            {status === 'error' && (
              <div className="sh-mark-error">视频暂时无法播放
                <button type="button" onClick={() => { setStatus('loading'); video.current?.load() }}>重试</button>
              </div>
            )}
          </div>
          <div className="sh-mark-controls">
            <strong>{stamp(position)}</strong>
            <button type="button" className="sh-mark-clean" disabled={!ready} aria-pressed={inspect}
              aria-label={!inspect ? '隐藏播放控件' : '显示播放控件'}
              title={!inspect ? '隐藏播放控件，点画面放大细节' : '还原画面并显示播放控件'}
              onClick={() => {
                if (!inspect && !loop) video.current?.pause()
                setInspect(!inspect)
              }}><Scan size={15} /><span>{!inspect ? '看原画' : '显示控件'}</span></button>
            {[-10, 10].map(n => <button key={n} type="button" disabled={!ready}
              onClick={() => seek(Math.round((video.current?.currentTime || 0) * 100) + n)}>
              {n < 0 ? '−' : '+'}0.1 秒</button>)}
            <button type="button" disabled={!ready} aria-label="半速播放" aria-pressed={slow} onClick={() => {
              if (video.current) video.current.playbackRate = slow ? 1 : 0.5
              setSlow(!slow)
            }}>0.5×</button>
          </div>
          <div className="sh-mark-tags" role="group" aria-label="在当前画面添加标记">
            {kinds.map(kind => <button key={kind} type="button" disabled={!ready}
              aria-label={'标记' + kind} onClick={() => capture(kind)}>{kind}</button>)}
          </div>
          {error && <div className="sh-mark-guide-error">分镜暂时无法读取
            <button type="button" onClick={retry}>重试读取分镜</button>
          </div>}
          {ready && (shots.length > 1 || shots.some(s => s.lines.length)) && (
            <section className="sh-mark-guide" data-single={!!props.guide} aria-label="分镜对照">
              <header>
                {!props.guide && <button type="button" aria-label="上一镜" disabled={!prev} onClick={() => prev && seek(prev.start)}>
                  <ChevronLeft size={16} />
                </button>}
                <b>{shot?.label || '无对应分镜'}</b>
                {!props.guide && <button type="button" aria-label="下一镜" disabled={!next} onClick={() => next && seek(next.start)}>
                  <ChevronRight size={16} />
                </button>}
                {shot && <time>{stamp(shot.start)} – {stamp(shot.end)}</time>}
                <small title="按分镜计划和台词长度估时，点台词定位，点循环反复听这一句">
                  {shot?.lines.length ? (timed ? '原稿时间 ' : '逐句估时 ') + (currentLine < 0 ? '共 ' + shot.lines.length + ' 句' : (currentLine + 1) + '/' + shot.lines.length) : '分镜计划'}
                  <span>，实际切点可能不同</span>
                </small>
              </header>
              <div className="sh-mark-lines" ref={lineList} key={shot?.start}>
                {shot?.lines.length ? shot.lines.map((line, i) => {
                  const { start, end } = intervals[i]
                  const label = '第 ' + (i + 1) + ' 句 · ' + (line.speaker || '旁白')
                  const looping = loop?.label === label && loop.start === start / 100
                  const missing = start >= (video.current?.duration || Infinity) * 100 || end <= start
                  return <div key={i}>
                    <button type="button" className="sh-mark-cue" disabled={missing} aria-label={'定位' + label}
                      aria-current={i === currentLine} onClick={() => seek(start)}
                      title={missing ? '成片未覆盖这句的计划时间' : '定位到 ' + stamp(start) + (timed ? '（原稿时间）' : '（估时）')}>
                      <span data-kind={line.kind}>{cueLabels[line.kind]}</span>
                      <em><b>{line.speaker || '旁白'}</b>{line.text}</em>
                    </button>
                    <button type="button" disabled={missing} aria-label={'循环' + label} aria-pressed={looping}
                      title={looping ? '停止循环，回到这句开头' : timed ? '按原稿时间循环这句' : '按估时循环这句'}
                      onClick={() => looping ? seek(start) : setLoop({ start: start / 100, end: end / 100, label, cue: true })}>
                      <Repeat2 size={15} />
                    </button>
                  </div>
                }) : <p>{shot ? '本镜未标注台词' : '当前时间没有明确的分镜计划'}</p>}
              </div>
            </section>
          )}
        </div>
        <section className={'sh-mark-side' + (selectable ? ' is-selecting' : '')}>
          <header>
            <div role="group" aria-label="返修清单范围" className="sh-mark-scope">
              <button type="button" aria-label="本版标记" aria-pressed={!wide && !reference} onClick={showTake}>
                本版 <span>{marks.length}</span>
              </button>
              {plans && <button type="button" aria-label="本集标记" aria-pressed={wide} disabled={unsaved || !episodeId}
                title={unsaved ? '还有未保存的标记，请先复制清单' : '查看本集所有成片版本的标记'}
                onClick={() => { if (!wide) void showEpisode() }}>
                本集 {Array.isArray(collection) && <span>{total}</span>}
              </button>}
              {references.length > 0 && <button type="button" aria-label="对照参考图" aria-pressed={!!reference}
                title="与本片段当前使用的参考图对照"
                onClick={() => { if (!reference) { showTake(); setReferenceId(references[0].id) } }}>参考图</button>}
            </div>
            {!reference && <button type="button" aria-label={wide ? '复制本集返修清单' : '复制返修清单'}
              title={wide ? '复制本集返修清单' : '复制返修清单'} disabled={wide ? !total : !marks.length} onClick={copy}>
              <Copy size={13} /><span>复制清单</span>
            </button>}
          </header>
          {reference ? <ClipReferenceReview items={references} selected={reference} onSelect={setReferenceId}
            ready={ready} onMark={capture} /> : <>
          {selectable && <div className="sh-mark-choose" role="group" aria-label="选择带入 AI 调整的标记">
            <span aria-live="polite">已选 {picks.length}/{marks.length}</span>
            {active && <button type="button" onClick={() => setOmitted(new Set(marks.filter(m => m !== active).map(markId)))}>
              仅选当前
            </button>}
            <button type="button" onClick={() => setOmitted(new Set(picks.length === marks.length ? marks.map(markId) : []))}>
              {picks.length === marks.length ? '全不选' : '全选'}
            </button>
          </div>}
          <div key={wide ? 'episode' : 'take'} className="sh-mark-list">
            {!wide && subtitles.length > 0 && (
              <div className="sh-mark-flags" role="group" aria-label="疑似字幕">
                <strong>疑似字幕 · {subtitles.length} 处</strong>
                <span>点时间查看，确认后点「字幕」标记。</span>
                {subtitles.map(({ start, end, at }) => {
                  const from = stamp(Math.round(start * 100))
                  const to = stamp(Math.round(end * 100))
                  const looping = loop?.label === '疑似字幕' && loop.start === start
                  const label = looping ? '停止循环' : '循环 ' + from + ' 至 ' + to
                  return <div key={start}>
                    <button type="button" aria-label={'查看 ' + from + ' 至 ' + to} disabled={!ready}
                      aria-current={position >= start * 100 && position < end * 100}
                      onClick={() => { setActive(null); setInspect(true); seek(at) }}>{from} – {to}</button>
                    <button type="button" aria-label={label} title={label} aria-pressed={looping} disabled={!ready}
                      onClick={() => {
                        setActive(null)
                        setInspect(true)
                        if (looping) seek(at)
                        else setLoop({ start, end, label: '疑似字幕' })
                      }}><Repeat2 size={15} /></button>
                  </div>
                })}
              </div>
            )}
            {collection === 'loading' && <div className="sh-mark-empty" role="status">正在核对本集版本…</div>}
            {collection === 'error' && <div className="sh-mark-empty">
              暂时无法加载本集版本
              <button type="button" aria-label="重新加载本集标记" onClick={showEpisode}>重试</button>
            </div>}
            {Array.isArray(collection) && !groups.length && <div className="sh-mark-empty">
              当前浏览器还没有本集成片的标记
            </div>}
            {groups.map(group => (
              <section className="sh-mark-group" key={group.take.clipId + group.take.url}>
                <strong>{group.take.label}</strong>
                {group.marks.map(m => (
                  <div key={m.at + m.kind} className="sh-mark-item">
                    <button type="button" aria-label={[group.take.label, stamp(m.at), m.kind, m.note].join(' ')}
                      title={m.note} onClick={() => jump(group, m)}>
                      <time>{stamp(m.at)}</time><b>{m.kind}</b><span>{m.note}</span>
                    </button>
                  </div>
                ))}
              </section>
            ))}
            {!wide && marks.length === 0 && !subtitles.length && <div className="sh-mark-empty">
              <Flag size={22} /><strong>看到问题，点一下分类</strong>
              <span>视频会暂停在这一帧，点时间可回看。</span>
            </div>}
            {!wide && marks.map(m => (
              <div key={m.at + m.kind} ref={active === m ? row : undefined} className={'sh-mark-item' + (active === m ? ' active' : '')}>
                {selectable && <label className="sh-mark-check" title="选入 AI 调整">
                  <input type="checkbox" aria-label={'选入 ' + stamp(m.at) + ' ' + m.kind}
                    checked={!omitted.has(markId(m))} onChange={() => toggleMark(m)} />
                </label>}
                <button type="button" className="sh-mark-locate" aria-label={'定位到 ' + stamp(m.at) + ' ' + m.kind}
                  aria-pressed={active === m} onClick={() => { setActive(m); seek(m.at) }}>
                  <time>{stamp(m.at)}</time><b>{m.kind}</b>{m !== active && <span>{m.note}</span>}
                </button>
                {m === active && <>
                  <button type="button" className="sh-mark-loop" aria-pressed={loopingMark} disabled={!ready}
                    aria-label={loopingMark ? '停止循环' : '循环前后 1 秒'} title={loopingMark ? '停止循环' : '循环前后 1 秒'}
                    onClick={() => {
                      if (loopingMark) seek(m.at)
                      else setLoop({ start: Math.max(0, m.at / 100 - 1), end: m.at / 100 + 1, label: '标记' })
                    }}>
                    <Repeat2 size={14} /><span>{loopingMark ? '停止循环' : '循环前后 1 秒'}</span>
                  </button>
                  <button type="button" aria-label="删除标记" title="删除标记" onClick={() => {
                    setLoop(null); save(marks.filter(mark => mark !== m)); setRemoved(m); setActive(null)
                  }}><Trash2 size={14} /></button>
                  <textarea aria-label="审片备注" maxLength={500} rows={2} value={m.note} placeholder="补充要改的细节（选填）"
                    onChange={e => editMark(m, e.target.value)} />
                  {markedShot && note && (m.kind === '口型' || m.kind === '声音') && !m.note.includes(note) &&
                    m.note.length + note.length + Number(!!m.note) <= 500 && (
                    <button type="button" className="sh-mark-append" title={note}
                      onClick={() => editMark(m, m.note ? m.note + '\n' + note : note)}>附上{markedShot.label}的口型要求</button>
                  )}
                </>}
              </div>
            ))}
          </div>
          <footer>
            {canAdjust && !removed && (selectable || excess > 0) ? <span role="status" className={excess > 0 ? 'error' : ''}
              title="包括已写好的调整要求和所选标记。标记仅保存在当前浏览器。">
              {!picks.length ? '未选标记' : excess > 0 ? '超出 ' + excess + ' 字' : mergedText.length + ' / ' + ADJUSTMENT_LIMIT}
            </span> : (wide || !removed || unsaved) && <span role="status" className={unsaved ? 'error' : ''}>
              {unsaved ? '未保存，请先复制清单' : '仅保存在当前浏览器'}
            </span>}
            {!wide && removed && <button type="button" onClick={() => { insert(removed); seek(removed.at) }}><RotateCcw size={13} />撤销删除</button>}
            {canAdjust && (
              <button type="button" className="sh-mark-adjust" disabled={!picks.length}
                title={excess > 0 ? '可减少勾选，或带入后继续精简，内容不会截断' : '仅填入所选标记，确认后再生成'}
                onClick={() => {
                  video.current?.pause()
                  props.onAdjust?.({ ...draft, text: mergedText, review: reviewText, selection: { take: key, ids: picks.map(markId) } })
                }}>带入 AI 调整</button>
            )}
            {!wide && !unsaved && !!marks.length && props.onDraft && (
              <button type="button" className="sh-mark-adjust" title="复用原镜头设置，在草稿旁放一张返修清单"
                onClick={() => {
                  video.current?.pause()
                  props.onDraft?.([label + ' · 返修清单', ...marks.map(line)].join('\n'))
                }}>建返修草稿</button>
            )}
          </footer>
          </>}
        </section>
      </div>
    </Modal>
  )
}
