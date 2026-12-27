import type { CanvasGraphNode, CanvasGraphNodeData } from './types'
import { cueTime, estimateSpeech, type ShotLine } from './shotSpeech'

export function durationPresets(options?: string[] | number[]) {
  return [...new Set((options || []).map(Number))]
    .filter(value => Number.isInteger(value) && value >= 2 && value <= 30).sort((a, b) => a - b)
}

/** 画布上的阅读顺序：从左到右；横向相差不到 120 的算同一列，列内从上到下 */
export function canvasReadingOrder<T extends Pick<CanvasGraphNode, 'position'>>(list: T[]): T[] {
  const sorted = [...list].sort((left, right) => left.position.x - right.position.x)
  const columns: T[][] = []
  for (const node of sorted) {
    const column = columns.at(-1)
    if (column && node.position.x - column[0].position.x < 120) column.push(node)
    else columns.push([node])
  }
  return columns.flatMap((column) => column.sort((left, right) => left.position.y - right.position.y))
}

export function batchVideoOrder<T extends { data: { label?: string }; position: CanvasGraphNode['position'] }>(list: T[]) {
  const shots = list.map(node => {
    const match = node.data.label?.trim().match(/^(?:镜头|片段|分镜)\s*(\d+)(?:-(\d+))?(?=$|[\s·:：、（(])/)
    return { node, number: Number(match?.[1]), part: Number(match?.[2] || 0) }
  })
  if (shots.some(s => !Number.isSafeInteger(s.number) || s.number < 1 || !Number.isSafeInteger(s.part))
    || new Set(shots.map(s => s.number + '-' + s.part)).size !== list.length) return canvasReadingOrder(list)
  return shots.sort((a, b) => a.number - b.number || a.part - b.part).map(s => s.node)
}

function h3Summary(prompt: string) {
  if (!/^(?:subject_definitions|integrated_multimodal_description):/m.test(prompt)) return
  const summary = prompt.match(/^summary:\s*(?:\[reference generation\]\s*)?([^\n]+)/im)?.[1]?.trim()
  return summary && !/<(?:Subject|Picture|Audio|Video|d)\b|\(S\d+|^\w+:/i.test(summary) ? summary : ''
}

export function videoDraftSummary(data: CanvasGraphNodeData) {
  const params = data.params || {}
  const place = String(params.scene_name || params.scene || '').trim()
  const people = Array.isArray(params.characters) ? params.characters.join('、') : ''
  const heading = [place, people].filter(Boolean).join(' · ')
  const text = String(data.prompt || '').trim()
  const summary = h3Summary(text)
  if (summary !== undefined) {
    const lines = text.match(/<d>/g)?.length
    return { heading, body: summary || (lines ? '已编译 · ' + lines + ' 句台词' : '已编译分镜') }
  }
  const prompt = text.slice(0, 1600)
    .replace(/\[creative-asset:[0-9a-f-]+\]/gi, '参考图')
  const body = prompt.split('\n').map(line => line.trim()).filter(line =>
    line && !/^(?:音频模式[：:]|本镜唯一主说话人[：:]|画外音仅保留声音，|本镜换场，不延续上一镜)/.test(line)
      && !(place && /^场景(?:（[^）]*）)?[：:]/.test(line))
      && !(people && /^在场角色[：:]/.test(line)))

  return { heading, body: body.join('\n') || (heading ? '' : prompt) }
}

const name = (value: unknown) => String(value || '').trim().replace(/^@\s*/, '')
const cast = (characters: unknown) => Array.isArray(characters) ? characters.map(name).filter(Boolean) : []
export const emptyCast = (names: string[]) => names.length > 0 && names.every(s => /^(无|空镜|无人物|无人|无人出镜|无角色|none)$/i.test(s))

// 与后端 shot_cut_reason 一致。新人可在开头之后入画，离场者不能留在首帧。
export function cutForCast(before: unknown, after: unknown, referenceOnly = false) {
  const oldCast = cast(before)
  const newCast = cast(after)
  if (emptyCast(newCast) && !emptyCast(oldCast)) return true
  if (!newCast.length) return false
  return referenceOnly ? !oldCast.some(actor => newCast.includes(actor)) && !!oldCast.length
    : oldCast.some(actor => !newCast.includes(actor))
}

const channel = /^(?:旁白|解说|画外旁白|画外音?|内心(?:独白(?:OS)?|声|话|旁白|O\.?S\.?|想着?|吐槽|暗想|暗道|暗骂)?|心声|心里(?:话|想着?)|心[中里](?:暗想|暗道|默念|嘀咕|吐槽|暗骂|想着?)|心理活动|心理独白|腹诽|心里|心中|默念|暗想|暗忖|心想|独白|O\.?S\.?|V\.?O\.?|电话(?:那头|另一端|音)|(?:电话|手机|耳机|对讲机|听筒)(?:里|中|传来)|(?:火车|列车|车厢|车站|站内|站台|系统|车内|车载|地铁|机场)?(?:广播声?|[男女]声广播|广播[男女]声)|系统播报)$/i
const remoteDevice = /^(?:电话|手机|耳机|对讲机|听筒)/
const spokenLabel = /^(.+?)(?:对(?!讲机)着?(.+?))?(?:(?:低声|小声|轻声|大声|高声|笑着)?(?:说|问|答|喊|回答|反问|回应)道?|笑道|冷笑道|低语|大喊)$/
const channelTags = (note: string) => note.replace(/(O\.?S\.?)(?=[一-鿿])/gi, '$1 ').split(/[（()）【】\[\]，,、；;：:\s/·+＋｜|-]+/).filter(tag => channel.test(tag))
const direction = /^(?:人物|角色|出场人物|在场角色|场景|时间|地点|道具|本镜道具|镜头\d*|景别|机位|运镜|切镜|音乐|配乐|音效|环境音|声音|声音处理|声源|字幕|时长|提示|注意|说明|风格|画幅|画面|空镜|台词|对白|动作|光线|灯光|表演|构图|连续性|时段|出场|服装|特写|内景|外景|转场|换场|场景切换|场次|闪回|回忆中?|梦境|切回|回到现实|淡入|淡出|场景时间|镜头动作|镜头运动|镜头语言|口型|焦段|音频模式|音频同步|.{1,3}(?:描述|要求|设计|说明))$/

const stageFields = new Set([
  '标题', '集数', '片名', '剧名', '备注', '类型', '注', '正文', '关键原文', '人物外貌', '角色外观', '外貌',
  '简介', '主题', '背景', '目标', '示例', '内容', '摘要', '设定', '剧情', '任务', '用途', '要求', '梗概', '分镜',
  '剧情简介', '剧情概要', '镜头编号', '分镜编号', '过场', '背景音', '氛围', '时间轴', '视频时长', '插入镜头', '听者反应',
  '出场角色', '出镜角色', '人物表', '角色表', '物品', '场景名称', '镜头时长', '镜头切换', '长镜头',
  '画面内容', '角色动作', '角色表情', '动作细节', '主体动作', '心情', '表情', '情绪', '语气',
  '环境声', '环境音效', '音效说明', '音色', '说话人', '对白角色', '片头字幕', '结尾字幕', '字幕内容',
  '手机铃声', '电话铃声', '门铃声', '铃声', '脚步声', '敲门声', '开门声', '关门声', '车门声', '耳机声', '汽笛声',
  '画外音效', '环境', '屏幕文字', '画面文字', '屏显文字', '屏幕字幕',
])
const isStageField = (label: string) => stageFields.has(label) || direction.test(label)
const leadingMarks = /^[△▲*#•\s]*(?:[-–—]\s+[△▲*#•\s]*)?/
const shotHeading = /^(?:(?:分镜|镜头?)\s*[\d０-９零一二三四五六七八九十百]+|第\s*[\d０-９零一二三四五六七八九十百]+\s*镜头?)\s*(?:[（(]\s*[\d０-９.]+\s*(?:秒|s)\s*[）)])?\s*[：:]\s*/i
const dialogueTag = /^(?:(?:台词|对白|对话)(?:内容)?\s*[：:]|\[(?:台词|对白|对话)\])\s*/

const inlineStage = /^\s*(?:[△▲]|[【\[]?(?:动作(?:描述|设计|细节)?|画面(?:描述|内容)?|镜头(?:描述|动作|运动|语言|切换|说明)?|角色(?:动作|表情)|运镜|转场|换场|场景切换|机位|景别|切镜|场景(?:描述|说明)?|语气|音效(?:设计|说明)?|环境音效?|字幕|备注|听者反应|背景音|(?:旁白|台词|口型|配音)要求|录音说明|BGM|SFX|Scene|Shot|(?:手机|电话|门)?铃声|脚步声|敲门声|[开关车]门声|耳机声|汽笛声|画外音效|环境|屏幕文字|画面文字|屏显文字|屏幕字幕)\s*[：:】\]])/i

// 显式演出提示只从朗读文本剔除。保留原行供分镜编辑，转述引号中的括号也保留。
const quiet = /(?:欲言又止|无台词|无对白|一言不发|沉默不语|闭口(?:不言)?|一声不吭|闭着嘴|(?:双唇|嘴唇)紧闭|抿(?:了抿)?唇|(?:没(?:有)?|不)(?:说话|出声|开口)|(?:只(?:是)?|默默|轻轻|缓缓)?(?:点头|摇头)(?:示意)?|@?[一-鿿]{1,5}(?:默默|轻轻|缓缓)?(?:点头|摇头|一言不发|闭口不言|沉默不语))/.source
const performanceNote = new RegExp(String.raw`“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|[（(【\[]\s*((?:动作|表演|画面|音效|语气|镜头|听者反应|角色动作|角色表情|SFX|BGM)\s*[：:][^（）()【】\[\]\r\n]{1,64}|(?:停顿?|沉默|稍停|静默)(?:一下|片刻|半晌|[一二三四五六七八九十两0-9.]+\s*秒)?|顿了顿|深吸(?:一口)?气|叹(?:了口)?气|压低声音|(?:低声|轻声|小声|大声|高声)(?:说|问|喊|道)?|哽咽|冷笑|苦笑|轻笑|${quiet}(?:[，,、]\s*(?:${quiet}|转头看向[一-鿿]{1,8})){0,2}|抬头|低头|转身(?:离开)?|(?:放下|拿起|抬手|起身|转头|转向|看向)[一-鿿]{0,10})\s*[）)】\]]`, 'gi')
const turnEnd = new RegExp(performanceNote.source + String.raw`|[。！？!?…；;](?:[ \t]*[）)】\]])?|\.(?=\s)|(?=[（(【\[])`, 'gi')
const spokenText = (text: string) => text.replace(performanceNote, (match, note) => note ? '' : match).trim().replace(/^[…—.。！？!?，,；;\s]+$/, '')
const inlineShift = /^\s*[（(【\[]\s*(开口(?:说)?|出声|说出口|对白|心声|内心(?:独白|话|声|OS|吐槽)?|心[中里]吐槽|心想|心里想|O\.?S\.?)\s*[）)】\]]\s*[：:]?\s*(?=[^：:\s])/i

function namedChannel(label: string, actors: string[]) {
  if (actors.includes(label) || label.length > 40 || channel.test(label)) return
  const said = label.match(spokenLabel)
  if (said && !said[2]) {
    const cut = said[1].lastIndexOf('在')
    const device = said[1].slice(cut + 1)
    if (remoteDevice.test(device) && channel.test(device)) {
      if (cut <= 0) return { speaker: device, mark: device }
      label = device + '的' + said[1].slice(0, cut)
    }
  }
  label = label.replace(/^(.+?)传来(.+?)的声音$/, '$1的$2').replace(/^(.+?)的声音从(.+?)传来$/, '$2的$1')
  const lead = label.match(/^(.+?)(?:\s*[·｜|]\s*|的|\s+)(.+)$/)
  if (lead && channel.test(lead[1]) && !/广播|播报|旁白|解说/.test(lead[1])) {
    if (actors.includes(lead[2])) return { speaker: lead[2], mark: lead[1] }
    if (remoteDevice.test(lead[1])) {
      const verb = lead[2].match(spokenLabel)
      const speaker = verb && !verb[2] ? verb[1] : lead[2]
      if (actors.includes(speaker) || /^[一-鿿]{1,5}$/.test(speaker)) return { speaker, mark: lead[1] }
    }
  }
  const match = label.match(/^(.+?)(\s*[·｜|]\s*|的|\s+)?(内心独白(?:OS)?|心声|心想|内心(?:OS|旁白|话|想着?|吐槽|暗道|暗想|暗骂)?|心里(?:话|想着?)|心理活动|心理独白|腹诽|心[里中](?:暗想|暗道|默念|嘀咕|吐槽|暗骂|想着?)|默念|暗想|暗忖|画外音|(?<=[一-鿿·｜|\s])(?:O\.?S\.?|V\.?O\.?))$/i)
  if (!match) return
  const [, speaker, separator, mark] = match
  const explicit = Boolean(separator) || /^(?:O\.?S\.?|V\.?O\.?|内心独白|心想|心[中里]暗[道想])$/i.test(mark)
  if (actors.includes(speaker) || (explicit && /^[一-鿿]{1,5}$/.test(speaker))) return { speaker, mark }
}

function voicePrefix(text: string, actors?: string[]) {
  let mark = ''
  if (actors) {
    const wrapped = text.match(/^(?:@?([一-鿿A-Za-z·_-]{1,40})\s*([：:]?)\s*)?[（(【\[]\s*([^：:（）()【】\[\]]{1,40}?)\s*[：:]\s*([^（）()【】\[\]\r\n]+)[）)】\]]\s*$/)
    if (wrapped) {
      const [, owner, colon, role, words] = wrapped
      if (channel.test(role) && !/广播|播报|旁白|解说/.test(role) && (!owner || colon || actors.includes(owner))) {
        return { text: (owner || role) + '：' + words.trim(), mark: role }
      }
      const named = !owner && namedChannel(role, actors)
      if (named) return { text: named.speaker + '：' + words.trim(), mark: named.mark }
    }
  }
  // 名单内的「叶青（心声）原话」同「【叶青】（心声）原话」，只补显式声源标记后的冒号。
  const named = actors?.length && text.match(/^@?([^（(【\[：:]{1,40}?)\s*(?=[（(【\[])/)
  if (named && actors?.includes(named[1])) text = '【' + named[1] + '】' + text.slice(named[0].length)
  while (text) {
    const note = text.match(/^[（(【\[]([^）)】\]]*)[）)】\]]\s*/)
    if (!note) break
    const tail = text.slice(note[0].length)
    if (actors) {
      const owner = name(note[1])
      if (owner.match(cueTime)?.[0] === owner) { text = tail; continue }
      const role = namedChannel(owner, actors)
      if (role && (/^[【\[]/.test(text) || actors.includes(role.speaker))) {
        return { text: role.speaker + (/^[：:（(【\[]/.test(tail) ? '' : '：') + tail, mark: mark || role.mark }
      }
      const second = tail.match(/^[（(【\[]([^）)】\]]*)[）)】\]]\s*/)
      if (actors.includes(owner) && second && !/[：:]/.test(second[1]) && channelTags(second[1]).length) {
        const words = tail.slice(second[0].length)
        if (words && !/^[：:（(【\[]/.test(words) && !inlineStage.test(words)) {
          return { text: owner + second[0] + '：' + words, mark }
        }
      }
      if (/^[【\[]/.test(text) && (actors.includes(owner) || (!channel.test(owner) && second))
        && /^(?:[（(【\[][^）)】\]]*[）)】\]]\s*)*[：:]/.test(tail)) return { text: owner + tail, mark }
    }
    const tag = !/[：:]/.test(note[1]) && channelTags(note[1])[0]
    if (!tag && actors && (!spokenText(note[0]) || inlineShift.test(text))) { text = tail; continue }
    if (!tag && !(actors && text.startsWith('【'))) break
    if (tag) mark ||= tag
    if (actors && mark && tail && !/^[^。！？!?…；;]*[:：]/.test(tail) && !/^[（(【\[]/.test(tail)) {
      return { text: inlineStage.test(tail) ? '' : mark + '：' + tail, mark }
    }
    text = actors ? tail.replace(leadingMarks, '') : tail
  }
  if (actors && mark && /^[：:]/.test(text)) text = mark + text
  if (!actors) {
    const label = text.match(/^([一-鿿A-Za-z.]{1,8})\s*[：:]\s*(.+)$/)
    if (label && channel.test(label[1])) return { mark: mark || label[1], text: label[2] }
    if (mark) text = text.replace(/^[：:]\s*/, '')
  }
  return { text, mark }
}

export function voiceOutsideShot(speaker: string, characters: unknown) {
  const visible = cast(characters)
  return Boolean(speaker && visible.length && !visible.includes(name(speaker)))
}

// 仅回读画布分镜模板和明确的角色台词。单独保存在参数里的资料不随画面描述一起清空。
function shotLines(text: string, actors: string[], includeUnlisted = false) {
  function readLine(raw: string, inherited = '') {
    const line = !inherited ? raw.trim() : inlineShift.test(raw)
      ? raw.trim().replace(inlineShift, inherited + '（$1）：') : inherited + '：' + raw.trim()
    const start = voicePrefix(line.replace(leadingMarks, ''), actors)
    const before = voicePrefix(start.text.replace(shotHeading, '').replace(cueTime, '').replace(dialogueTag, ''), actors)
    const wrapped = before.text.match(/^(?:台词|对白)\s*[（(]([^：:]{1,40})[）)]\s*[：:]\s*(.+)$/)
    const body = wrapped ? wrapped[1].trim() + '：' + wrapped[2] : before.text
    if (/^@asset:/i.test(body)) return
    const cue = body.replace(/^([^：:（）()【】\[\]]{0,40}?(?:[一-鿿]|\s+))(O\.?S\.?|V\.?O\.?)(?=\s*[：:（(【\[])/i, '$1（$2）')
      .match(/^@?([^：:（）()【】\[\]]{1,40}?)\s*((?:[（(【\[][^）)】\]]*[）)】\]]\s*)*)[：:]\s*(.+)$/)
    if (!cue) return
    const rawName = name(cue[1].replace(/\*{1,2}$/, ''))
    const role = namedChannel(rawName, actors)
    const said = !role && !actors.includes(rawName) && rawName.match(spokenLabel)
    const who = said && actors.includes(said[1]) && (!said[2] || actors.includes(said[2]) || /^(?:电话|手机|耳机|对讲机|听筒)$/.test(said[2]))
      ? said[1] : role?.speaker || rawName
    if (!who || isStageField(who) || /[。！？!?…；;，,]/.test(who)) return
    const words = voicePrefix(spokenText(cue[3]))
    const mark = start.mark || before.mark || role?.mark || words.mark || (channel.test(who) ? who : channelTags(cue[2])[0])
    const off = Boolean(mark)
    if (!wrapped && !off && !body.startsWith('@') && !actors.includes(who)
      && (!includeUnlisted || !/^[一-鿿·]{1,5}$/.test(who))) return
    const owner = name(cue[2].trim().slice(1, -1))
    const speaker = who === '指定说话人' ? '' : !channel.test(who) ? who
      : actors.includes(owner) && !/广播|播报|旁白|解说/.test(who) ? owner : ''
    return { line, raw: raw.trim(), speaker, off, mark, words: words.text }
  }
  const lines = []
  for (const raw of text.split(/\r?\n/)) {
    if (!/[：:【\[（(]/.test(raw)) continue
    // 和后端 speech_turns 保持一致，跳过转述引号里的角色名。
    let offset = 0
    let inherited = ''
    for (const mark of raw.matchAll(turnEnd)) {
      const cut = mark.index + mark[0].length
      const following = raw.slice(cut, cut + 120)
      if (!mark[0]) {
        const tag = following.match(inlineShift)
        if (!tag || cut <= offset) continue
        const prior = readLine(raw.slice(offset, cut), inherited)
        if (!prior?.words) continue
        if (/^[（(]/.test(following) && !/[：:]\s*$/.test(tag[0]) && !/[，,]\s*$/.test(raw.slice(offset, cut))
          && !(/心|O\.?S|独白/i.test(prior.mark) && /^(?:开口说?|说出口|出声|对白)$/.test(tag[1]))) continue
      }
      if (mark[1] && (!raw.slice(offset, mark.index).trim() || !/^\s*@?[一-鿿A-Za-z·_-]/.test(following))) continue
      const wrapped = following.match(/^\s*[（(【\[]\s*([^：:（）()【】\[\]]{1,40}?)\s*[：:][^（）()【】\[\]]+[）)】\]]/)
      const aside = wrapped && channel.test(wrapped[1]) && /心|O\.?S|独白|暗想|暗忖|默念|腹诽/i.test(wrapped[1])
      const next = readLine(aside ? wrapped[0] : following)
      const shift = !next?.speaker && following.match(inlineShift)
      if (!next && !shift && (!inlineStage.test(following) || following.trimStart().search(performanceNote) === 0)) continue
      if (next && !actors.includes(next.speaker) && /^(?:[我你他她它您]们?)?(?:说|说道|问|问道|答|回答|想|喊|写道|写着|表示|解释|比如|例如)$/.test(next.speaker)) continue
      const current = readLine(raw.slice(offset, cut), inherited)
      const owner = (aside || (shift && !inlineStage.test(following.slice(shift[0].length)))) && current
        && (!current.off || (!remoteDevice.test(current.mark) && !/画外|V\.?O|广播|播报|旁白|解说/i.test(current.mark))) ? current.speaker : ''
      inherited = owner
      if (current?.words) lines.push(current)
      offset = cut
    }
    const cue = readLine(raw.slice(offset), inherited)
    if (cue?.words) lines.push(cue)
  }
  return lines
}

/** 只接受完整标注的台词。传入出镜表时，未出镜者必须标明画外音。 */
export function parseShotScript(text: string, actors?: string[]) {
  const lines: (ReturnType<typeof shotLines>[number] & { start: number, end: number })[] = []
  let rowEnd = -1
  for (const [index, raw] of text.split('\n').entries()) {
    const rowStart = rowEnd + 1
    rowEnd = rowStart + raw.length
    if (!raw.trim()) continue
    const cues = shotLines(raw, actors ?? [], true)
    const place = '第 ' + (index + 1) + ' 行'
    if (cues.map(c => c.raw).join('').replace(/\s/g, '') !== raw.replace(/\s/g, '')) {
      const action = !lines.length && !cues.length && /^[ \t]*(?:[△▲]|(?:动作|画面)[：:]|【(?:动作|画面)】)/.test(raw)
      return { lines, issue: { start: rowStart, end: rowEnd, speaker: '', action },
        error: place + '请写成「角色：台词」，动作放在上方的「镜头动作」里。' }
    }
    let offset = 0
    for (const cue of cues) {
      const start = rowStart + raw.indexOf(cue.raw, offset)
      const end = start + cue.raw.length
      offset = end - rowStart
      if (!cue.off && (!cue.speaker || (actors && !actors.includes(cue.speaker)))) {
        return { lines, issue: { start, end, speaker: cue.speaker, action: false },
          error: place + '的「' + (cue.speaker || '说话人') + '」未出镜，请补入出镜角色或标注画外音。' }
      }
      lines.push({ ...cue, start, end })
    }
  }
  return { lines, error: '', issue: null }
}

export function shotActionPreview(prompt: string, characters: string[]) {
  const summary = h3Summary(prompt)
  if (summary !== undefined) return summary
  for (const row of prompt.split('\n')) {
    let line = row.trim().replace(/\*\*/g, '').replace(shotHeading, '').replace(leadingMarks, '')
    if (!line || /^(?:场景(?:名称|时间)?|时段|地点|(?:在场|出镜|出场)?角色|(?:出场)?人物|(?:本镜)?道具|音频模式|本镜唯一主说话人|人物与道具变化|(?:镜头)?时长|Scene|Time(?: of day)?|Characters|Cast|Style|Objects|Props|H3 Mode|Duration)\s*[（(：:]|^(?:画外音仅保留声音，|本镜换场，)|<d>/i.test(line)) continue
    for (const cue of shotLines(line, characters, true)) line = line.replace(cue.raw, '')
    const action = line.trim().replace(/^(?:(?:备注|动作|画面|镜头动作)[：:]|【(?:备注|动作|画面)】)\s*/, '')
    if (action && !/^(?:台词|对白)[：:（(]/.test(action)) return action
  }
  return ''
}

export function shotSpeechPreview(text: string, characters: unknown) {
  const cues = shotLines(text, cast(characters), true)
  const words = cues.map(cue => cue.words).join('\n')
  const turns = cues.map(cue => {
    if (cue.off || voiceOutsideShot(cue.speaker, characters)) {
      return [cue.speaker, cue.mark || '画外音', '闭口'].filter(Boolean).join(' · ')
    }
    return cue.speaker ? '仅' + cue.speaker + '开口' : '待指定说话人'
  })
  return {
    speechSeconds: Number(estimateSpeech(words).seconds.toFixed(1)),
    voiceLabel: turns.filter((turn, i) => turn !== turns[i - 1]).join(' → '),
  }
}

/** 只切换本镜能唯一对应的整行台词。保留标点、空格和模板，不猜测表演说明或上游的行号。 */
export function reviewVoiceEdits(prompt: string, lines: ShotLine[], characters: string[]) {
  const edits = new Map<number, { prompt: string; toggle: () => string; assign: (actor: string) => string }>()
  if (!prompt || !lines.length || prompt.includes('<d>')) return edits
  const positions = new Map<string, number>()
  lines.forEach((line, i) => {
    const key = line.speaker + '\n' + line.text.trim()
    positions.set(key, positions.has(key) ? -1 : i)
  })
  for (const raw of prompt.matchAll(/^[ \t]*(.+)$/gm)) {
    const head = raw[1].replace(shotHeading, '')
    const bracket = head.match(/^[（(【\[]\s*([^）)】\]]+)[）)】\]]\s*/)
    const body = bracket && bracket[1].match(cueTime)?.[0] === bracket[1] ? head.slice(bracket[0].length) : head.replace(cueTime, '')
    const row = body.match(/^([ \t]*)([^：:]+?)([ \t]*[：:][ \t]*)(.+)$/)
    if (!row) continue
    const label = row[2].replace(/^(?:台词|对白)[（(]([^（）()]+)[）)]$/, '$1')
    const mark = label.match(/[（(【\[]\s*(?:心声|内心(?:独白|话|OS)?|O\.?S\.?)\s*[）)】\]]$/i)?.[0]
    const actor = name(mark ? label.slice(0, -mark.length) : label)
    const tag = row[4].startsWith('【心声】') ? '【心声】' : ''
    const key = actor + '\n' + row[4].slice(tag.length).trim()
    const i = positions.get(key)
    if (i === undefined || i < 0 || !actor || voiceOutsideShot(actor, characters)) continue
    if (edits.has(i)) { edits.delete(i); positions.set(key, -1); continue }
    if (mark && tag) continue
    if (lines[i].kind !== (mark || tag ? 'inner' : 'dialogue')) continue
    const offset = raw.index + raw[0].length - body.length + row[1].length
    const start = offset + row[2].length
    const at = mark ? start - mark.length : start + row[3].length
    const remove = mark || tag
    const who = offset + row[2].indexOf(actor)
    edits.set(i, {
      prompt,
      toggle: () => prompt.slice(0, at) + (remove ? '' : '【心声】') + prompt.slice(at + remove.length),
      assign: next => prompt.slice(0, who) + next + prompt.slice(who + actor.length),
    })
  }
  return edits
}

/** 这里只列出可选人名，提交时以后端逐句识别的说话人为准。 */
export function shotVoiceActors(data: CanvasGraphNodeData, upstream: string[]) {
  const text = [...upstream, data.prompt || ''].join('\n')
  if (text.includes('<d>')) return []
  const speaker = name(data.params?.speaker)
  const known = [...cast(data.params?.characters), speaker].filter(Boolean)
  const names = shotLines(text, known, true).map(line => line.speaker)
  const dialogue = String(data.params?.dialogue || '')
  if (!names.length && speaker && dialogue && text.includes(dialogue) && spokenText(dialogue.replace(/^[^：:]+[：:]\s*/, ''))) names.push(speaker)
  return [...new Set(names.filter(value => value && !channel.test(value)))]
}

export function editedShotParams(data: CanvasGraphNodeData & { nodeType: string }, prompt?: string, includeUnlisted = false) {
  const before = data.prompt || ''
  if (data.nodeType !== 'video_generation' || data.workspace_id || prompt === undefined || prompt === before
    || prompt.includes('<d>') || before.includes('<d>')) return data.params
  const params = { ...data.params }
  // 只在读取栏目时忽略列表、加粗等排版，保留用户的原稿。
  const fields = (text: string) => text.replace(/^[ \t]*(?:[-•*][ \t]+)?/gm, '').replace(/\*\*/g, '')
  const source = fields(prompt)
  const previous = fields(before)
  const scene = /^(?:场景|场景名称|地点|scene)[ \t]*(?:[（(]([^）)\n]+)[）)])?[ \t]*[：:][ \t]*(.*)$/im
  const place = source.match(scene)
  if (place?.[0] !== previous.match(scene)?.[0]) {
    delete params.scene_name
    if (place?.[1]) params.scene_key = place[1].trim()
    else delete params.scene_key
    if (place?.[2]) params.scene = name(place[2]).replace(/。$/, '')
    else delete params.scene
  }
  const time = /^(?:场景时间|时段|time(?: of day)?)[ \t]*[：:](.*)$/im
  const when = source.match(time)?.[1].trim().replace(/。$/, '')
  if (when !== previous.match(time)?.[1].trim().replace(/。$/, '')) {
    if (when) params.scene_time = when
    else delete params.scene_time
  }
  for (const [key, pattern] of [
    ['characters', /^(?:在场角色|出镜角色|出场角色|出场人物|人物|角色|characters|cast)[ \t]*[：:](.*)$/im],
    ['props', /^(?:本镜道具|道具|objects|props)[ \t]*[：:](.*)$/im],
  ] as const) {
    const value = source.match(pattern)?.[1]
    if (value === previous.match(pattern)?.[1]) continue
    const names = value?.trim().replace(/。$/, '').split(/[、，,]/).map(name).filter(Boolean)
    if (names?.length) params[key] = names
    else delete params[key]
  }
  const notes = /^人物与道具变化[：:](.*)$/m
  const changed = prompt.match(notes)?.[1].trim()
  if (changed !== before.match(notes)?.[1].trim()) {
    if (changed) params.continuity_notes = changed
    else delete params.continuity_notes
  }
  if (params.audio_mode === 'silent' || params.audio_mode === 'singing') return params
  const actors = [...cast(data.params?.characters), ...cast(params.characters), name(params.speaker)].filter(Boolean)
  const lines = shotLines(prompt, actors, includeUnlisted)
  const old = shotLines(before, actors, includeUnlisted)
  if (!lines.length && !old.length) return params
  if (data.params?.characters === params.characters && lines.length === old.length
    && lines.every((cue, i) => cue.line === old[i].line)) return params
  delete params.dialogue
  delete params.speaker
  delete params.audio_mode
  if (lines.length) {
    const first = lines[0]
    params.dialogue = lines.length === 1 ? first.words : lines.map(cue => cue.line).join('\n')
    if (first.speaker && lines.every(cue => cue.speaker === first.speaker)) params.speaker = first.speaker
    params.audio_mode = lines.every(cue => cue.off || voiceOutsideShot(cue.speaker, params.characters)) ? 'voiceover' : 'dialogue'
  }
  return params
}
