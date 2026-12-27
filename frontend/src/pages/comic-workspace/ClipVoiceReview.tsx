import { useRef, useState } from 'react'
import { Repeat2 } from 'lucide-react'
import Modal from '../../components/Modal'
import VoicePlayButton from '../../components/VoicePlayButton'
import { copyText } from '../../lib/clipboard'
import { useToast } from '../../lib/store'
import { shotWindows, voiceShots, type ShotReplay } from '../../lib/shotReplay'
import { cueLabels } from '../../lib/shotSpeech'
import type { Clip, Fragment, ProjectAsset, Voice } from '../../lib/types'
import { uploadedVoiceUrl } from '../../lib/voicePlayer'
import { sources, useVoiceCheck, type Review } from './useVoiceCheck'
import EpisodeLinePlayer, { type LineTake } from './EpisodeLinePlayer'
import './ClipVoiceReview.css'

type EpisodeClip = Pick<Review, 'error' | 'voices' | 'items'> & { id: string; index: number }
type EpisodeReview = Pick<Review, 'model' | 'note'> & { clips: EpisodeClip[] }
type Timeline = Map<number, { clip?: Clip; fragments: Fragment[] }>
const clipLabel = (index: number) => '片段 ' + String(index).padStart(2, '0')

function overrun(item: Review['items'][number]) {
  return item.duration ? Math.round((item.speech_seconds - item.duration) * 10) / 10 : 0
}

function episodeRows(clips: EpisodeClip[], assets: ProjectAsset[], voices: Voice[], filter: string) {
  // 同一角色可能有不同称呼。按角色素材归并，音色按实际样本归并。
  const names = new Map(assets.map(asset => [asset.id, asset.name]))
  const uploads = new Map(assets.map(asset => [asset.id, uploadedVoiceUrl(asset)]))
  const sampleKey = (ref: Review['voices'][number]) =>
    ref.source === 'upload' && ref.asset_id ? uploads.get(ref.asset_id) : ref.voice_key
  const samples = new Map(voices.map(voice => [voice.key, voice.name]))
  const roles = new Map<string, Map<string, string>>()
  const keys = new Map<string, Set<string>>()
  for (const clip of clips) for (const ref of clip.voices) {
    const who = ref.asset_id || ref.speaker
    if (!names.has(who)) names.set(who, ref.speaker)
    const key = sampleKey(ref)
    if (!key) continue
    if (!roles.has(key)) roles.set(key, new Map())
    if (!keys.has(who)) keys.set(who, new Set())
    roles.get(key)!.set(who, names.get(who) || ref.speaker)
    keys.get(who)!.add(key)
  }
  const speakers = new Map<string, string>()
  const rows = clips.map(clip => {
    const warnings = new Set<string>()
    const owners = new Map<string, string>()
    for (const ref of clip.voices) {
      const who = ref.asset_id || ref.speaker
      for (const name of [ref.speaker, ...(ref.aliases || [])]) owners.set(name, who)
      if (filter && filter !== who) continue
      const key = sampleKey(ref)
      const cast = key && roles.get(key)
      if (key && cast && cast.size > 1) {
        const list = [...cast.values()]
        const people = list.length > 3 ? list.slice(0, 3).join('、') + '等 ' + list.length + ' 人' : list.join('、')
        warnings.add(people + '共用音色「' + (ref.source === 'upload' ? '上传的声音' : samples.get(key) || key) + '」')
      }
      const count = keys.get(who)?.size || 0
      if (count > 1) warnings.add((names.get(who) || ref.speaker) + '在本集使用了 ' + count + ' 种音色')
    }
    const items = clip.items.flatMap(item => {
      const turns = item.lines.map(line => {
        const speaker = line.speaker || '旁白'
        const who = owners.get(speaker) || speaker
        speakers.set(who, names.get(who) || speaker)
        return { ...line, speaker, match: !filter || filter === who }
      })
      const lines = turns.filter(turn => turn.match)
      if (!lines.length) return []
      const extra = overrun(item)
      if (extra > 0.5) warnings.add(item.label + ' 台词预计超出 ' + extra + ' 秒')
      return [{ index: item.index, label: item.label, lines, turns }]
    })
    const lines = items.flatMap(item => item.lines)
    const cast = [...new Set(lines.map(line => line.speaker))]
    return { ...clip, items, cast, count: lines.length, warnings: [...warnings] }
  }).filter(row => !filter || row.count)
  return { rows, speakers }
}

