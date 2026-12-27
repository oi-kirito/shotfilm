import { editedShotParams, parseShotScript, shotSpeechPreview } from './canvasShot'
import type { CanvasGraphDocument, CanvasGraphNode, CanvasGraphNodeData } from './types'

type Asset = { id: string; data: CanvasGraphNodeData }
export const CANVAS_SAVE_EDGE_LIMIT = 2000
const heading = /^[ \t]*(?:#{1,6}[ \t]+)?(?:\*\*)?【?(?:镜头[ \t]*([0-9０-９零一二三四五六七八九十百]+)|第[ \t]*([0-9０-９零一二三四五六七八九十百]+)[ \t]*镜头?)(?=[ \t(（】*：:]|$)/gm

const sceneTime = /^(日|日景|日间|白天|白昼|白日|day|夜|夜景|夜间|夜晚|深夜|晚上|夜里|night|清晨|早晨|凌晨|晨|上午|中午|正午|午后|下午|傍晚|黄昏|日落|昏)$/i
const sceneSide = /^[内外]景?$/
const sceneBoundary = /^(?:[△▲【\[]\s*)?(?:转场|换场|场景切换|闪回|梦境|回到现实|次日|翌日|第二天|[一二三四五六七八九十两几数多\d]+(?:天|日|周|个?月|年)(?:之)?后)/

// 只解析独立的场次行，普通「场景：…」仍只属于当前镜头。
function sceneHeading(title: string, allowUntimed = true) {
  const heading = title.replace(/^(?:#{1,6}\s+)?(?:\*\*)?[△▲【\[]?\s*/, '').replace(/[。】\]*]+$/, '')
    .replace(/^(?:场景(?:名称|名)?[：:]|场景[】\]][：:]?|\d+\s*[-－—–]\s*\d+\s+)\s*/, '')
  const row = heading.replace(/^(?:转场|换场|场景切换)\s*(?:[】\]]\s*[：:]?\s*(?:[至到]\s+)?|[：:至到])\s*/, '')
  if (/[：:。！？“”「」]/.test(row)) return
  const transition = row !== heading
  if (transition && allowUntimed && sceneTime.test(row)) return { title, place: '', side: '', time: row, transition }
  if (transition && allowUntimed && /^@?[\p{L}\d_-]{1,40}$/u.test(row) &&
    !/^(?:淡入|淡出|叠化|溶解|黑场|黑屏|白场|白屏|闪白|硬切|划变|镜头|特写|近景|远景)/.test(row)) {
    return { title, place: row.replace(/^@/, ''), side: '', time: '', transition }
  }
  const parts = row.split(/[，,、\s｜|/／·・]+/)
  // 「松山车站，候车厅，夜，内景」只用最具体的地点找图。
  if (parts.length > 3 && row.split(/[，,、]/).length === parts.length) parts.splice(0, parts.length - 3)
  const short = parts.length === 2 && (/[｜|/／]/.test(row) || (transition && /[·・]/.test(row)))
  if (!short && parts.length !== 3) return
  const atEnd = !short && (sceneSide.test(parts[0]) || sceneTime.test(parts[0]))
  const place = (atEnd ? parts.pop() : parts.shift())?.replace(/^@/, '')
  if (!place || place.length > 40) return
  const [time, side] = sceneSide.test(parts[0]) ? parts.reverse() : parts
  if (!sceneTime.test(time) || (!short && !sceneSide.test(side))) return
  return { title, place, time, side: side ? '（' + side[0] + '景）' : '', transition }
}

function nextScene(prompt: string) {
  const last = prompt.lastIndexOf('\n') + 1
  const scene = sceneHeading(prompt.slice(last).trim())
  return { scene, text: scene ? prompt.slice(0, last).trimEnd() : prompt }
}

function shotNumber(token: string) {
  const numeric = token.normalize('NFKC')
  if (/^\d+$/.test(numeric)) return Number(numeric)
  const digits = '零一二三四五六七八九'
  const match = token.match(/^(?:([一二三四五六七八九])百零?)?(?:([一二三四五六七八九]?)十)?([一二三四五六七八九]?)$/)
  if (!match) return 0
  const tens = match[2] === '' ? 1 : digits.indexOf(match[2] || '零')
  return digits.indexOf(match[1] || '零') * 100 + tens * 10 + digits.indexOf(match[3] || '零')
}

export function hasStoryboard(source: string) {
  const entries = source.matchAll(heading)
  return !entries.next().done && !entries.next().done
}

// 只接收单场对话。场次变化、说明文字或漏标行都交给原稿处理，不能只导入一部分。
function dialogueScript(source: string) {
  if (source.includes('<d>') || source.search(heading) !== -1 || !/[：:【]/.test(source)) return
  const rows = source.split(/\r?\n/).map(row => row.trim()).filter(Boolean)
  const fields = new Set<string>()
  let actors: string[] | undefined
  for (const row of rows) {
    const params = editedShotParams({ nodeType: 'video_generation' }, row, true)
    if (!params || params.dialogue) break
    const field = ['scene', 'scene_time', 'characters', 'props'].find(key => params[key])
    if (!field) break
    if (fields.has(field)) return
    fields.add(field)
    if (Array.isArray(params.characters)) actors = params.characters
  }
  const body = rows.slice(fields.size).join('\n')
  if (/^(?:[△▲]|(?:标题|简介|主题|背景|目标|示例|内容|备注|摘要|设定|剧情|任务|用途|要求|类型|梗概|分镜)\s*[：:])/m.test(body)) return
  const script = parseShotScript(body, actors)
  if (script.error || script.lines.length < 2) return
  return { header: rows.slice(0, fields.size).join('\n'), actors, lines: script.lines }
}

export function storyboardMode(source: string) {
  return hasStoryboard(source) ? 'numbered' : dialogueScript(source) ? 'dialogue' : ''
}

export type ShotReference = { id: string; kind: string; name: string; url: string }

type Slot = { key: string; kind: string; name: string; options: ShotReference[]; ambiguous: boolean }

export function resolveShotReferences(slots: Slot[], selected: Record<string, string> = {}) {
  const references: ShotReference[] = []
  const missing: string[] = []
  const unavailable: string[] = []
  // 手选同名图不能挤掉已匹配的图，最终连线仍按场景、人物、道具排列。
  let room = 9 - slots.filter(slot => !slot.ambiguous && slot.options.length).length
  for (const { key, name, options, ambiguous } of slots) {
    const ref = ambiguous ? options.find(option => option.id === selected[key]) : options[0]
    if (ref && references.length < 9 && (!ambiguous || room > 0)) {
      references.push(ref)
      if (ambiguous) room--
    } else {
      missing.push(name)
      if (!ambiguous || !options.length) unavailable.push(name)
    }
  }
  return { slots, references, missing, unavailable, choices: slots.filter(slot => slot.ambiguous && slot.options.length) }
}

function sceneLight(period: string) {
  const value = period.trim()
  if (/^(日|日景|日间|白天|白昼|白日|day)$/i.test(value)) return '日'
  if (/^(夜|夜景|夜间|夜晚|深夜|晚上|夜里|night)$/i.test(value)) return '夜'
  return ''
}

function sceneVariant(name: string) {
  const match = name.match(/^(.+?)[·・•|｜\/／—–_\s(（-]+([^\s（）()·・•|｜\/／—–_-]+)[）)]?$/)
  const light = match && sceneLight(match[2])
  return match && light ? { base: match[1].trim(), light } : { base: name, light: '' }
}

function sceneForPeriod(name: string, period: unknown) {
  const { base, light } = sceneVariant(name)
  const wanted = sceneLight(String(period || ''))
  return light && wanted && light !== wanted ? base : name
}

function scenePeriod(value: unknown) {
  const period = String(value || '').trim()
  return period === '深夜' ? period : sceneLight(period) || period
}

// 和后端 shot_cut_reason 保持一致。时段字段优先，缺失时只比较场景名明确标出的日夜。
export function cutForSetting(before: Record<string, unknown>, after: Record<string, unknown>) {
  if (after.scene_change === true || after.transition_type === 'scene_change' || after.transition_type === 'time_jump') return true
  const [oldKey, newKey] = [before, after].map(s => String(s.scene_key || '').trim())
  if (oldKey && newKey && oldKey !== newKey) return true
  const [old, next] = [before, after].map(s => sceneVariant(String(s.scene_name || s.scene || '').trim().replace(/^@\s*/, '').replace(/。$/, '')))
  if (!oldKey || !newKey || /^(?:内景?|外景?|日|夜|int|ext)\.*$/i.test(oldKey)) {
    if (old.base && next.base && old.base !== next.base) return true
  }
  const last = scenePeriod(before.scene_time), now = scenePeriod(after.scene_time)
  if (last && now) return last !== now
  const a = last ? sceneLight(last) : old.light
  const b = now ? sceneLight(now) : next.light
  return !!a && !!b && a !== b
}

function referenceMatcher(assets: Asset[]) {
  const lookup = new Map<string, Slot>()
  for (const asset of assets) {
    const { asset_kind: kind, asset_url: url } = asset.data
    const name = asset.data.label?.trim()
    if (typeof kind !== 'string' || !name) continue
    const keys = [kind + '/' + name]
    if (kind === 'scene') {
      const { base, light } = sceneVariant(name)
      if (light) keys.push('scene@' + light + '/' + base)
    }
    for (const key of keys) {
      if (!lookup.has(key)) lookup.set(key, { key, name, kind, options: [], ambiguous: false })
      else lookup.get(key)!.ambiguous = true
      if (url?.trim()) lookup.get(key)!.options.push({ id: asset.id, kind, name, url })
    }
  }
  return (params: Record<string, unknown>) => {
    const slots: Slot[] = []
    function match(kind: string, names: unknown) {
      if (!Array.isArray(names)) return
      for (const name of new Set(names)) {
        if (!name || /^(?:无|暂无|无道具|无人物|空镜|none)$/i.test(name)) continue
        const key = kind + '/' + name
        const light = kind === 'scene' && sceneLight(String(params.scene_time || ''))
        const timed = light && lookup.get('scene@' + light + '/' + name)
        slots.push(timed || lookup.get(key) || { key, kind, name, options: [], ambiguous: false })
      }
    }
    const scene = String(params.scene_name || params.scene || '').replace(/^@/, '').replace(/。$/, '')
    match('scene', [sceneForPeriod(scene, params.scene_time)])
    match('character', params.characters)
    match('prop', params.props)
    return resolveShotReferences(slots)
  }
}

// 补图与切换日夜分开。批量补图绝不替换已有连线，换图需在本镜确认。
export function planShotReferences(
  { nodes, edges }: Pick<CanvasGraphDocument, 'nodes' | 'edges'>,
  checked?: ReadonlyMap<string, {
    scene: string; scene_time?: string; characters: string[]; props?: string[]; mode?: string
    reference_issues?: { edge: string; source: string; name: string }[]
  }>,
) {
  const available = new Map<string, ShotReference[]>()
  const replacements = new Map<string, ShotReference & { light: string }>()
  const match = referenceMatcher(nodes.filter(n => n.type === 'project_asset'))
  const byId = new Map(nodes.map(node => [node.id, node]))
  const inputs = new Map<string, CanvasGraphNode[]>()
  for (const edge of edges) {
    const source = byId.get(edge.source)
    if (!source || ['prompt', 'audio_generation', 'video_generation', 'output'].includes(source.type)
      || ['audio', 'video'].includes(String(source.data.asset_kind))) continue
    if (!inputs.has(edge.target)) inputs.set(edge.target, [])
    inputs.get(edge.target)!.push(source)
  }
  for (const node of nodes) {
    if (node.type !== 'video_generation' || node.data.workspace_id) continue
    const used = inputs.get(node.id) || []
    const room = Math.min(9 - used.length, CANVAS_SAVE_EDGE_LIMIT - edges.length)
    const context = checked?.get(node.id)
    if (context?.mode === 'compiled' || (room <= 0 && !context?.reference_issues?.length)) continue
    const { references } = match({ ...context, ...node.data.params })
    const light = sceneLight(context?.scene_time || '')
    const layout = node.data.prompt_reference_layout
    if (light && context?.reference_issues?.length && !(Array.isArray(layout) && layout.length)) {
      const sources = used.filter(({ data }) => (data.production_role || data.asset_kind) === 'scene')
      const issue = sources.length === 1 && context.reference_issues.find(r => r.source === sources[0].id)
      const ref = references.find(r => r.kind === 'scene')
      if (issue && ref && !used.some(s => s.id === ref.id || s.data.asset_url === ref.url)) {
        const old = sceneVariant(issue.name), next = sceneVariant(ref.name)
        if (old.base === next.base && old.light && old.light !== light && next.light === light) {
          replacements.set(issue.edge, { ...ref, light })
        }
      }
    }
    if (room <= 0) continue
    const add = references.filter(ref => !used.some(({ id, data }) => {
      if (id === ref.id || data.asset_url === ref.url || data.preview_url === ref.url) return true
      if ((data.production_role || data.asset_kind) !== ref.kind) return false
      const name = data.label?.trim().replace(/^(角色|场景|道具)\s*·\s*/, '').replace(/^@/, '') || ''
      return name === ref.name || (ref.kind === 'scene' && sceneVariant(name).base === sceneVariant(ref.name).base)
    })).slice(0, room)
    if (add.length) available.set(node.id, add)
  }
  return { available, replacements }
}

export function turnDurations(turns: { speechSeconds: number }[], seconds: number) {
  const minimum = turns.map(part => Math.min(30, Math.max(3, Math.ceil(part.speechSeconds))))
  const extra = Math.max(0, Math.ceil(seconds) - minimum.reduce((sum, value) => sum + value, 0))
  return minimum.map((n, i) => n + Math.floor(extra / minimum.length) + Number(i < extra % minimum.length))
}

export function splitStoryboard(source: string, assets: Asset[]) {
  const match = referenceMatcher(assets)
  const text = source.replace(/\r\n?/g, '\n')
  const markers = [...text.matchAll(heading)]
  const scenes: { title: string; start: number; end: number }[] = []
  function draft(number: number, prompt: string, seconds?: number, error = '') {
    const params = editedShotParams({ nodeType: 'video_generation' }, prompt, true) || {}
    const scene = String(params.scene || '')
    const place = sceneForPeriod(scene, params.scene_time)
    if (place !== scene) {
      params.scene = place
      prompt = prompt.replace(/^([ \t]*(?:场景(?:名称)?|地点|scene)(?:[（(][^）)\n]+[）)])?[ \t]*[：:][ \t]*)(.*)$/im,
        (row, prefix, value) => value.trim().replace(/^@/, '').replace(/。$/, '') === scene ? prefix + place : row)
    }
    return { number, label: '镜头 ' + String(number).padStart(2, '0'), prompt, seconds, params, error,
      ...shotSpeechPreview(prompt, params.characters), ...match(params) }
  }
  // 只对完整标注的对话提供拆镜。换人或由心声转为开口时分镜，连续说话保留在一起。
  type Draft = ReturnType<typeof draft>
  function dialogueTurns(shot: Draft): Draft[] {
    if (shot.error || shot.params.audio_mode !== 'dialogue' || !String(shot.params.dialogue).includes('\n')) return []
    const script = dialogueScript(shot.prompt)
    if (!script) return []
    const groups: (typeof script.lines)[] = []
    for (const cue of script.lines) {
      const last = groups.at(-1)
      if (last && last[0].speaker === cue.speaker && last[0].mark === cue.mark) last.push(cue)
      else groups.push([cue])
    }
    if (groups.length < 2) return []
    return groups.map((group, i) => {
      const cue = group[0]
      const cast = !script.actors && !cue.off ? '在场角色：' + cue.speaker : ''
      const prompt = [script.header, cast, ...group.map(line => line.line)].filter(Boolean).join('\n')
      const part = draft(shot.number, prompt)
      if (!i && shot.params.scene_change) part.params.scene_change = true
      part.label = shot.label + '-' + String(i + 1).padStart(2, '0')
      return part
    })
  }
  const script = !markers.length && dialogueScript(text)
  if (script) {
    const shots = script.lines.map((cue, i) => {
      const cast = !script.actors && !cue.off ? '在场角色：' + cue.speaker : ''
      const prompt = [script.header, cast, cue.line].filter(Boolean).join('\n')
      const shot = draft(i + 1, prompt)
      return { ...shot, seconds: Math.min(30, Math.max(3, Math.ceil(shot.speechSeconds))), turns: [] as Draft[] }
    })
    return { intro: '', shots, byDialogue: true, scenes }
  }
  const seen = new Set<number>()
  const { text: intro, scene } = nextScene(text.slice(0, markers[0]?.index).trim())
  let pending = scene
  let active: typeof scene
  const shots = markers.map((marker, i) => {
    const number = shotNumber(marker[1] || marker[2])
    const rest = text.slice(marker.index + marker[0].length, markers[i + 1]?.index)
    const header = rest.match(/^】?[ \t]*(?:[（(][ \t]*(\d+(?:\.\d+)?)[ \t]*(?:秒|s)[ \t]*[）)])?】?(?:\*\*)?[ \t]*(?:[：:](?:\*\*)?|(?=\n|$))/i)
    const seconds = header?.[1] ? Number(header[1]) : undefined
    let prompt = rest.slice(header?.[0].length).trim().replace(/(?:^|\n)[ \t]*@$/, '').trim()
      .replace(/^[ \t]+/gm, '')
    // 下一场标题常在上一个镜头和下一个编号之间，不能送进上一镜。
    const next = markers[i + 1] && prompt.includes('\n') ? nextScene(prompt) : null
    if (next?.scene) prompt = next.text
    const opening = sceneHeading(prompt.split('\n', 1)[0], prompt.includes('\n'))
    if (opening) prompt = prompt.slice(opening.title.length).trim()
    const start = opening || pending
    pending = next?.scene
    if (start) active = start
    else if (sceneBoundary.test(prompt) || /^【(?:场景|地点|时段)/m.test(prompt)) active = undefined
    if (active && prompt) {
      const { title, place, side, time } = active
      const own = editedShotParams({ nodeType: 'video_generation' }, prompt) || {}
      if (cutForSetting({ scene: place, scene_time: time }, own)) active = undefined
      else {
        prompt = [place && !own.scene && '场景' + side + '：' + place, time && !own.scene_time && '时段：' + time, prompt].filter(Boolean).join('\n')
        const last = scenes.at(-1)
        if (!start && last?.end === i) last.end++
        else scenes.push({ title, start: i, end: i + 1 })
      }
    }
    const error = !Number.isSafeInteger(number) || number < 1 ? '镜头编号请用正整数'
      : !header ? '请用「镜头1（5秒）：」这样的标题'
      : !prompt ? '缺少镜头内容' : seen.has(number) ? '编号重复' : ''
    seen.add(number)
    const shot = draft(number, prompt, seconds, error)
    if (start?.transition) shot.params.scene_change = true
    return { ...shot, turns: dialogueTurns(shot) }
  })
  return { intro, shots, byDialogue: false, scenes }
}
