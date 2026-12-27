import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeftRight, ArrowUpRight, Copy, Play, Search, TriangleAlert } from 'lucide-react'
import { api, get, thumbUrl } from '../lib/api'
import { canvasReadingOrder, durationPresets, emptyCast, reviewVoiceEdits } from '../lib/canvasShot'
import { planShotReferences, CANVAS_SAVE_EDGE_LIMIT, type ShotReference } from '../lib/canvasStoryboard'
import { shotReferenceChanges, type ReferenceSwap } from '../lib/shotReferenceChanges'
import { copyText } from '../lib/clipboard'
import { clock } from '../lib/episodeReel'
import { cueForActor, cueLabels as voices, type ShotLine } from '../lib/shotSpeech'
import { useToast } from '../lib/store'
import type { CanvasGraphDocument, CanvasGraphEdge, ModelItem, ModelsOut } from '../lib/types'
import ClipReferenceBox from '../pages/comic-workspace/ClipReferenceBox'
import Modal from './Modal'
import VoicePlayButton from './VoicePlayButton'
import CanvasShotPreview, { previewShots, ShotCue, type CheckedShot as Shot, type MarkFrame, type ShotNodes } from './CanvasShotPreview'
import './CanvasShotReview.css'

const ClipCutDialog = lazy(() => import('../pages/comic-workspace/ClipCutDialog'))

type ReviewRow = Shot & { start: number; suggestions?: ShotReference[]; voiceEdits?: ReturnType<typeof reviewVoiceEdits> }
const lineTime = (plan: NonNullable<ShotLine['planned']>) => plan.start + '–' + plan.end + ' 秒'
type Connect = (plan: { target: string; sources: string[] }[]) => boolean
type Repair = (changes: ({ id: string; duration: number } | { id: string; generate_audio: true })[]) => void

function BatchTiming({ plan, onApply }: {
  plan: { shot: Shot; duration: number }[]; onApply: Repair
}) {
  const [skipped, setSkipped] = useState(new Set<string>())
  const chosen = plan.filter(({ shot }) => !skipped.has(shot.id))
  const added = chosen.reduce((total, { shot, duration }) => total + duration - shot.duration, 0)
  return (
    <details className="sf-review-timing">
      <summary>批量延长 · {plan.length} 镜</summary>
      <p>按整镜台词估时。只改草稿，重新生成时可能增加用量。</p>
      {plan.map(({ shot, duration }) => (
        <label key={shot.id}>
          <input type="checkbox" checked={!skipped.has(shot.id)}
            aria-label={shot.label + ' · ' + shot.duration + ' 秒到 ' + duration + ' 秒'}
            onChange={e => {
              const next = new Set(skipped)
              if (e.target.checked) next.delete(shot.id)
              else next.add(shot.id)
              setSkipped(next)
            }} />
          <span>{shot.label}</span>
          <span>{shot.duration} → {duration} 秒</span>
        </label>
      ))}
      <div className="sf-review-repair">
        <span role="status">{chosen.length} 镜共增加 {Number(added.toFixed(2))} 秒</span>
        <button type="button" disabled={!chosen.length}
          onClick={() => onApply(chosen.map(({ shot, duration }) => ({ id: shot.id, duration })))}>应用时长</button>
      </div>
    </details>
  )
}