function EpisodeVoices({ path, model, assets, voices, timeline, onLocate }: {
  path: string; model: string; assets: ProjectAsset[]; voices: Voice[]; timeline: Timeline
  onLocate: (id: string) => void
}) {
  const { review, error, retry } = useVoiceCheck<EpisodeReview>(path, model)
  const [onlyIssues, setOnlyIssues] = useState(false)
  const [speaker, setSpeaker] = useState('')
  const [watch, setWatch] = useState('')
  const watchButton = useRef<HTMLButtonElement>(null)
  const toast = useToast()
  if (error) return <div role="alert">{error} <button type="button" onClick={retry}>重试</button></div>
  if (!review) return <div role="status">正在核对本集分镜…</div>
  if (!review.clips.length) return <p>本集还没有片段。</p>
  const { rows: selected, speakers } = episodeRows(review.clips, assets, voices, speaker)
  const issues = selected.filter(row => row.error || row.warnings.length)
  const visible = onlyIssues ? issues : selected
  const takes: LineTake[] = []
  let missing = 0
  for (const row of visible) {
    const group = timeline.get(row.index)
    const clip = group?.clip
    if (!group || !clip?.video_url || clip.id !== row.id) {
      missing += row.items.length
      continue
    }
    const ranges = shotWindows(voiceShots(clip.shots || [], group.fragments), group.fragments)
    for (const item of row.items) {
      const range = ranges[item.index]
      if (range) takes.push({
        ...range, id: row.id + '/' + item.index, url: clip.video_url, stale: clip.video_status === 'stale',
        label: clipLabel(row.index) + ' · ' + item.label, lines: item.turns,
      })
      else missing++
    }
  }
  const position = takes.findIndex(t => t.id === watch)
  if (position >= 0) return <EpisodeLinePlayer takes={takes} position={position} missing={missing} onPick={id => {
    setWatch(id)
    if (!id) requestAnimationFrame(() => watchButton.current?.focus())
  }} />
  const count = selected.reduce((sum, row) => sum + row.count, 0)
  async function copyBook() {
    const book = selected.filter(row => row.count).map(row => [
      clipLabel(row.index),
      ...row.items.flatMap(item => [item.label, ...item.lines.map(line =>
        line.speaker + '（' + cueLabels[line.kind] + '）' + line.text)]),
    ].join('\n')).join('\n\n')
    if (await copyText(book)) toast.ok('已复制' + (speakers.get(speaker) || '本集') + ' ' + count + ' 句台词和口型标记')
    else toast.err('复制失败，请检查浏览器剪贴板权限')
  }
  return <>
    <div className="sh-voice-meta">
      <strong>{selected.length} 段 · {count} 句</strong><span>{review.model}</span>
      {takes.length > 0 && <button type="button" ref={watchButton} onClick={() => setWatch(takes[0].id)}>
        <Repeat2 size={14} />逐镜对词 · {takes.length} 镜
      </button>}
      <button type="button" disabled={!count} onClick={copyBook}>{speaker ? '复制角色台词' : '复制本集台词本'}</button>
    </div>
    <div className="sh-voice-meta sh-voice-filter">
      <select aria-label="筛选说话人" value={speaker} onChange={e => { setSpeaker(e.target.value); setOnlyIssues(false) }}>
        <option value="">全部说话人</option>
        {[...speakers].map(([key, name]) => <option key={key} value={key}>{name}</option>)}
      </select>
      <span>已保存分镜 · 按中英文语速估算</span>
      <button type="button" disabled={!issues.length} aria-pressed={onlyIssues}
        onClick={() => setOnlyIssues(!onlyIssues)}>只看提醒 {issues.length}</button>
    </div>
    {review.note && <p>{review.note}</p>}
    {visible.map(row => (
      <section key={row.id} className="sh-voice-episode">
        <header>
          <strong>{clipLabel(row.index)}</strong>
          <span>{row.count ? row.count + ' 句' : '无标注台词'}</span>
          <button type="button" aria-label={'定位' + clipLabel(row.index)} onClick={() => onLocate(row.id)}>定位片段</button>
        </header>
        {row.count > 0 && <details key={speaker} open={!!speaker}>
          <summary>{row.cast.join('、')} <span>展开台词</span></summary>
          {row.items.map((item, i) => item.lines.map((line, j) =>
            <div className="sh-voice-line" key={i + '-' + j}>
              <span data-kind={line.kind}>{cueLabels[line.kind]}</span>
              <div><b>{line.speaker}</b> · {item.label}<p>{line.text}</p></div>
            </div>))}
        </details>}
        {row.error && <p role="alert">{row.error}</p>}
        {row.warnings.map(msg => <p key={msg} className="sh-voice-warning">{msg}</p>)}
      </section>
    ))}
  </>
}

