import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, api, get, patch, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import { friendlyError } from '../lib/friendlyError'
import {
  PART_CHAR_LIMIT,
  chapterHeadings,
  chapterPrints,
  countText,
  estimateEpisodes,
  findDuplicate,
  headPrint,
  leadingImportedChapters,
  normalizeTexts,
  splitIntoParts,
  textPrefix,
} from '../lib/scriptParts'
import { SCRIPT_ACCEPT, readScriptFile } from '../pages/comic-home/scriptFile'
import type { Episode, Project, ProjectAsset, ScriptOut } from '../lib/types'
import Modal from './Modal'
import { progressGlideStyle } from '../lib/taskProgress'

type Draft = { title: string; script_text: string }
type ImportInput = { source: string; queue: string[]; queueTotal: number }
type NewAsset = { kind: 'character' | 'scene' | 'prop'; name: string; description: string }
/** 每次「继续导入」记一条，存在 project.config.import_parts：显示导入进度、判断重复导入。
    chapters（p12 新增，老记录没有）：这一段每章开头的指纹，下次能认出「开头几章已经导入过」 */
type ImportPart = { at: string; chars: number; head: string; label: string; from: number; to: number; chapters?: string[] }

const KIND_LABEL: Record<string, string> = { character: '角色', scene: '场景', prop: '道具' }

/**
 * 分批导入长篇：把小说 / 剧本的下一部分粘贴或上传进来 → 解析成分集（带前文设定和上一集结尾做上下文）
 * → 预览确认 → 追加分集，新出现的人物 / 场景 / 道具进素材设定待生成。
 * 超过单次上限时按章节自动切分，逐段导入。
 */