function BatchReferences({ shots, room, onConnect, onBack }: {
  shots: ReviewRow[]; room: number; onConnect: Connect; onBack: () => void
}) {
  const [skipped, setSkipped] = useState(new Set<string>())
  const key = (shot: ReviewRow, ref: ShotReference) => JSON.stringify([shot.id, ref.id])
  const plan = shots.map(shot => ({
    target: shot.id,
    sources: shot.suggestions!.filter(ref => !skipped.has(key(shot, ref))).map(ref => ref.id),
  })).filter(item => item.sources.length)
  const count = plan.reduce((n, item) => n + item.sources.length, 0)
  return (
    <Modal open width={680} title="批量补图" sub="只补入当前列表里同名且唯一的素材，保留已有连线，不启动生成" onClose={onBack}>
      <ClipReferenceBox className="sf-shot-review">
        <div className="sf-review-filter sf-review-apply">
          <button type="button" onClick={onBack}>返回</button>
          <button type="button" onClick={() => setSkipped(count
            ? new Set(shots.flatMap(shot => shot.suggestions!.map(ref => key(shot, ref)))) : new Set())}>
            {count ? '全不选' : '全选'}
          </button>
          <span>{plan.length} 镜</span>
          <button type="button" disabled={!count || count > room} onClick={() => { if (onConnect(plan)) onBack() }}>确认补入 {count} 张</button>
          {count > room && <div role="alert">本画布还能补 {room} 张，请取消 {count - room} 张。</div>}
        </div>
        {shots.map(shot => (
          <article key={shot.id}>
            <div className="sf-review-head"><time>{clock(shot.start)}</time><strong>{shot.label}</strong></div>
            <div className="sf-review-pick">
              {shot.suggestions!.map(ref => (
                <label key={ref.id} data-preview-url={ref.url} data-preview-title={ref.name}>
                  <input type="checkbox" checked={!skipped.has(key(shot, ref))} aria-label={shot.label + ' · ' + ref.name}
                    onChange={e => {
                      const next = new Set(skipped)
                      if (e.target.checked) next.delete(key(shot, ref))
                      else next.add(key(shot, ref))
                      setSkipped(next)
                    }} />
                  <img loading="lazy" src={thumbUrl(ref.url, 120)} alt="" />
                  <span><small>{{ character: '角色', scene: '场景', prop: '道具' }[ref.kind]}</small>{ref.name}</span>
                </label>
              ))}
            </div>
          </article>
        ))}
      </ClipReferenceBox>
    </Modal>
  )
}