export default function ClipVoiceReview({ projectId, episodeId, onLocate, clip, fragments, timeline, model, assets, voices, edited, onReplay, onClose }: {
  projectId: string
  episodeId: string | null
  onLocate: (id: string) => void
  clip: Clip
  fragments: Fragment[]
  timeline: Timeline
  model: string
  assets: ProjectAsset[]
  voices: Voice[]
  edited: boolean
  onReplay?: (shot: ShotReplay) => void
  onClose: () => void
}) {
  const [episode, setEpisode] = useState(false)
  const { review, error, retry } = useVoiceCheck<Review>(`/projects/${projectId}/clips/${clip.id}/voice-check`, model)

  const windows = shotWindows(voiceShots(clip.shots || [], fragments), fragments)
  const slots = new Map(review?.voices.flatMap((v, i) =>
    [v.speaker, ...(v.aliases || [])].map(name => [name, i + 1] as const)))
  return (
    <Modal open width={680} title={'台词与音色 · ' + (episode ? '本集' : clipLabel(clip.index))} onClose={onClose}>
      <div className="sh-voice-review">
        {episodeId && <div className="sh-voice-scope" role="group" aria-label="核对范围">
          <button type="button" aria-pressed={!episode} onClick={() => setEpisode(false)}>本片段</button>
          <button type="button" aria-pressed={episode} onClick={() => setEpisode(true)}>本集核对</button>
        </div>}
        {episode && episodeId ? <EpisodeVoices path={`/projects/${projectId}/episodes/${episodeId}/voice-check`}
          model={model} assets={assets} voices={voices} timeline={timeline} onLocate={onLocate} />
          : error ? <div role="alert">{error} <button type="button" onClick={retry}>重试</button></div>
          : !review ? <div role="status">正在核对分镜…</div> : <>
            <div className="sh-voice-meta">
              <strong>参考音频 {review.voices.length}</strong><span>{review.model}</span>
            </div>
            {review.note && <p>{review.note}</p>}
            {review.error && <p role="alert">{review.error}</p>}
            {review.voices.length > 0 && <div className="sh-voice-refs">
              {review.voices.map((v, i) => {
                const asset = assets.find(a => a.id === v.asset_id)
                const sample = voices.find(voice => voice.key === v.voice_key)
                const url = v.source === 'upload' && asset ? uploadedVoiceUrl(asset) : sample?.sample_url
                const label = sample?.name || v.voice_key || sources[v.source]
                return (
                  <div key={v.speaker}>
                    <span className="sh-voice-slot">{i + 1}</span>
                    <span className="sh-voice-name">
                      <b title={v.speaker}>{v.speaker}</b>
                      <small title={sources[v.source]}>{label === v.speaker ? sources[v.source] : label}</small>
                    </span>
                    {url && <VoicePlayButton url={url} label={v.speaker + ' · ' + label} stopOnUnmount />}
                  </div>
                )
              })}
            </div>}
            {edited && <p>按已保存的分镜核对。完整提示词有手动修改，请对照确认台词。</p>}
            {!review.items.length && <p>这段分镜没有标明台词。可用「角色名（心声）：台词」标记只出声、不开口的内容。</p>}
            {review.items.map(item => {
              const range = windows[item.index]
              const extra = overrun(item)
              return (
                <section key={item.index} aria-label={item.label}>
                  <header>
                    <strong>{item.label}</strong>
                    {item.speech_seconds > 0 && <span>台词约 {item.speech_seconds} 秒{item.duration ? ' / ' + item.duration + ' 秒' : ''}</span>}
                    {extra > 0.5 ? <em>超出 {extra} 秒</em> : null}
                    {range && onReplay && <button type="button" aria-label={'复看' + item.label}
                      onClick={() => onReplay({ ...range, label: item.label, index: item.index })}>
                      <Repeat2 size={14} />复看
                    </button>}
                  </header>
                  {item.lines.map((line, i) => {
                    const owner = line.kind === 'broadcast' || !line.speaker ? '旁白' : line.speaker
                    const slot = slots.get(owner)
                    return (
                      <div className="sh-voice-line" key={i}>
                        <span data-kind={line.kind}>{cueLabels[line.kind]}</span>
                        <div>
                          {slot && <span className="sh-voice-slot">{slot}</span>}
                          <b>{line.speaker || owner}</b>
                          {!slot && !review.note && !review.error && <small>无专属音色</small>}
                          <p>{line.text}</p>
                        </div>
                      </div>
                    )
                  })}
                </section>
              )
            })}
          </>}
      </div>
    </Modal>
  )
}
