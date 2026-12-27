import { useRef, useState } from 'react'
import { cutForCast, editedShotParams, emptyCast, parseShotScript } from '../lib/canvasShot'
import { estimateSpeech } from '../lib/shotSpeech'
import type { CanvasAgentWorkflowShot, CanvasGraphNodeData } from '../lib/types'
import Modal from './Modal'
import VoicePlayButton from './VoicePlayButton'
import './CanvasNextShotDialog.css'

const cuts = ['接动作', '反打', '换场', '空镜'] as const
type Cut = typeof cuts[number]
type Reference = { id: string; data: CanvasGraphNodeData }
type Props = {
  source: CanvasGraphNodeData
  durations: number[]
  references: Reference[]
  onClose: () => void
  voices: { id: string; label: string; voiceActor?: string; audioUrl?: string }[]
  onCreate: (shot: CanvasAgentWorkflowShot, referenceIds: string[], linkTail: boolean, voiceId?: string) => void
}

const clean = (value: unknown) => String(value || '').trim().replace(/^@\s*/, '')
const list = (value: unknown) => Array.isArray(value) ? value.map(clean).filter(Boolean) : []

export default function CanvasNextShotDialog({ source, durations, references, voices, onClose, onCreate }: Props) {
  const params = editedShotParams({ ...source, nodeType: 'video_generation', prompt: '' }, source.prompt) || {}
  const assets = references.map(({ id, data }) => ({
    id, kind: data.production_role || data.asset_kind,
    name: clean(data.label).replace(/^(角色|场景|道具)\s*·\s*/, ''),
  }))
  const names = (kind: string) => assets.filter(a => a.kind === kind).map(a => a.name).filter(Boolean)
  const oldPlace = clean(params.scene || params.scene_name) || names('scene')[0] || ''
  const time = clean(params.scene_time)
  const cast = list(params.characters)
  const oldActors = emptyCast(cast) ? [] : cast.length ? cast : names('character')
  const reverse = oldActors.find(actor => actor !== clean(params.speaker)) || ''
  const [cut, setCut] = useState<Cut>('接动作')
  const [casts, setCasts] = useState({ 接动作: oldActors.join('、'), 反打: reverse, 换场: oldActors.join('、'), 空镜: '' })
  const [place, setPlace] = useState('')
  const [action, setAction] = useState('')
  const [sound, setSound] = useState('silent')
  const [speaker, setSpeaker] = useState('')
  const [spoken, setSpoken] = useState('')
  const [narration, setNarration] = useState('')
  const [script, setScript] = useState('')
  const scriptRef = useRef<HTMLTextAreaElement>(null)
  const [reuseId, setReuseId] = useState('')
  const originalDuration = Number(params.duration || source.duration) || 5
  const [duration, setDuration] = useState(originalDuration)
  const change = cut === '换场'
  const empty = cut === '空镜'
  const people = [...new Set(casts[cut].split(/[、，,]/).map(clean).filter(Boolean))]
  const noPeople = empty || emptyCast(people)
  const actors = noPeople ? [] : people
  const scripted = sound === 'script'
  const voice = noPeople && sound !== 'narration' && !scripted ? 'silent' : sound
  const words = scripted ? script : voice === 'narration' ? narration : voice === 'silent' ? '' : spoken
  const { lines, error, issue } = parseShotScript(words, actors)
  const labelled = !scripted && lines.length > 0
  const speechText = scripted || labelled ? lines.map(line => line.words).join('\n') : words
  const seconds = Number(estimateSpeech(speechText).seconds.toFixed(1))
  const tight = seconds > duration + 0.5
  const suggested = durations.length ? durations.find(d => d >= seconds) : seconds <= 30 ? Math.ceil(seconds) : undefined
  const objects = list(params.props)
  const props = change ? [] : objects.length ? objects : names('prop')
  const castChanged = cutForCast(oldActors, actors) || (oldActors.length > 0 && !actors.length)
  const linkTail = cut === '接动作' && !castChanged && !noPeople
  const talking = voice === 'dialogue' || voice === 'inner'
  // 写下台词后再增删或调换演员，不把原句自动交给名单中的下一个人。
  const lostSpeaker = speaker && spoken.trim() && !actors.includes(speaker)
  const scriptOwner = lines.length && lines.every(line => line.speaker === lines[0].speaker) ? lines[0].speaker : ''
  const who = scripted ? scriptOwner : talking && !lostSpeaker ? (actors.includes(speaker) ? speaker : actors[0]) : ''
  const samples = who ? voices.filter(item => item.voiceActor === who) : []
  const sample = samples.length === 1 ? samples[0] : undefined
  const room = change ? place.trim() : oldPlace
  const noActor = talking && !who
  const valid = (!change || room) && !noActor && !labelled && (!scripted || !error) && (voice === 'silent' || words.trim())
  // 只沿用身份明确的参考图。上一镜的构图、文本、首尾帧和配音不能变成这一镜的参考素材。
  const keep = assets.filter(a => a.kind === 'character' ? actors.includes(a.name)
    : !change && (a.kind === 'scene' && room === a.name || a.kind === 'prop' && props.includes(a.name)))
  const direction = noPeople ? (change ? '新场景空镜' : '同场空镜') + '，只拍环境和道具，不出现人物。'
    : cut === '反打' ? '反打到' + (actors.join('、') || '对方') + (actors.length > 1 ? '的同框近景' : '的单人近景') + '，保持视线轴、服装和光向一致。'
    : change ? '先交代新空间和人物站位，保持角色外貌与服装一致。'
    : castChanged ? '在同一空间按新的出镜名单构图，保持光向和环境一致。'
    : '从上镜动作落点自然接续，保持人物站位、朝向和光线一致。'

  function locate({ start, end }: { start: number, end: number }) {
    const field = scriptRef.current
    if (!field) return
    field.focus()
    field.setSelectionRange(start, end)
  }

  function create() {
    if (!valid) return
    const speech = scripted ? lines.map(line => line.line).join('\n') : words.trim()
    const voiceLine = scripted ? speech : voice === 'inner' ? who + '（内心独白）：' + speech : voice === 'narration' ? '旁白：' + speech : ''
    const off = scripted ? lines.every(line => line.off) : voice === 'inner' || voice === 'narration'
    onCreate({
      label: [cut, cut === '反打' ? actors[0] : room].filter(Boolean).join(' · '),
      duration,
      video_prompt: [direction, action.trim(), voiceLine].filter(Boolean).join('\n'),
      scene: room,
      scene_key: change ? '' : clean(params.scene_key),
      scene_time: change ? '' : time,
      scene_change: change,
      characters: noPeople ? ['无'] : actors,
      props,
      speaker: who,
      dialogue: speech,
      audio_mode: off ? 'voiceover' : speech ? 'dialogue' : 'silent',
      lyrics: '',
    }, keep.map(a => a.id), linkTail, sample?.id === reuseId ? reuseId : undefined)
  }

  return (
    <Modal open title="新建下一镜" sub={'沿用「' + source.label + '」的模型和画幅'} width={530} onClose={onClose}
      footer={<>
        <span className="sf-next-note">只新建节点，不开始生成</span>
        <button className="sf-btn" onClick={onClose} type="button">取消</button>
        <button className="sf-btn primary" type="button" disabled={!valid} onClick={create}>创建镜头</button>
      </>}>
      <div className="sf-next-shot">
        <div role="group" aria-label="拍法">
          {cuts.map(mode => (
            <button type="button" key={mode} aria-pressed={cut === mode} onClick={() => setCut(mode)}>{mode}</button>
          ))}
        </div>
        <p>{change ? '重新建立场景，断开旧场景、道具和尾帧。'
          : noPeople ? '只带入同场景和道具，不带入角色、尾帧和上镜声音。'
          : cut === '反打' ? '切到对方的近景，保留同场景和出镜角色，不接尾帧。'
          : castChanged ? '有角色离场，保留同场景，不沿用上镜尾帧。'
          : '连接上一镜的尾帧。生成时需要上一镜先出片。'}</p>
        {change ? (
          <label>新场景<input className="sf-input" value={place} placeholder="例如，清晨的候车室"
            onChange={e => setPlace(e.target.value)} /></label>
        ) : (oldPlace || time) && <div className="sf-next-place">同场景 · {[oldPlace, time].filter(Boolean).join(' · ')}</div>}
        {!empty && <label>出镜角色<input className="sf-input" value={casts[cut]} placeholder={cut === '反打' ? '输入对方的角色名' : '多人用顿号分隔'}
          onChange={e => setCasts({ ...casts, [cut]: e.target.value })} /></label>}
        <label>镜头动作<textarea className="sf-textarea" rows={2} placeholder={direction}
          value={action} onChange={e => setAction(e.target.value)} /></label>
        <div className="sf-next-voice">
          <label>声音处理<select className="sf-input" value={voice} onChange={e => setSound(e.target.value)}>
            <option value="silent">无人说话</option>
            {!noPeople && <option value="dialogue">角色对白</option>}
            {!noPeople && <option value="inner">内心独白</option>}
            <option value="narration">画外旁白</option>
            <option value="script">按原稿逐句分配</option>
          </select></label>
          {talking && <label>发声角色<select className="sf-input" value={who || ''} disabled={!actors.length}
            onChange={e => setSpeaker(e.target.value)}>
            {noActor && <option value="" disabled>{actors.length ? '请重新指定' : '先填写出镜角色'}</option>}
            {actors.map(person => <option key={person}>{person}</option>)}
          </select></label>}
        </div>
        {talking && lostSpeaker && <p role="status">「{speaker}」已离场，请为保留的台词重新指定发声角色。</p>}
        {scripted ? <>
          <label>逐句台词<textarea ref={scriptRef} className="sf-textarea" rows={4} value={script}
            placeholder={'每行一句，例如\n林默：车来了。\n叶青（心声）：他怎么在这？'}
            aria-invalid={!!error} onChange={e => setScript(e.target.value)} /></label>
          {issue ? <div className="sf-next-fix">
            <p role="alert">{error}</p>
            <button type="button" onClick={() => locate(issue)}>定位原文</button>
            {issue.action && <button type="button" onClick={() => {
              setAction([action.trimEnd(), script.slice(issue.start, issue.end).trim()].filter(Boolean).join('\n'))
              setScript(script.slice(issue.end).trimStart())
            }}>移到镜头动作</button>}
            {issue.speaker && <>
              {!empty && <button type="button" onClick={() => setCasts({
                ...casts, [cut]: [...actors, issue.speaker].join('、'),
              })}>让{issue.speaker}出镜</button>}
              <button type="button" onClick={() => setScript(
                script.slice(0, issue.start) + '【画外音】' + script.slice(issue.start)
              )}>改为画外音</button>
            </>}
          </div> : lines.length > 0 && (
            <ol className="sf-next-turns" aria-label="逐句口型">
              {lines.map((line, i) => <li key={i} data-off={line.off}>
                <button type="button" onClick={() => locate(line)} title={line.words}
                  aria-label={'定位第 ' + (i + 1) + ' 句 ' + (line.speaker || line.mark) + (line.off ? ' 闭口' : ' 开口')}>
                  {i + 1}. {line.speaker || line.mark} · {line.off ? '闭口' : '开口'}
                </button>
              </li>)}
            </ol>
          )}
        </> : voice !== 'silent' && (
          <label>台词内容<input className="sf-input" value={words} onChange={e => {
            if (voice === 'narration') setNarration(e.target.value)
            else {
              if (who) setSpeaker(who)
              setSpoken(e.target.value)
            }
          }} onPaste={e => {
            const text = e.clipboardData.getData('text/plain')
            if (!text.trim().includes('\n') || words && e.currentTarget.selectionEnd! - e.currentTarget.selectionStart! !== words.length) return
            e.preventDefault()
            setScript(text.trim())
            setSound('script')
          }}
            placeholder={voice === 'dialogue' ? '只写这一句对白' : '只保留声音，画面人物闭口，不出字幕'} /></label>
        )}
        {labelled && <div className="sf-next-timing" data-tight="true">
          <span role="status">这句已有角色或声音标注，请按原稿识别或只填台词。</span>
          <button type="button" onClick={() => { setScript(words); setSound('script') }}>按原稿识别</button>
        </div>}
        {(seconds > 0 || duration !== originalDuration) && (
          <div className="sf-next-timing" data-tight={tight}>
            <span role="status">本镜 {duration} 秒{seconds > 0 ? ' · 台词约 ' + seconds + ' 秒' : ''}
              {tight && !suggested ? '，建议拆镜' : ''}</span>
            {tight && suggested && <button type="button" onClick={() => setDuration(suggested)}>改为 {suggested} 秒</button>}
            {duration !== originalDuration && <button type="button" onClick={() => setDuration(originalDuration)}>恢复 {originalDuration} 秒</button>}
          </div>
        )}
        {sample?.audioUrl && <div className="sf-next-sample">
          <label><input type="checkbox" checked={reuseId === sample.id}
            onChange={e => setReuseId(e.target.checked ? sample.id : '')} />沿用{who}的音色</label>
          <VoicePlayButton url={sample.audioUrl} label={sample.label} stopOnUnmount />
        </div>}
        <p>{keep.length ? '带入参考图 · ' + keep.map(a => a.name).join('、') : '不带入参考图，可在新节点添加'}</p>
      </div>
    </Modal>
  )
}