export default function EpisodeContinuationModal({
  projectId, lastEpisode, onClose, onAdded, onEpisodesRefreshed, onAssetsChanged,
}: {
  projectId: string
  lastEpisode: Episode
  onClose: () => void
  onAdded: (episodes: Episode[]) => void
  onEpisodesRefreshed: (episodes: Episode[]) => void
  /** 新建了素材：父级重新拉素材列表 */
  onAssetsChanged?: () => void
}) {
  const ask = useAsk()
  const toast = useToast()
  const [last, setLast] = useState<Episode | null>(lastEpisode)
  const [input, setInput] = useState<ImportInput>({ source: '', queue: [], queueTotal: 0 })
  const [parsedInput, setParsedInput] = useState<ImportInput | null>(null)
  const [showingPreview, setShowingPreview] = useState(false)
  const { source, queue, queueTotal } = showingPreview && parsedInput ? parsedInput : input
  const inputChanged = parsedInput !== null && (input.source.trim() !== parsedInput.source.trim() || input.queue !== parsedInput.queue)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [removedDrafts, setRemovedDrafts] = useState<{ offset: number; draft: Draft }[]>([])
  const lastRemoved = removedDrafts.at(-1)
  const [newAssets, setNewAssets] = useState<Array<NewAsset & { on: boolean }>>([])
  const [busy, setBusy] = useState<'parse' | 'save' | 'file' | null>(null)
  const sourceLocked = busy === 'parse' || busy === 'save'
  const fileReadSeq = useRef(0)
  const [error, setError] = useState('')
  const [parts, setParts] = useState<ImportPart[]>([])
  const [rawText, setRawText] = useState('')
  const [serverEpisodes, setServerEpisodes] = useState<Episode[] | null>(null)
  const [addedAll, setAddedAll] = useState<Episode[]>([])
  const index = (last?.index ?? 0) + 1
  const base = `/projects/${projectId}/episodes`

  function setSource(text: string) {
    setInput(current => ({ ...current, source: text }))
  }

  /* 已导入了什么：首次分析的原文 + 之后每次继续导入的记录 + 现有分集正文（判断重复用） */
  useEffect(() => {
    let stop = false
    void Promise.all([
      get<{ project: Project }>(`/projects/${projectId}`),
      get<ScriptOut>(`/projects/${projectId}/script`),
    ]).then(([{ project }, script]) => {
      if (stop) return
      const records = project.config?.import_parts
      if (Array.isArray(records)) setParts(current => current.length ? current : records)
      setRawText(script.raw_text || '')
      setServerEpisodes(current => current ?? script.episodes)
    }).catch(() => undefined)
    return () => {
      stop = true
      fileReadSeq.current++
    }
  }, [projectId])

  const chars = countText(source)
  const estimate = estimateEpisodes(source)
  const heads = useMemo(() => chapterHeadings(source), [source])
  /* p12：已导入的文字只在打开时 / 追加后归一化一次，别每按一个键都把几十万字重算一遍 */
  const rawHead = useMemo(() => headPrint(rawText), [rawText])
  // 列表可能晚于追加请求才返回，按 ID 合并本次已确认保存的分集。
  const savedEpisodes = useMemo(() => {
    const byId = new Map(addedAll.map(episode => [episode.id, episode]))
    for (const episode of serverEpisodes ?? []) byId.set(episode.id, episode)
    return Array.from(byId.values())
  }, [serverEpisodes, addedAll])
  const texts = useMemo(() => [
    rawText,
    ...savedEpisodes.flatMap(episode => [episode.script_text || '', episode.synopsis || '']),
  ], [rawText, savedEpisodes])
  const normTexts = useMemo(() => normalizeTexts(texts), [texts])
  const duplicate = useMemo(
    () => (source.trim() ? findDuplicate(source, { heads: [rawHead, ...parts.map((p) => p.head)], texts, norm: normTexts }) : null),
    [source, rawHead, parts, texts, normTexts],
  )
  /* p12：从上次导入的最后一章开始复制是最常见的重复——认出开头已导入的几章，给一键去掉 */
  const overlap = useMemo(
    () => (source.trim()
      ? leadingImportedChapters(source, {
        prints: parts.flatMap((p) => (Array.isArray(p.chapters) ? p.chapters : [])),
        norm: normTexts,
      })
      : null),
    [source, parts, normTexts],
  )
  const overlapPartial = !!overlap && overlap.count > 0 && !!overlap.rest.trim()
  const tooLong = chars > PART_CHAR_LIMIT
  const splitParts = useMemo(() => tooLong ? splitIntoParts(source) : [], [source, tooLong])
  /* 11-24：解析是一次同步文本调用，没有后端进度；按字数估一个时间（实测 5,843 字约 45 秒），
     显示已用时间和估算进度条，超时后停在 95%。解析中可以取消。 */
  const parseAbort = useRef<AbortController | null>(null)
  const [parseStart, setParseStart] = useState<number | null>(null)
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (parseStart === null) return
    const timer = window.setInterval(() => setNow(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [parseStart])
  const parseEstimateSec = Math.max(25, Math.round(15 + chars / 180))
  const parseElapsedSec = parseStart === null ? 0 : Math.max(0, Math.round((now - parseStart) / 1000))
  const parsePercent = parseStart === null ? 0
    : Math.min(95, Math.round(95 * (1 - Math.exp(-parseElapsedSec / (parseEstimateSec * 0.75)))))
  const lastPart = parts[parts.length - 1]

  function cancelParse() {
    parseAbort.current?.abort()
  }

  async function close() {
    if (busy === 'parse') {
      if (!await ask.confirm({
        title: '停止解析？',
        body: '已经发给文本模型的这次请求会照常计费，结果不会用上；粘贴的内容会保留在输入框里。',
        okText: '停止解析',
        danger: true,
      })) return
      cancelParse()
      return
    }
    if (busy === 'save') return
    if ((source.trim() || drafts.length || queue.length) && !await ask.confirm({
      title: '放弃还没导入的内容？',
      body: queue.length ? `还有 ${queue.length} 段没导入，关掉后需要重新粘贴。` : '粘贴或解析好的内容还没追加到剧本里。',
      okText: '放弃',
      danger: true,
    })) return
    if (addedAll.length) onAdded(addedAll)
    else onClose()
  }

  async function loadFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (file) await readInto(file)
  }

  /* 11-24：文件也可以直接拖进输入框（和「上传文件」同一套读取） */
  const [dragOver, setDragOver] = useState(false)
  const hasFiles = (event: React.DragEvent) => Array.from(event.dataTransfer?.types || []).includes('Files')
  function onDrop(event: React.DragEvent<HTMLElement>) {
    if (!hasFiles(event)) return
    event.preventDefault()
    setDragOver(false)
    const file = event.dataTransfer.files?.[0]
    if (file && !sourceLocked) void readInto(file)
  }

  async function readInto(file: File) {
    const seq = ++fileReadSeq.current
    setBusy('file')
    try {
      if (source.trim() && !await ask.confirm({ title: '用这个文件替换输入框里的内容？', okText: '替换', danger: true })) return
      if (seq !== fileReadSeq.current) return
      setError('')
      const out = await readScriptFile(file)
      if (seq !== fileReadSeq.current) return
      setSource(out.text)
      toast.ok(`已读入 ${file.name}（${out.chars.toLocaleString()} 字）`)
    } catch (err) {
      if (seq === fileReadSeq.current) setError(friendlyError(err).text)
    } finally {
      if (seq === fileReadSeq.current) setBusy(null)
    }
  }

  function autoSplit() {
    if (splitParts.length <= 1) return
    setInput({
      source: splitParts[0],
      queue: [...splitParts.slice(1), ...queue],
      queueTotal: (queueTotal || 1) + splitParts.length - 1,
    })
    toast.ok(`当前内容已切成 ${splitParts.length} 段`)
  }

  /** p12：去掉开头已经导入过的几章（只改输入框，不花钱） */
  function dropOverlap() {
    if (!overlap || !overlapPartial) return
    setSource(overlap.rest)
    toast.ok(`已去掉开头已导入的 ${overlap.count} 章`)
  }

  async function parse() {
    if (overlapPartial && overlap) {
      if (!await ask.confirm({
        title: `保留开头 ${overlap.count} 章一起解析？`,
        body: '这些章节与导入记录匹配，继续解析可能生成重复分集。',
        okText: '保留并解析',
      })) return
    } else if (duplicate && !await ask.confirm({
      title: '这段好像已经导入过',
      body: `${duplicate}。重复导入会多出内容相同的分集，解析也会照常消耗文本额度。确定要继续解析吗？`,
      okText: '仍然导入',
      danger: true,
    })) return
    setBusy('parse')
    setError('')
    const controller = new AbortController()
    parseAbort.current = controller
    setParseStart(Date.now())
    setNow(Date.now())
    try {
      const result = await api<{ episodes: Draft[]; new_assets?: NewAsset[] }>(`${base}/parse`, {
        method: 'POST', body: { text: source.trim() }, signal: controller.signal,
      })
      if (controller.signal.aborted) return
      /* p12：老后端 / 异常返回没有分集时别「点了没反应」 */
      if (!Array.isArray(result?.episodes) || !result.episodes.length) {
        setError('没有解析出分集，内容还在输入框里。可以再点一次「解析成分集」，或者把内容切短一些再试')
        return
      }
      /* 11-25：集号界面上单独显示，标题里的「第4集」前缀去掉（只去「集 / 话 / EP」）；后端重启后也会去 */
      setDrafts(result.episodes.map((draft) => {
        const stripped = draft.title.replace(/^\s*(?:#{1,6}\s*)?(?:第\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*[集话話]|EP\s*\d+)[\s：:、.．·\-—–]*/i, '').trim()
        return { ...draft, title: stripped || draft.title }
      }))
      setNewAssets((result.new_assets || []).map((asset) => ({ ...asset, on: true })))
      setRemovedDrafts([])
      setParsedInput(input)
      setShowingPreview(true)
    } catch (err) {
      if (controller.signal.aborted) toast.ok('已停止解析，内容还在输入框里')
      else setError(friendlyError(err).text)
    } finally {
      if (parseAbort.current === controller) parseAbort.current = null
      setParseStart(null)
      setBusy(null)
    }
  }

  async function refreshEpisodes() {
    const { items } = await get<{ items: Episode[] }>(base)
    setServerEpisodes(items)
    onEpisodesRefreshed(items)
    return items
  }

  async function save() {
    if (inputChanged && !await ask.confirm({
      title: '采用上次预览追加？',
      body: '将按上次预览追加分集并沿用当时的分段。之后对原文和分段的修改会被放弃。',
      okText: '采用上次预览',
    })) return
    setBusy('save')
    setError('')
    try {
      // 原文章节和分集并非一一对应。只追加部分分集时，用保存的正文比对重复。
      const partial = removedDrafts.length > 0
      const sourceLabel = heads[0] || textPrefix(source.trim().split('\n', 1)[0], 24)
      const part = {
        chars: partial ? drafts.reduce((total, draft) => total + countText(draft.script_text), 0) : chars,
        head: partial ? '' : headPrint(source, 40),
        label: textPrefix(partial ? drafts[0].title.trim() : sourceLabel, 128),
        chapters: partial ? [] : chapterPrints(source).slice(0, 200),
      }
      const result = await post<{ episodes: Episode[]; import_parts?: ImportPart[] }>(`${base}/append`, {
        episodes: drafts, last_episode_id: last?.id ?? null, import_part: part,
      })
      const added = result.episodes
      let historyNote = ''
      if (Array.isArray(result.import_parts)) {
        setParts(result.import_parts)
      } else {
        // 旧版后端只返回分集，用原有项目接口补记进度。补记失败时分集已经保存。
        const record = { ...part, at: new Date().toISOString(), from: added[0].index, to: added[added.length - 1].index }
        try {
          const { project } = await get<{ project: Project }>(`/projects/${projectId}`)
          const previous = project.config?.import_parts
          const updated = [...(Array.isArray(previous) ? previous : []), record]
          await patch(`/projects/${projectId}`, { config: { import_parts: updated } })
          setParts(updated)
        } catch {
          setParts(current => [...current, record])
          historyNote = '，导入进度可能未保存'
        }
      }
      /* 新出现的人物 / 场景 / 道具进素材设定（待生成）；后端按名字去过重，这里再挡一次同名 */
      const picked = newAssets.filter((asset) => asset.on)
      let createdAssets = 0
      let failedAssets = 0
      if (picked.length) {
        let existing: ProjectAsset[] = []
        try {
          existing = (await get<{ items: ProjectAsset[] }>(`/projects/${projectId}/assets`)).items || []
        } catch { /* 拿不到就照常建，后端不会因为重名报错 */ }
        for (const asset of picked) {
          if (existing.some((row) => row.kind === asset.kind && row.name.trim() === asset.name.trim())) continue
          try {
            await post(`/projects/${projectId}/assets`, {
              kind: asset.kind, name: asset.name, description: asset.description || null,
              /* 11-24：记下属于新追加的这几集，第 1 集的「本集素材」就不会混进来 */
              episode_indexes: added.map((e) => e.index).filter((n) => typeof n === 'number'),
            })
            createdAssets += 1
          } catch { failedAssets += 1 /* 单条失败不影响分集追加，最后统一提示 */ }
        }
        if (createdAssets) onAssetsChanged?.()
      }
      const allAdded = [...addedAll, ...added]
      setAddedAll(allAdded)
      const assetNote = (createdAssets ? `，新增 ${createdAssets} 个素材待生成` : '') +
        (failedAssets ? `；${failedAssets} 个新素材没建上，可以到「素材」页手动新建` : '')
      const notify = historyNote || failedAssets ? toast.warn : toast.ok
      const message = `已追加 ${added.length} 集${assetNote}${historyNote}`
      if (queue.length) {
        /* 还有下一段：自动填进来，父级先刷新分集列表 */
        setLast(added.at(-1) ?? last)
        try {
          await refreshEpisodes()
        } catch { /* 已追加的分集仍可从本次保存结果中取得 */ }
        setInput({ source: queue[0], queue: queue.slice(1), queueTotal })
        setParsedInput(null)
        setShowingPreview(false)
        setDrafts([])
        setRemovedDrafts([])
        setNewAssets([])
        notify(`${message}。已填入第 ${queueTotal - queue.length + 1}/${queueTotal} 段`)
      } else {
        notify(message)
        onAdded(allAdded)
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        try {
          const items = await refreshEpisodes()
          setLast(items.at(-1) ?? null)
          setError('分集列表已更新，解析结果已保留。请核对新集号后再追加。')
        } catch {
          setError('分集列表刷新失败，解析结果已保留。请稍后重试。')
        }
      } else {
        setError(friendlyError(err).text)
      }
    } finally {
      setBusy(null)
    }
  }

  const importedCount = (rawHead ? 1 : 0) + parts.length
  const incompleteOffset = drafts.findIndex(draft => !draft.title.trim() || !draft.script_text.trim())
  const needsTitle = incompleteOffset >= 0 && !drafts[incompleteOffset].title.trim()
  const correctionLabel = incompleteOffset < 0 ? '' : `补填第 ${index + incompleteOffset} 集${needsTitle ? '标题' : '正文'}`
  const correctionFieldId = `continuation-${needsTitle ? 'title' : 'script'}-${incompleteOffset}`

  function removeDraft(offset: number) {
    setRemovedDrafts([...removedDrafts, { offset, draft: drafts[offset] }])
    setDrafts(drafts.filter((_, i) => i !== offset))
  }

  function undoRemoval() {
    if (!lastRemoved) return
    const { offset, draft } = lastRemoved
    setDrafts([...drafts.slice(0, offset), draft, ...drafts.slice(offset)])
    setRemovedDrafts(removedDrafts.slice(0, -1))
  }

  return (
    <Modal
      open
      width={720}
      title={showingPreview ? (inputChanged ? '上次分集预览' : '确认导入的分集') : '继续导入下一部分'}
      sub={showingPreview
        ? `本次将追加 ${drafts.length} 集，接在第 ${index - 1} 集后面。可以先改正文再追加。`
        : '长篇小说可以一部分一部分地导入：每次粘贴或上传后面的章节，AI 会结合前文的人物和上一集结尾整理成新的分集。'}
      onClose={() => void close()}
      footer={<>
        {showingPreview && lastRemoved && (
          <button type="button" className="sf-btn" style={{ marginRight: 'auto' }} disabled={!!busy}
            title={`恢复${lastRemoved.draft.title.trim() || '刚移出的分集'}`} onClick={undoRemoval}>撤销移除</button>
        )}
        {!busy && showingPreview && correctionLabel && (
          <button type="button" className="sf-btn sm" style={{ marginRight: 'auto' }} aria-controls={correctionFieldId}
            onClick={() => {
              const field = document.getElementById(correctionFieldId)
              field?.focus({ preventScroll: true })
              field?.scrollIntoView({ block: 'center' })
            }}>{correctionLabel}</button>
        )}
        {!busy && !showingPreview && !source.trim() && (
          <span className="sf-small" style={{ color: '#f5b041', marginRight: 'auto' }}>
            先粘贴或上传下一部分的原文，才能「解析成分集」
          </span>
        )}
        {busy === 'parse' ? (
          <button className="sf-btn" onClick={cancelParse} title="停止这次解析（已发出的请求照常计费）">停止解析</button>
        ) : (
          <button className="sf-btn" disabled={busy === 'save'} title={busy === 'save' ? '正在处理，稍等' : undefined} onClick={() => void close()}>{addedAll.length ? '完成' : '取消'}</button>
        )}
        {showingPreview ? <>
          <button className="sf-btn" disabled={!!busy} title={busy ? '正在处理，稍等' : undefined} onClick={() => {
            setShowingPreview(false)
            setError('')
          }}>返回原文</button>
          <button className="sf-btn primary" disabled={!!busy || incompleteOffset >= 0}
            title={busy ? '正在处理，稍等' : correctionLabel || '追加后不花钱；之后拆分镜、出图、出片时才会再用额度'}
            onClick={() => void save()}>
            {busy === 'save' ? '正在追加…' : `追加 ${drafts.length} 集${queue.length ? '，继续下一段' : ''}`}
          </button>
        </> : <>
          <button className={parsedInput && !inputChanged ? 'sf-btn' : 'sf-btn primary'} disabled={!!busy || !source.trim() || tooLong} onClick={() => void parse()}
            title={tooLong ? `单次最多 ${PART_CHAR_LIMIT.toLocaleString()} 字，先按章节切分` : busy ? '正在处理，稍等' : !source.trim() ? '先粘贴或上传下一部分的原文' : undefined}>
            {busy === 'parse' ? '正在解析…' : overlapPartial ? '按完整原文解析' : drafts.length ? '重新解析' : '解析成分集'}
          </button>
          {parsedInput && <button className={inputChanged ? 'sf-btn' : 'sf-btn primary'} disabled={!!busy} onClick={() => {
            setShowingPreview(true)
            setError('')
          }}>{inputChanged ? '查看上次预览' : '返回分集预览'}</button>}
        </>}
      </>}
    >
      <div className="sf-small sf-muted" style={{ marginBottom: 10, lineHeight: 1.7 }}>
        已导入 {importedCount || 1} 部分 · 共 {serverEpisodes ? savedEpisodes.length : index - 1} 集
        {lastPart ? ` · 上次导入：${lastPart.label}（第 ${lastPart.from}${lastPart.to !== lastPart.from ? `–${lastPart.to}` : ''} 集）` : ''}
        {queueTotal > 1 ? ` · 本次分段导入：第 ${queueTotal - queue.length}/${queueTotal} 段` : ''}
      </div>
      {showingPreview ? (
        <>
          {drafts.map((draft, offset) => (
            <div className="sf-field" key={offset}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                <label className="sf-label" htmlFor={`continuation-script-${offset}`} style={{ margin: 0, flex: 'none' }}>
                  第 {index + offset} 集
                </label>
                <input id={`continuation-title-${offset}`} className="sf-input" style={{ flex: 1, minWidth: 0 }} value={draft.title} maxLength={128} disabled={!!busy}
                  required aria-invalid={!draft.title.trim()}
                  aria-label={`第 ${index + offset} 集标题`} placeholder="这一集的标题"
                  onChange={(event) => {
                    const title = event.target.value
                    setDrafts((current) => current.map((item, i) => i === offset ? { ...item, title } : item))
                  }} />
                {drafts.length > 1 ? (
                  <button type="button" className="sf-btn sm" disabled={!!busy}
                    title={`移出第 ${index + offset} 集，追加前可以撤销`}
                    onClick={() => removeDraft(offset)}>
                    移出本次导入
                  </button>
                ) : null}
              </div>
              <textarea id={`continuation-script-${offset}`} className="sf-textarea" rows={7} maxLength={100000}
                required aria-invalid={!draft.script_text.trim()} aria-label={`第 ${index + offset} 集 · ${draft.title.trim() || '剧本正文'}`}
                value={draft.script_text} disabled={!!busy} onChange={(event) => {
                  const scriptText = event.target.value
                  setDrafts((current) => current.map((item, i) => i === offset ? { ...item, script_text: scriptText } : item))
                }} />
            </div>
          ))}
          <div className="sf-field">
            <span className="sf-label">
              这一段新出现的素材{newAssets.length ? `（${newAssets.filter((a) => a.on).length}/${newAssets.length} 个会加入素材设定，待生成）` : ''}
            </span>
            {newAssets.length ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {newAssets.map((asset, i) => (
                  <label key={`${asset.kind}:${asset.name}`} className="sf-tag" title={asset.description || undefined}
                    style={{ cursor: 'pointer', display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <input type="checkbox" checked={asset.on} disabled={!!busy}
                      onChange={(event) => {
                        const on = event.target.checked
                        setNewAssets((current) => current.map((item, k) => (k === i ? { ...item, on } : item)))
                      }} />
                    {KIND_LABEL[asset.kind] || '素材'} · {asset.name}
                  </label>
                ))}
              </div>
            ) : (
              <div className="sf-small sf-muted">没有新的人物或场景：已有的素材会直接复用，不会重复创建。</div>
            )}
          </div>
        </>
      ) : (
        <div className="sf-field">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <label className="sf-label" htmlFor="continuation-source" style={{ margin: 0 }}>下一部分的内容</label>
            <span className="sf-grow" />
            {busy === 'file' && <span className="sf-small sf-muted" role="status">正在读取文件…</span>}
            <label className="sf-btn sm" title="支持 TXT / DOCX / PDF"
              /* 11-26 打磨16：label 本身拿不到键盘焦点，补上 Tab / Enter / 空格 */
              role="button" tabIndex={sourceLocked ? -1 : 0} aria-disabled={sourceLocked}
              style={sourceLocked ? { opacity: 0.5, cursor: 'not-allowed' } : undefined}
              onKeyDown={(event) => {
                if (sourceLocked || (event.key !== 'Enter' && event.key !== ' ')) return
                event.preventDefault()
                event.currentTarget.querySelector('input')?.click()
              }}>
              {busy === 'file' ? '改选文件' : '上传文件'}
              <input type="file" accept={SCRIPT_ACCEPT} style={{ display: 'none' }} disabled={sourceLocked}
                onChange={(event) => void loadFile(event)} />
            </label>
          </div>
          <div
            style={{ position: 'relative' }}
            onDragEnter={(event) => { if (hasFiles(event)) { event.preventDefault(); setDragOver(!sourceLocked) } }}
            onDragOver={(event) => { if (hasFiles(event)) { event.preventDefault(); event.dataTransfer.dropEffect = sourceLocked ? 'none' : 'copy' } }}
            onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragOver(false) }}
            onDrop={onDrop}
          >
          <textarea id="continuation-source" className="sf-textarea" rows={12}
            style={dragOver ? { outline: '2px dashed #a58bff', outlineOffset: -4 } : undefined}
            placeholder={`从第 ${index} 集（或原文的下一章）开始粘贴，也可以把 TXT / DOCX / PDF 文件直接拖进来。可以一次粘贴多章，每章 / 每集标题单独一行。`}
            value={source} disabled={sourceLocked} onChange={(event) => {
              fileReadSeq.current++
              if (busy === 'file') setBusy(null)
              setError('')
              setSource(event.target.value)
            }} />
            {dragOver ? (
              <div style={{ position: 'absolute', inset: 0, display: 'grid', placeItems: 'center', pointerEvents: 'none',
                borderRadius: 10, background: 'rgba(165, 139, 255, 0.10)', color: '#d9ccff', fontSize: 13 }}>
                松开鼠标读入文件（TXT / DOCX / PDF）
              </div>
            ) : null}
          </div>
          {busy === 'parse' ? (
            <div style={{ marginTop: 10 }} role="status" aria-live="polite">
              <div className="sf-small" style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, color: '#d9ccff' }}>
                <span>
                  {parseElapsedSec < 3 ? '正在发给文本模型…'
                    : parseElapsedSec <= parseEstimateSec ? `正在按剧情拆集、整理成剧本（预计 ${estimate} 集左右）`
                      : '比预计慢，模型还在写，请稍候'}
                </span>
                <span>已用 {parseElapsedSec} 秒 · 预计约 {parseEstimateSec} 秒</span>
              </div>
              <div className="sf-clip-progress" style={{ position: 'relative', height: 4, borderRadius: 2, overflow: 'hidden', background: '#2a2a31' }}>
                <i className="sf-m-fill is-striped" style={{ position: 'absolute', inset: 0, background: '#a58bff', ...progressGlideStyle(parsePercent, true) }} />
              </div>
            </div>
          ) : null}
          {source.trim() ? (
            <div className="sf-small sf-muted" style={{ marginTop: 6 }}>
              本段 {chars.toLocaleString()} 字 · 预计 {estimate} 集
              {heads.length ? ` · ${heads[0]}${heads.length > 1 ? ` … ${heads[heads.length - 1]}（${heads.length} 章）` : ''}` : ''}
              {queue.length ? ` · 后面还排着 ${queue.length} 段` : ''}
              <div>{drafts.length ? '重新解析会消耗文本额度，成功后替换当前分集预览。' : '点「解析成分集」会调用一次文本模型（消耗少量文本额度）；解析完先给你看，确认后才追加。'}</div>
            </div>
          ) : null}
          {overlapPartial && overlap ? (
            <div className="sh-entry-warn" role="alert" style={{ marginTop: 8, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>开头 {overlap.count} 章（{overlap.labels.slice(0, 3).join('、')}{overlap.labels.length > 3 ? ' 等' : ''}）与导入记录匹配。</span>
              <button type="button" className="sf-btn sm primary" onClick={dropOverlap} disabled={!!busy}>
                去掉这 {overlap.count} 章
              </button>
            </div>
          ) : duplicate ? (
            <div className="sh-entry-warn" role="alert" style={{ marginTop: 8 }}>
              这段好像已经导入过：{duplicate}。确认不是重复内容再继续。
            </div>
          ) : null}
          {tooLong ? (
            <div className="sh-entry-warn" role="alert" style={{ marginTop: 8, display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
              <span>本段 {chars.toLocaleString()} 字，超过单次导入上限 {PART_CHAR_LIMIT.toLocaleString()} 字。可以按章节自动切成几段，逐段导入。</span>
              {/* 超长时「解析成分集」是灰的，这里才是这一屏唯一能往下走的操作，做成主按钮 */}
              <button type="button" className="sf-btn sm primary" onClick={autoSplit} disabled={!!busy}>
                按章节自动切分（{splitParts.length} 段）
              </button>
            </div>
          ) : null}
        </div>
      )}
      {error && <div className="sf-hint" role="alert" style={{ color: '#ff9b9b' }}>{error}</div>}
    </Modal>
  )
}
