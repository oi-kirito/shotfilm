import { useMemo, useState } from 'react'
import { thumbUrl } from '../lib/api'
import { CANVAS_SAVE_EDGE_LIMIT, resolveShotReferences, splitStoryboard, turnDurations } from '../lib/canvasStoryboard'
import type { CanvasGraphNodeData } from '../lib/types'
import ClipReferenceBox from '../pages/comic-workspace/ClipReferenceBox'
import Modal from './Modal'
import './CanvasStoryboardDialog.css'

export type StoryboardNode = { data: CanvasGraphNodeData; inputs: string[] }
type Props = {
  source: string
  assets: { id: string; data: CanvasGraphNodeData }[]
  nodeCount: number
  edgeCount: number
  onCreate: (nodes: StoryboardNode[]) => void
  onClose: () => void
}

export default function CanvasStoryboardDialog({ source, assets, nodeCount, edgeCount, onClose, onCreate }: Props) {
  const { intro, shots: parsed, byDialogue, scenes } = useMemo(() => splitStoryboard(source, assets), [source, assets])
  const all = { from: '1', to: String(parsed.length), start: 0, end: parsed.length, error: '' }
  const [range, setRange] = useState(all)
  function changeRange(from: string, to: string) {
    const start = Number(from) - 1, end = Number(to)
    const outOfRange = [start + 1, end].some(n => !Number.isInteger(n) || n < 1 || n > parsed.length)
    const error = outOfRange ? '请输入 1 至 ' + parsed.length + ' 之间的镜头序号。'
      : start >= end ? '起始镜头不能晚于结束镜头。' : ''
    // 数字输入到一半时保留上一次的预览，避免弹窗缩小导致输入框跳动。
    setRange(error ? { ...range, from, to, error } : { from, to, start, end, error })
  }
  const [looks, setLooks] = useState<Record<string, Record<string, string>>>({})
  const [durations, setDurations] = useState<Record<string, string>>({})
  const [separate, setSeparate] = useState<Record<number, boolean>>({})
  const invalid = (value: string) => !Number.isInteger(Number(value)) || Number(value) < 2 || Number(value) > 30
  // 按原稿顺序截取。镜头可能跳号，修改范围时也要保留每一镜选过的造型和时长。
  const shots = parsed.slice(range.start, range.end).flatMap((original, i) => {
    const sourceIndex = range.start + i
    const split = separate[sourceIndex]
    const parts = split ? original.turns : [original]
    const budget = Number(durations[sourceIndex] ?? original.seconds ?? 5)
    const timing = original.turns.length ? turnDurations(original.turns, budget) : []
    const suggested = timing.reduce((sum, n, j) => sum + Number(durations[sourceIndex + '-' + j] ?? n), 0)
    return parts.map((shot, part) => {
      const index = split ? sourceIndex + '-' + part : String(sourceIndex)
      const chosen = split ? { ...looks[sourceIndex], ...looks[index] } : looks[index]
      return {
        ...shot, index, sourceIndex, part, chosen, baseRefs: shot.references,
        split, original, suggested,
        seconds: split ? timing[part] : shot.seconds,
        ...(chosen && resolveShotReferences(shot.slots, chosen)),
      }
    })
  })
  const unassigned = new Map<string, string[]>()
  shots.forEach(shot => {
    if (shot.error || shot.references.length >= 9) return
    for (const { key } of shot.choices) {
      if (shot.chosen?.[key] !== undefined) continue
      if (!unassigned.has(key)) unassigned.set(key, [])
      unassigned.get(key)!.push(shot.index)
    }
  })

  function choose(indices: string[], key: string, id: string) {
    const next = { ...looks }
    for (const i of indices) next[i] = { ...looks[i], [key]: id }
    setLooks(next)
  }
  const [ratio, setRatio] = useState('9:16')
  const [link, setLink] = useState(true)
  const [extend, setExtend] = useState(false)
  const changes = shots.map(shot => {
    const original = Math.ceil(shot.seconds ?? 5)
    if (shot.error || durations[shot.index] !== undefined || invalid(String(original)) ||
      shot.speechSeconds <= original + 0.5 || shot.speechSeconds > 30) return 0
    return Math.ceil(shot.speechSeconds) - original
  })
  const count = changes.filter(Boolean).length
  const seconds = shots.map((shot, i) =>
    durations[shot.index] ?? String(Math.ceil(shot.seconds ?? 5) + (extend ? changes[i] : 0)))
  const total = seconds.reduce((sum, n) => sum + Number(n), 0)
  const links = shots.reduce((sum, shot) => sum + shot.references.length, 0)
  const gap = parsed.some((shot, i) => shot.number !== i + 1)
  const tooMany = shots.length + nodeCount > 1000
  const error = range.error || (tooMany ? '画布还可添加 ' + Math.max(0, 1000 - nodeCount) + ' 个节点，请缩小范围。'
    : link && links + edgeCount > CANVAS_SAVE_EDGE_LIMIT ? '连线过多，请缩小范围或关闭自动连接。'
    : shots.some(shot => shot.error) ? '请返回原文修正标出的镜头。'
    : seconds.some(invalid) ? '时长请填 2 到 30 的整数。' : '')

  function create() {
    if (error || !shots.length) return
    onCreate(shots.map((shot, i) => ({
      inputs: link ? shot.references.map(item => item.id) : [],
      data: {
        label: shot.label, prompt: shot.prompt, source_prompt: shot.prompt, optimization_status: 'edited',
        params: {
          ratio, resolution: '720p', duration: Number(seconds[i]), reference_scope: 'direct',
          ...shot.params, generate_audio: shot.params.dialogue ? true : undefined,
        },
      },
    })))
  }

  return (
    <Modal open title={byDialogue ? '按台词拆镜' : '按镜头创建视频节点'}
      sub={byDialogue ? '按语速估时，保留原文，不出片' : '保留原文，不自动生成视频'} width={660} onClose={onClose}
      footer={<>
        <span className="sf-split-total" role="status" data-error={error ? '' : undefined}>{error || shots.length + ' 镜 · ' + total + ' 秒'}</span>
        <button type="button" className="sf-btn" onClick={onClose}>取消</button>
        <button type="button" className="sf-btn primary" disabled={Boolean(error)} onClick={create}>创建 {shots.length} 个节点</button>
      </>}>
      <ClipReferenceBox className="sf-split-shots">
        <div className="sf-split-controls">
          <div role="group" aria-label="画幅">
            {['9:16', '16:9'].map(r => <button key={r} type="button" aria-pressed={ratio === r} onClick={() => setRatio(r)}>{r}</button>)}
          </div>
          {(links > 0 || shots.some(s => s.choices.length)) && <label><input type="checkbox" checked={link} onChange={e => setLink(e.target.checked)} />自动连接同名素材 · {link ? links : 0} 条连线</label>}
        </div>
        <div className="sf-split-range" role="group" aria-label="本次创建范围">
          原稿第
          <input type="number" className="sf-input" inputMode="numeric" aria-label="从原稿第几镜开始" min="1" max={parsed.length}
            value={range.from} aria-invalid={!!range.error} onFocus={e => e.target.select()} onChange={e => changeRange(e.target.value, range.to)} />
          至
          <input type="number" className="sf-input" inputMode="numeric" aria-label="到原稿第几镜结束" min="1" max={parsed.length}
            value={range.to} aria-invalid={!!range.error} onFocus={e => e.target.select()} onChange={e => changeRange(range.from, e.target.value)} />
          镜
          <button type="button" aria-label="选取全部镜头" disabled={range.from === all.from && range.to === all.to}
            onClick={() => setRange(all)}>全部 {parsed.length} 镜</button>
          {scenes.some(s => s.end - s.start < parsed.length) && (
            <select className="sf-input" aria-label="按场次选镜"
              value={range.error ? -1 : scenes.findIndex(s => s.start === range.start && s.end === range.end)}
              onChange={e => {
                const scene = scenes[Number(e.target.value)]
                changeRange(String(scene.start + 1), String(scene.end))
              }}>
              <option value={-1} disabled>按场次选镜 · {scenes.length} 场</option>
              {scenes.map((scene, i) => (
                <option value={i} key={scene.start}>{scene.title} · {scene.end - scene.start} 镜</option>
              ))}
            </select>
          )}
        </div>
        {!tooMany && (count > 1 || (extend && count > 0)) && (
          <label className="sf-split-extend" title="只延长当前范围内未手动改过、且估时不超过 30 秒的镜头">
            <input type="checkbox" checked={extend} onChange={e => setExtend(e.target.checked)} />
            按语速延长 {count} 镜 · 共增加 {changes.reduce((sum, n) => sum + n, 0)} 秒
          </label>
        )}
        {(intro || gap) && <div className="sf-split-notes">
          {gap && <span>保留原镜号</span>}
          {intro && (intro.length <= 30 && !intro.includes('\n') ? <span>仅留在原文 · {intro}</span>
            : <details><summary>开头说明仅保留在原文</summary>{intro}</details>)}
        </div>}
        {tooMany && shots.some(s => s.split) && <div className="sf-split-turns">
          <button type="button" onClick={() => setSeparate({})}>全部合回原镜头</button>
        </div>}
        {!tooMany && shots.map((shot, i) => (
          <section key={shot.sourceIndex + ':' + shot.part} aria-label={shot.label}>
            <div className="sf-split-head">
              <strong>{shot.label}</strong>
              {shot.voiceLabel && <span>{shot.voiceLabel}</span>}
              <label>
                {extend && changes[i] ? '按语速 +' + changes[i] + ' 秒'
                  : (shot.seconds ?? 5) !== Number(seconds[i]) ? (byDialogue ? '建议 ' : '原 ') + (shot.seconds ?? 5) + ' 秒' : null}
                <input aria-label={shot.label + ' 时长'} className="sf-input" type="number" min="2" max="30" step="1"
                  value={seconds[i]} aria-invalid={invalid(seconds[i])} onChange={e => setDurations({ ...durations, [shot.index]: e.target.value })} />秒
              </label>
            </div>
            {shot.error && <b>{shot.error}</b>}
            {shot.part === 0 && shot.original.turns.length > 1 && (
              <div className="sf-split-turns">
                <button type="button" disabled={!shot.split && invalid(seconds[i])}
                  onClick={() => setSeparate({ ...separate, [shot.sourceIndex]: !shot.split })}>
                  {shot.split ? '合回' + shot.original.label : '按开口顺序拆成 ' + shot.original.turns.length + ' 镜'}
                </button>
                <span>{shot.split ? '已按说话人和口型拆开，可逐镜改时长'
                  : (shot.suggested > 0 ? '共 ' + shot.suggested + ' 秒 · ' : '') + '每镜最多一人开口，心声单独成镜'}</span>
              </div>
            )}
            <div className="sf-split-script">{shot.prompt}</div>
            {!shot.error && !invalid(seconds[i]) && shot.speechSeconds > Number(seconds[i]) + 0.5 && (
              <div className="sf-split-timing" title="台词按每秒约 4.5 个汉字或数字、2.5 个英文词估算，另留 0.8 秒">
                <span>台词约 {shot.speechSeconds} 秒，可能说不完</span>
                {shot.speechSeconds > 30 ? <span>建议拆成多镜</span> : (
                  <button type="button" onClick={() => setDurations({ ...durations, [shot.index]: String(Math.ceil(shot.speechSeconds)) })}>
                    改为 {Math.ceil(shot.speechSeconds)} 秒
                  </button>
                )}
              </div>
            )}
            {link && shot.baseRefs.length > 0 && <div className="sf-split-images">
              {shot.baseRefs.map(ref => <span key={ref.id} data-preview-url={ref.url} data-preview-title={ref.name}
                data-preview-hint={shot.label + ' · 已选参考图'}><img loading="lazy" src={thumbUrl(ref.url, 80)} alt="" />{ref.name}</span>)}
            </div>}
            {link && shot.choices.map(({ key, name, kind, options }) => {
              const chosen = shot.chosen?.[key]
              const others = unassigned.get(key) || []
              const full = !chosen && shot.references.length >= 9
              const title = (kind === 'character' ? '角色' : kind === 'scene' ? '场景' : '道具') + ' · ' + name
              return (
                <div key={key} className="sf-split-choice" role="group" aria-label={title}>
                  <div>
                    <strong>{title}</strong>
                    <span>{full ? '已满 9 张' : chosen ? '再次点击可取消' : '有同名素材，请选图或留空'}</span>
                    {chosen && others.length > 0 && (
                      <button type="button" onClick={() => choose(others, key, chosen)}>沿用到另 {others.length} 镜</button>
                    )}
                  </div>
                  {options.map(({ id, url }, index) => (
                    <button type="button" key={id} aria-pressed={id === chosen} disabled={full}
                      data-preview-url={url} data-preview-title={title} data-preview-hint={shot.label + ' · 参考图 ' + (index + 1)}
                      aria-label={name + ' · 参考图 ' + (index + 1)} onClick={() => choose([shot.index], key, id === chosen ? '' : id)}>
                      <img loading="lazy" src={thumbUrl(url, 180)} alt="" />
                      {id === chosen && <span aria-hidden="true">✓</span>}
                    </button>
                  ))}
                </div>
              )
            })}
            {link && shot.unavailable.length > 0 && <p>未连图 · {shot.unavailable.join('、')}</p>}
          </section>
        ))}
      </ClipReferenceBox>
    </Modal>
  )
}