export default function CanvasShotReview({ projectId, initialFilter, notice, onNotice, snapshot, nodes, selectedIds, onClose, onLocate, onConnect, onDetach, onReuse, workflows, onRepair, onAssign, onMark }: {
  notice: string
  onNotice: (message: string) => void
  projectId: string
  initialFilter: 'all' | 'warnings'
  snapshot: string
  nodes: ShotNodes
  selectedIds: string[]
  onClose: () => void
  onLocate: (nodeId: string) => void
  onConnect?: Connect
  onDetach?: (target: string, source: string, edge: string) => void
  onReuse?: (change: ReferenceSwap, target: string) => void
  workflows: { id: string; field_map?: Record<string, unknown> }[]
  onRepair?: Repair
  onAssign?: (id: string, original: string, prompt: string, nextVoice?: 'inner' | 'dialogue') => void
  onMark: MarkFrame
}) {
  const toast = useToast()
  const [review, setReview] = useState<{ snapshot: string; items: ReviewRow[]; edges: CanvasGraphEdge[]
    replacements: ReturnType<typeof planShotReferences>['replacements'] } | null>(null)
  const changes = useMemo(() => review && shotReferenceChanges(review.items, nodes, review.edges), [review, nodes])
  const items = review?.items
  const [models, setModels] = useState<Array<ModelItem & { available?: boolean }>>([])
  const needPresets = Boolean(onRepair && items?.some(s => s.min_duration && nodes.get(s.id)?.data.execution_engine !== 'comfyui'))
  useEffect(() => {
    if (!needPresets) return
    let active = true
    get<ModelsOut>('/models/available', { scene: 'video_generation' }).then(out => {
      if (active && Array.isArray(out?.models)) setModels(out.models)
    }).catch(() => { if (active) setModels([]) })
    return () => { active = false }
  }, [needPresets])
  function repairOptions(shot: Shot) {
    if (!onRepair || (!shot.can_enable_audio && !shot.min_duration)) return
    const data = nodes.get(shot.id)?.data
    if (!data || data.workspace_id) return
    const comfy = data.execution_engine === 'comfyui'
    const workflow = comfy ? workflows.find(w => w.id === data.workflow_id) : undefined
    const audio = shot.can_enable_audio && (!comfy ||
      Boolean(workflow && (workflow.field_map?.generate_audio || data.params?.speaker || shot.transition)))
    let duration: number | undefined
    const minimum = shot.min_duration
    if (minimum) {
      if (comfy) {
        if (workflow?.field_map?.duration) duration = minimum
      } else {
        const modelId = data.model_str || data.params?.model_str
        const model = models.find(m => modelId ? m.model_str === modelId : m.is_winner)
        const options = model?.specs?.duration
        if (model && model.available !== false && model.access?.allowed !== false) {
          duration = options?.length ? durationPresets(options).find(n => n >= minimum) : minimum
        }
      }
    }
    return { audio, duration }
  }
  function repairs(shot: Shot) {
    const { audio, duration } = options.get(shot.id) || {}
    if (!onRepair || (!audio && !duration)) return
    return <div className="sf-review-repair">
      {audio && <button type="button" title="保留对白和心声的原有分工，可撤销"
        onClick={() => onRepair([{ id: shot.id, generate_audio: true }])}>开启本镜声音</button>}
      {duration && <button type="button" title="只调整本镜时长，重新生成时可能增加用量"
        onClick={() => onRepair([{ id: shot.id, duration }])}>延长到 {duration} 秒</button>}
    </div>
  }
  const [error, setError] = useState('')
  const [retry, setRetry] = useState(0)
  const [filter, setFilter] = useState<'all' | 'warnings' | 'selected' | 'changed'>(initialFilter)
  const [speaker, setSpeaker] = useState('')
  const [kindFilter, setKind] = useState('')
  const [actor, setActor] = useState('')
  const [scene, setScene] = useState('')
  const [query, setQuery] = useState('')
  const [preview, setPreview] = useState<{
    shots: ReturnType<typeof previewShots>; row?: number; scroll: number
  } | null>(null)
  const previewButton = useRef<HTMLButtonElement>(null)
  const voiceFocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const button = voiceFocus.current
    voiceFocus.current = null
    if (button?.isConnected && document.activeElement === document.body) button.focus({ preventScroll: true })
  }, [review])
  const cutButton = useRef<HTMLButtonElement>(null)
  const cutScroll = useRef(0)
  const [cutNumber, setCutNumber] = useState(0)
  const batchButton = useRef<HTMLButtonElement>(null)
  const [batch, setBatch] = useState(false)
  useEffect(() => { setBatch(false); setCutNumber(0) }, [snapshot])
  const back = () => {
    setPreview(null)
    requestAnimationFrame(() => {
      const body = previewButton.current?.closest('.sf-modal-body')
      if (!body || !preview) return
      body.scrollTop = preview.scroll
      const row = preview.row === undefined ? null : body.querySelectorAll<HTMLButtonElement>('.sf-review-start')[preview.row]
      ;(row || previewButton.current)?.focus({ preventScroll: true })
    })
  }

  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    setError('')
    const frame = requestAnimationFrame(() => {
      const body: Pick<CanvasGraphDocument, 'nodes' | 'edges'> = JSON.parse(snapshot)
      api<{ items: Shot[] }>('/projects/' + projectId + '/canvas/check-shots', {
        method: 'POST', body, signal, timeoutMs: 12000,
      }).then(result => {
        if (signal.aborted) return
        // 按合片顺序排练。素材少的反打镜头可能先就绪，不能排在原镜头前面。
        const shots = new Map(result.items.map(shot => [shot.id, shot]))
        const ordered = canvasReadingOrder(body.nodes.filter(n => shots.has(n.id)))
        const { available, replacements } = planShotReferences(body, shots)
        let elapsed = 0
        const items = ordered.map(node => {
          const shot = shots.get(node.id)!
          const start = elapsed
          elapsed += shot.duration
          const voiceEdits = !node.data.workspace_id && !['silent', 'compiled', 'singing'].includes(shot.mode)
            && !['silent', 'singing'].includes(String(node.data.params?.audio_mode))
            ? reviewVoiceEdits(node.data.prompt || '', shot.lines, shot.characters) : undefined
          return { ...shot, start, suggestions: available.get(node.id), voiceEdits }
        })
        setReview({ snapshot, items, edges: body.edges, replacements })
      }).catch(err => {
        if (signal.aborted) return
        setReview(null)
        setError(err.message || '暂时无法检查，请重试')
      })
    })
    return () => { cancelAnimationFrame(frame); controller.abort() }
  }, [projectId, snapshot, retry])

  const flagged = items?.filter(s => s.warnings.length || (onConnect && s.suggestions)) || []
  const changed = items?.filter(s => changes?.has(s.id)) || []
  const hasVoiceChange = changed.some(s => changes?.get(s.id)?.some(ref => ref.kind === 'voice'))
  const hasImageChange = changed.some(s => changes?.get(s.id)?.some(ref => ref.kind !== 'voice'))
  const selected = new Set(selectedIds)
  const picked = items?.filter(s => selected.has(s.id)) || []
  const scope = filter === 'warnings' && flagged.length ? flagged
    : filter === 'changed' && changed.length ? changed
    : filter === 'selected' && picked.length ? picked : items
  const lines = items?.flatMap(s => s.lines) || []
  const speakers = new Set(lines.map(line => line.speaker).filter(Boolean))
  const kinds = new Map<string, string>()
  for (const shot of items || []) {
    if (actor && !shot.characters.includes(actor)) continue
    for (const line of shot.lines) {
      const cue = cueForActor(line, actor)
      kinds.set(cue.kind, cue.option)
    }
  }
  const actors = new Set(items?.flatMap(s => s.characters).filter(name => name && !emptyCast([name])))
  const scenes = new Set(items?.map(s => s.scene).filter(Boolean))
  const words = Array.from(new Set(query.toLowerCase().split(/[\s，。！？、,!?;；:“”「」]+/).filter(Boolean)))
  const highlight = words.length ? new RegExp('(' + words.map(w => w.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&')).join('|') + ')', 'iu') : null
  const kind = kinds.has(kindFilter) ? kindFilter : ''
  const byVoice = Boolean(speaker || kind || words.length)
  const byShot = Boolean(actor || scene)
  const showVoices = byVoice || speakers.size > 1 || kinds.size > 1 || (lines.length > 0 && items?.some(s => !s.lines.length))
  const showActors = actors.size > 0 && (actors.size > 1 || (items?.length || 0) > 1)
  const matches = (line: ShotLine) => (!speaker || speaker === line.speaker) && (!kind || kind === cueForActor(line, actor).kind)
    && words.every(word => line.text.toLowerCase().includes(word))
  const wiredVoices = new Set(review?.edges.filter(e => e.role === 'voice_reference').map(e => e.target))
  function actorOptions(shot: Shot) {
    return [...new Set(shot.characters)].filter(name => name && !emptyCast([name]) && name !== '指定说话人' && !/[()（）:：\r\n]/.test(name))
  }
  function speakerPicker(shot: Shot, line: ShotLine, index: number) {
    if (!onAssign || line.speaker || line.kind !== 'dialogue' || shot.mode === 'compiled') return
    const data = nodes.get(shot.id)?.data
    const prompt = data?.prompt
    if (!prompt || data.workspace_id || !prompt.includes('指定说话人')) return
    // 只改本镜原稿中唯一对应的占位符，不能用合并上游文本后的行号回写。
    const matches = [...prompt.matchAll(/^[ \t]*(?:台词|对白)[ \t]*[（(][ \t]*指定说话人[ \t]*[）)][ \t]*[：:][ \t]*(.+)$/gm)]
      .filter(m => m[1].trim() === line.text.trim())
    if (matches.length !== 1 || shot.lines.filter(l => !l.speaker && l.kind === 'dialogue' && l.text === line.text).length !== 1) return
    const options = actorOptions(shot)
    if (!options.length) return
    const at = matches[0].index! + matches[0][0].indexOf('指定说话人')
    return <select className="sf-review-assign" aria-label={'为第 ' + (index + 1) + ' 句指定说话人'} value=""
      onChange={e => {
        const name = e.currentTarget.value
        if (name) onAssign(shot.id, prompt, prompt.slice(0, at) + name + prompt.slice(at + '指定说话人'.length))
      }}>
      <option value="" disabled>选择说话人</option>
      {options.map(name => <option key={name} value={name}>{name}</option>)}
    </select>
  }
  function renderLine(line: ShotLine, index: number, shot?: ReviewRow) {
    const match = matches(line)
    const edit = match && (!actor || actor === line.speaker) && shot?.voiceEdits?.get(index)
    const options = edit && shot && !wiredVoices.has(shot.id) ? actorOptions(shot) : []
    const talk = line.kind === 'dialogue'
    const action = talk ? '改为心声，闭口留声' : '改为对白，开口说话'
    return <div className={'sf-review-line' + (match ? '' : ' is-context')} key={index}>
      {onAssign && shot && edit ? (
        <button type="button" className={'sf-review-cue' + (talk ? ' talk' : '')} title={action}
          aria-label={'第 ' + (index + 1) + ' 句' + line.speaker + action}
          onClick={e => {
            voiceFocus.current = e.currentTarget
            setKind('')
            onAssign(shot.id, edit.prompt, edit.toggle(), talk ? 'inner' : 'dialogue')
          }}>
          {cueForActor(line, actor).text}<ArrowLeftRight size={12} aria-hidden />
        </button>
      ) : <ShotCue line={line} actor={actor} />}
      <div>{onAssign && shot && edit && options.includes(line.speaker) && options.length > 1 ? (
        <select className="sf-review-speaker" aria-label={'改正第 ' + (index + 1) + ' 句说话人'}
          title="只改这句的说话人，保留台词和口型类型" value={line.speaker}
          onChange={e => {
            voiceFocus.current = e.currentTarget
            setSpeaker('')
            setActor('')
            onAssign(shot.id, edit.prompt, edit.assign(e.currentTarget.value))
          }}>
          {options.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      ) : line.speaker && <b>{line.speaker}　</b>}
        {highlight && match ? line.text.split(highlight).map((part, j) =>
          j % 2 ? <mark key={j}>{part}</mark> : part) : line.text}
        {line.planned && <time title="原稿标注的镜内时间">{lineTime(line.planned)}</time>}
        {shot && match && speakerPicker(shot, line, index)}
      </div>
    </div>
  }
  // 预演保留整镜的对手戏和原始时间码，台词本只提取选中的声音。
  const visible = scope?.filter(s => (!scene || s.scene === scene) && (!actor || s.characters.includes(actor))
    && (!byVoice || s.lines.some(matches)))
  const cueCount = visible?.reduce((count, s) => count + (byVoice ? s.lines.filter(matches).length : s.lines.length), 0) || 0
  const missing = visible?.filter(shot => shot.suggestions?.length) || []
  // 始终按整条时间线配对，不能把缺片或被筛掉的镜头两侧拼到一起。
  const listed = new Set(visible)
  const takes = items?.map((shot, i) => {
    const data = nodes.get(shot.id)?.data
    return data?.outputUrl && listed.has(shot) ? {
      number: i + 1, url: data.outputUrl, stale: data.status === 'stale', name: shot.label,
      scene: [shot.scene, shot.scene_time].filter(Boolean).join(' · '),
    } : null
  }) || []
  const cuts = takes.flatMap((after, i) => {
    const before = takes[i - 1]
    return before && after ? [{ before, after }] : []
  })
  const cut = cuts.find(pair => pair.before.number === cutNumber)
  function closeCut() {
    setCutNumber(0)
    requestAnimationFrame(() => {
      const body = cutButton.current?.closest('.sf-modal-body')
      if (body) body.scrollTop = cutScroll.current
      cutButton.current?.focus({ preventScroll: true })
    })
  }
  const options = new Map(visible?.map(shot => [shot.id, repairOptions(shot)]))
  const timings = visible?.flatMap(shot => {
    const duration = options.get(shot.id)?.duration
    return duration && duration > shot.duration ? [{ shot, duration }] : []
  }) || []
  function startPreview(row?: number) {
    if (!visible?.length) return
    const scroll = previewButton.current?.closest('.sf-modal-body')?.scrollTop || 0
    setPreview({ shots: previewShots(visible, nodes, JSON.parse(snapshot).edges), row, scroll })
  }
  async function copyScript() {
    const text = visible?.filter(s => s.lines.length).map(shot => [
      [clock(shot.start), shot.label, shot.scene, shot.scene_time].filter(Boolean).join('　'),
      ...shot.lines.filter(matches).map(line => {
        const time = line.planned ? '[' + lineTime(line.planned) + '] ' : ''
        if (!line.speaker && line.kind === 'dialogue') return time + '【说话人待确认】' + line.text
        const reaction = actor && actor !== line.speaker ? '【' + cueForActor(line, actor).text + '】' : ''
        return time + reaction + (line.speaker || '') + '（' + voices[line.kind] + '）' + line.text
      }),
    ].join('\n')).join('\n\n')
    if (!text) return
    if (await copyText(text)) onNotice('已复制当前列表的台词和口型标记')
    else toast.err('复制失败，可选中台词后手动复制')
  }
  if (cut && items) return (
    <Suspense fallback={<Modal open width={680} title="接戏对照" onClose={closeCut}>正在打开对照…</Modal>}>
      <ClipCutDialog cut={cut} cuts={cuts} onChoose={setCutNumber} onClose={closeCut}
        onLocate={n => onLocate(items[n - 1].id)} />
    </Suspense>
  )
  if (batch && onConnect && review?.snapshot === snapshot) return (
    <BatchReferences shots={missing} room={CANVAS_SAVE_EDGE_LIMIT - review.edges.length} onConnect={onConnect} onBack={() => {
      setBatch(false)
      requestAnimationFrame(() => batchButton.current?.focus())
    }} />
  )
  if (preview) return (
    <Modal open width={1000} title="顺序预演" sub="按合片顺序播放，点参考图可跨镜对照，点画面放大" onClose={back}>
      <CanvasShotPreview shots={preview.shots} start={preview.row} renderLine={(line, i) => renderLine(line, i)}
        onBack={back} onLocate={onLocate} onMark={onMark} />
    </Modal>
  )
  return (
    <Modal open width={680} title="连戏检查" sub={notice || '按合片顺序排列，估算中英文台词时长，不消耗生成额度'} onClose={onClose}>
      <div role="status" className="sf-review-notice">{notice}</div>
      {error ? <div className="sf-review-error" role="alert">
        {error}<button type="button" className="sf-btn" onClick={() => setRetry(n => n + 1)}>重试</button>
      </div> : !items ? <div role="status">正在核对各镜头…</div> : !items.length ? (
        <div role="status">当前画布没有可检查的视频生成节点。</div>
      ) : (
        <ClipReferenceBox className="sf-shot-review" aria-busy={review.snapshot !== snapshot} inert={review.snapshot !== snapshot}>
          <div className="sf-review-filter" role="group" aria-label="筛选镜头">
            <button type="button" aria-pressed={scope === items} onClick={() => setFilter('all')}>全部 {items.length}</button>
            <button type="button" aria-pressed={scope === flagged} onClick={() => setFilter('warnings')}
              disabled={!flagged.length}>有提醒 {flagged.length}</button>
            {changed.length > 0 && <button type="button" aria-pressed={scope === changed}
              onClick={() => setFilter('changed')}>
              {hasVoiceChange ? (hasImageChange ? '图像或音色变化' : '音色样本变化') : '参考图变化'} {changed.length}
            </button>}
            {picked.length > 0 && picked.length < items.length && <button type="button" aria-pressed={scope === picked}
              onClick={() => setFilter('selected')}>已选 {picked.length}</button>}
            {onConnect && missing.length > 1 && <button type="button" ref={batchButton}
              onClick={() => setBatch(true)}>批量补图 · {missing.length} 镜</button>}
            {cuts.length > 0 && <button type="button" ref={cutButton} title="对照相邻成片的尾帧与首帧，播放切点前后各两秒"
              onClick={e => {
                cutScroll.current = e.currentTarget.closest('.sf-modal-body')?.scrollTop || 0
                const near = cuts.find(c => selected.has(items[c.before.number - 1].id) || selected.has(items[c.after.number - 1].id))
                setCutNumber((near || cuts[0]).before.number)
              }}>接戏对照</button>}
            <button type="button" title="复制列表中已识别的台词、时间和口型标记"
              onClick={copyScript} disabled={!cueCount}><Copy size={14} />复制台词本</button>
            <button type="button" ref={previewButton} title="按合片顺序预演当前列表"
              disabled={!visible?.length} onClick={() => startPreview()}><Play size={14} />顺序预演</button>
          </div>
          {(showVoices || showActors || scenes.size > 1 || byShot || lines.length > 1 || query) && (
            <div className="sf-review-cues" role="group" aria-label="筛选台词">
              {(scenes.size > 1 || scene) && <select aria-label="按场景筛选" value={scene} onChange={e => setScene(e.target.value)}>
                <option value="">全部场景</option>
                {Array.from(scenes, name => <option key={name} value={name}>{name}</option>)}
              </select>}
              {(showActors || actor) && <select aria-label="按出镜角色筛选" title="观察角色在场时每句话的口型，包括听者反应"
                value={actor} onChange={e => { setActor(e.target.value); setKind('') }}>
                <option value="">全部出镜角色</option>
                {Array.from(actors, name => <option key={name} value={name}>看 {name}</option>)}
              </select>}
              {showVoices && <select aria-label="按说话人筛选" value={speaker} onChange={e => setSpeaker(e.target.value)}>
                <option value="">全部说话人</option>
                {Array.from(speakers, name => <option key={name} value={name}>{name}</option>)}
              </select>}
              {showVoices && <select aria-label="按口型筛选" value={kind} onChange={e => setKind(e.target.value)}>
                <option value="">全部口型</option>
                {Array.from(kinds, ([key, text]) => <option key={key} value={key}>{text}</option>)}
              </select>}
              {(lines.length > 1 || query) && <label className="sf-review-search">
                <Search size={14} aria-hidden />
                <input type="search" aria-label="搜索台词" placeholder="搜台词，空格分词" maxLength={100}
                  value={query} onChange={e => setQuery(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Escape' && query && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                      e.preventDefault()
                      e.stopPropagation()
                      setQuery('')
                    }
                  }} />
              </label>}
              <span role="status">{visible?.length ? visible.length + ' 镜 · ' + cueCount + ' 句' : byShot ? '没有符合条件的镜头' : '当前范围无匹配台词'}</span>
              {(byShot || byVoice) && <button type="button" aria-label={byShot ? '清除筛选' : '清除台词筛选'}
                onClick={() => { setActor(''); setScene(''); setSpeaker(''); setKind(''); setQuery('') }}>清除</button>}
              {byVoice && cueCount > 0 && <small>复制匹配台词，预演整镜</small>}
            </div>
          )}
          {onRepair && timings.length > 1 && (
            <BatchTiming key={JSON.stringify(timings.map(t => [t.shot.id, t.duration]))} plan={timings} onApply={onRepair} />
          )}
          {visible?.map((shot, i) => (
            <article key={shot.id} aria-label={shot.label}>
              <div className="sf-review-head">
                <button type="button" className="sf-review-start" title="从这里开始预演" aria-label={'从' + shot.label + '开始预演'}
                  onClick={() => startPreview(i)}><Play size={13} /><time>{clock(shot.start)}</time></button>
                <strong title={shot.label}>{shot.label}</strong>
                <span>{shot.duration > 0 && shot.duration + ' 秒'}</span>
                <button type="button" aria-label={'定位' + shot.label} onClick={() => onLocate(shot.id)}>
                  定位镜头 <ArrowUpRight size={14} />
                </button>
              </div>
              <div className="sf-review-meta">
                {[shot.scene, shot.scene_time, shot.characters.join('、'), shot.transition,
                  shot.speech_seconds > 0 && '台词约 ' + shot.speech_seconds + ' 秒'].filter(Boolean).join(' · ')}
              </div>
              {shot.lines.length ? shot.lines.map((line, i) => renderLine(line, i, shot)) : <div className="sf-review-meta">
                {shot.mode === 'silent' ? '无人声' : shot.mode === 'singing' ? '演唱模式'
                  : shot.mode === 'compiled' ? '已编译的提示词，请在原稿核对口型' : '未识别到明确台词'}
              </div>}
              {shot.warnings.map((text, i) => {
                const issue = shot.reference_issues?.find(r => r.index === i)
                const replacement = issue && review?.replacements.get(issue.edge)
                const data = issue && nodes.get(issue.source)?.data
                const script = data?.nodeType === 'prompt'
                const url = data?.previewUrl || data?.asset_url || (typeof data?.preview_url === 'string' && data.preview_url)
                return <div key={i} className="sf-review-warning">
                  {url && issue ? <img src={thumbUrl(url, 120)} alt="" loading="lazy" data-preview-url={url}
                    data-preview-title={issue.name} data-preview-hint="当前引用，核对后可仅移除本镜连线" /> : <TriangleAlert size={14} />}
                  <span>{text}</span>
                  {issue && <div className="sf-review-warning-actions">
                    {replacement && onReuse && <button type="button" className="sf-review-light"
                      data-preview-title={replacement.name} data-preview-url={replacement.url} data-preview-hint="只更换本镜的场景图"
                      aria-label={'改用' + replacement.name}
                      onClick={() => onReuse({ kind: 'scene', name: replacement.name, from: replacement.id, to: issue.source,
                        edge: issue.edge, canReuse: true, switchLight: true }, shot.id)}>
                      <img src={thumbUrl(replacement.url, 80)} loading="lazy" alt="" />改用{replacement.light}景
                    </button>}
                    {script && <button type="button" className="sf-review-source"
                      aria-label={'查看上游文本' + issue.name} title={data?.prompt}
                      onClick={() => onLocate(issue.source)}>查看原文</button>}
                    {issue.edge && onDetach && <button type="button"
                      aria-label={script ? '断开本镜与' + issue.name + '的文本连线' : '移除本镜对' + issue.name + '的引用'}
                      title={script ? '只断开这条文本连线，原文和其他连线保留，可撤销' : '只断开这条参考图连线，保留素材和提示词，可撤销'}
                      onClick={() => onDetach(shot.id, issue.source, issue.edge)}>{script ? '断开文本' : '移除引用'}</button>}
                  </div>}
                </div>
              })}
              {repairs(shot)}
              {changes?.get(shot.id)?.map(change => change.kind === 'voice' ? (
                <div key={change.edge} className="sf-review-change">
                  <strong>音色样本 · {change.name}</strong>
                  <div>
                    <VoicePlayButton size="md" url={change.previousUrl} label={change.previous + '的' + change.name} stopOnUnmount />
                    <span title={change.previous}>{change.previous}</span>
                  </div>
                  <div>
                    <VoicePlayButton size="md" url={change.currentUrl} label={'本镜的' + change.name} stopOnUnmount />
                    <span>本镜</span>
                  </div>
                  {onReuse && change.canReuse && <button type="button" aria-label={change.name + '沿用上次音色'}
                    title="只替换这个角色的音频连线，保留原台词和口型设置，可撤销"
                    onClick={() => onReuse(change, shot.id)}>沿用上次音色</button>}
                </div>
              ) : (
                <div key={change.edge} className="sf-review-change">
                  <strong>{change.kind === 'character' ? '角色' : change.kind === 'scene' ? '场景' : '道具'} · {change.name}</strong>
                  <div data-preview-url={change.previousUrl} data-preview-title={change.name} data-preview-hint={change.previous}>
                    <img loading="lazy" src={thumbUrl(change.previousUrl, 220)} alt={change.previous + '的' + change.name} />
                    <span title={change.previous}>{change.previous}</span>
                  </div>
                  <div data-preview-url={change.currentUrl} data-preview-title={change.name} data-preview-hint={shot.label}>
                    <img loading="lazy" src={thumbUrl(change.currentUrl, 220)} alt={'本镜的' + change.name} />
                    <span>本镜</span>
                  </div>
                  {onReuse && change.canReuse && <button type="button" aria-label={change.name + '沿用前图'}
                    title="只替换本镜这一条参考连线，可撤销" onClick={() => onReuse(change, shot.id)}>沿用前图</button>}
                </div>
              ))}
              {onConnect && shot.suggestions && (
                <div className="sf-review-refs">
                  {shot.suggestions.map(ref => <span key={ref.id} data-preview-url={ref.url}
                    data-preview-title={ref.name} data-preview-hint="待补入的参考图">
                    <img loading="lazy" src={thumbUrl(ref.url, 80)} alt="" />{ref.name}
                  </span>)}
                  <button type="button" title="只补入本镜尚未连接的同名素材，保留原有首尾帧、台词和音色"
                    onClick={() => onConnect([{ target: shot.id, sources: shot.suggestions!.map(ref => ref.id) }])}>
                    补入 {shot.suggestions.length} 张参考图
                  </button>
                </div>
              )}
            </article>
          ))}
        </ClipReferenceBox>
      )}
    </Modal>
  )
}
