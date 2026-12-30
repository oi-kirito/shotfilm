import { useCallback, useEffect, useRef, useState } from 'react'
import { Info, LoaderCircle, MoreHorizontal, Plus, RefreshCw, Star, Trash2 } from 'lucide-react'
import { del, get, patch, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import ChipSelect from './ChipSelect'
import { isOldBackend, errText, shortBackupPath, type CleanupPlan, type OrphanCleanupOut } from './useProviderDelete'
import {
  GENERATION_UNKNOWN_HINT,
  SEEDREAM_GENERATIONS,
  SEEDREAM_GENERATION_FIELD,
  generationFromModelId,
  normalizeGeneration,
} from '../lib/modelSizePolicy'

/* 渠道 → 模型清单，直接嵌在设置里服务详情的「模型」一节（原来是弹窗里再弹一个「模型清单」弹窗）。
 *
 * 上游只会给一串模型 id，既不说属于哪个场景，也不管要不要出现在选择器里，所以分两步：
 *   拉取（只读，不写库）→ 挑几个「加入」→ 才真正落成目录里的一条。
 * 已进目录的可以改展示名 / 改场景 / 关「展示」/ 移除 ——「展示」关掉是软删，
 * 用户端立刻看不到，但配置留着，改主意了打开就行。
 */

type Scene = { key: string; label: string }

type ModelEntryRow = {
  id: string
  scene: string
  scene_label: string
  name: string
  upstream_model: string
  enabled: boolean
  is_default: boolean
  sort_order: number
  capabilities: Record<string, unknown>
}

type Discovered = { id: string; owned_by?: string | null }

type DiscoverResult = {
  ok: boolean
  items: Discovered[]
  error?: string
  note?: string
  mock?: boolean
  tried?: string[]
  count?: number
}

const TIPS =
  '打开「展示」的模型会出现在生成页的模型选择器里；关掉只是隐藏，配置留着。\n' +
  '☆ 设为默认：同一场景（文本 / 图像 / 视频…）全站只有一条默认，跨渠道唯一，换一条会顶掉原来那条。\n' +
  '各渠道里打开「展示」的模型会并列出现，各走各的渠道。'

const CHARACTER_REFERENCE_OPTS = [
  { value: 'bust', label: '正面头像' },
  { value: 'sheet', label: '完整多视图' },
]

/* 打磨 6：方舟图像模型的「Seedream 版本」。用 ep- 接入点 id 接的模型认不出是哪一代，选了以后档位和像素范围
 * 按那一代算（5.x 没有 4K）。存在 capabilities.seedream_generation；「自动识别」= 不存这个键，按模型 id 认。 */
const SPECIAL_IMAGE_PROTOCOLS = new Set(['grsai', 'aggregator', 'media', 'muse2api'])

function showsSeedreamGeneration(row: ModelEntryRow, providerProtocol?: string): boolean {
  if (row.scene !== 'image_generation') return false
  if ((providerProtocol || 'ark').toLowerCase() !== 'ark') return false
  const proto = String(row.capabilities?.image_protocol || '').trim().toLowerCase()
  return !proto || !SPECIAL_IMAGE_PROTOCOLS.has(proto)
}

function seedreamGenerationOpts(upstreamModel: string) {
  const guess = generationFromModelId(upstreamModel)
  return [
    { value: 'auto', label: guess ? `Seedream 版本：自动（${guess}）` : 'Seedream 版本：自动（认不出）' },
    ...Object.keys(SEEDREAM_GENERATIONS).map((g) => ({ value: g, label: `Seedream ${g}` })),
  ]
}

export default function ChannelModelsSection({
  providerKey,
  providerName,
  providerProtocol,
  onChanged,
}: {
  providerKey: string
  providerName: string
  /** 渠道协议（ark / openai / muse2api）：只有方舟渠道的图像模型才显示「Seedream 版本」 */
  providerProtocol?: string
  /** 目录变了 → 通知外层（「当前使用」和模型选择器的候选集变了） */
  onChanged?: () => void
}) {
  const toast = useToast()
  const ask = useAsk()

  const [entries, setEntries] = useState<ModelEntryRow[]>([])
  const [scenes, setScenes] = useState<Scene[]>([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('')
  const [discovering, setDiscovering] = useState(false)
  const [found, setFound] = useState<Discovered[] | null>(null)
  const [findMsg, setFindMsg] = useState('')
  const [findBad, setFindBad] = useState(false)
  /* 展示名是输入框，边打边 PATCH 会刷出一堆请求；先存草稿，失焦/回车再提交 */
  const [draft, setDraft] = useState<Record<string, string>>({})
  /* 上游一次能拉上百个模型 —— 本地按 id 过滤 */
  const [q, setQ] = useState('')
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const data = await get<{ items: ModelEntryRow[]; scenes: Scene[] }>('/models/entries', {
        provider_key: providerKey,
      })
      setEntries(data.items)
      setScenes(data.scenes)
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [providerKey, toast])

  /* 切到另一个服务：清掉上一个服务的拉取结果和草稿 */
  useEffect(() => {
    setFound(null)
    setFindMsg('')
    setDraft({})
    setQ('')
    setMenuOpen(false)
    void load()
  }, [load])

  useEffect(() => {
    if (!menuOpen) return
    const onDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [menuOpen])

  async function discover() {
    setDiscovering(true)
    setFindMsg('')
    setFindBad(false)
    setQ('')
    try {
      const r = await post<DiscoverResult>(`/models/providers/${providerKey}/discover`)
      setFound(r.items || [])
      if (!r.ok) {
        setFindBad(true)
        setFindMsg(r.error || '拉取失败')
      } else {
        setFindMsg(
          `拉到 ${r.items.length} 个模型` + (r.mock ? '（演示清单）' : '') + (r.note ? ` · ${r.note}` : ''),
        )
      }
    } catch (e) {
      setFound([])
      setFindBad(true)
      setFindMsg((e as Error).message)
    } finally {
      setDiscovering(false)
    }
  }

  async function addOne(m: Discovered) {
    setBusyId(m.id)
    try {
      const r = await post<{ entry: ModelEntryRow }>('/models/entries', {
        provider_key: providerKey,
        upstream_model: m.id,
      })
      setEntries((prev) => [...prev, r.entry])
      toast.ok(`已加入：${r.entry.name}`)
      onChanged?.()
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function save(row: ModelEntryRow, body: Record<string, unknown>, quiet = false) {
    setBusyId(row.id)
    try {
      const r = await patch<{ entry: ModelEntryRow }>(`/models/entries/${row.id}`, body)
      setEntries((prev) => prev.map((x) => (x.id === row.id ? r.entry : x)))
      if (!quiet) toast.ok('已更新')
      onChanged?.()
    } catch (e) {
      toast.err((e as Error).message)
      void load()
    } finally {
      setBusyId('')
    }
  }

  /** 设为默认：默认位整场景唯一（跨渠道），后端会把同场景其它默认清掉，所以本地重新拉一遍 */
  async function setDefault(row: ModelEntryRow) {
    await save(row, { is_default: true })
    void load()
  }

  async function remove(row: ModelEntryRow) {
    const yes = await ask.confirm({
      title: `从目录里移除「${row.name}」？`,
      body: '只是不再出现在模型选择器里，上游那边不受影响。',
      okText: '移除',
      danger: true,
    })
    if (!yes) return
    setBusyId(row.id)
    try {
      await del(`/models/entries/${row.id}`)
      setEntries((prev) => prev.filter((x) => x.id !== row.id))
      toast.ok('已移除')
      onChanged?.()
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setBusyId('')
    }
  }

  async function clearAll() {
    setMenuOpen(false)
    if (entries.length === 0) return
    const yes = await ask.confirm({
      title: `清空「${providerName}」的模型清单？`,
      body: `会从目录里移除当前 ${entries.length} 条模型配置（含默认模型），上游那边不受影响。这一步不能撤销。`,
      okText: '全部移除',
      danger: true,
    })
    if (!yes) return
    setBusyId('__all__')
    try {
      await del(`/models/entries?provider_key=${encodeURIComponent(providerKey)}`)
      setEntries([])
      toast.ok('已清空')
      onChanged?.()
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setBusyId('')
    }
  }

  const inCatalog = new Set(entries.map((e) => e.upstream_model))
  const kw = q.trim().toLowerCase()
  const candidates = (found || []).filter(
    (m) => !inCatalog.has(m.id) && (!kw || m.id.toLowerCase().includes(kw)),
  )
  const sceneOpts = scenes.map((s) => ({ value: s.key, label: s.label }))
  const hiddenCount = entries.filter((e) => !e.enabled).length

  return (
    <section className="sh-set-models" aria-label={`${providerName}的模型`}>
      <div className="sh-set-sub sh-set-models-head">
        <b>模型</b>
        <small title={TIPS}>
          {loading ? '加载中…' : `已加入 ${entries.length} 个${hiddenCount ? `，${hiddenCount} 个没展示` : ''}`}
          <Info size={12} aria-hidden="true" />
        </small>
        <span className="sh-grow" />
        <button
          type="button"
          className="sh-set-btn xs"
          onClick={() => void discover()}
          disabled={discovering}
          title="按这个服务的地址和 Key 去上游拉一遍模型列表，只读，不改任何配置"
        >
          {discovering ? <LoaderCircle size={12} className="sh-set-spin" /> : <RefreshCw size={12} />}
          {found ? '重新拉取' : '拉取上游模型'}
        </button>
        {entries.length > 0 ? (
          <div className="sh-set-more" ref={menuRef}>
            <button
              type="button"
              className="sh-set-btn xs icon"
              aria-label="更多操作"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              data-esc-local={menuOpen ? '1' : undefined}
              onClick={() => setMenuOpen((value) => !value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && menuOpen) {
                  event.stopPropagation()
                  setMenuOpen(false)
                }
              }}
            >
              <MoreHorizontal size={14} />
            </button>
            {menuOpen ? (
              <div className="sh-set-more-menu" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="danger"
                  data-esc-local="1"
                  disabled={busyId === '__all__'}
                  onClick={() => void clearAll()}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.stopPropagation()
                      setMenuOpen(false)
                    }
                  }}
                >
                  <Trash2 size={13} />
                  清空这个服务的全部模型…
                </button>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {findMsg ? (
        <div className={`sh-set-models-find${findBad ? ' bad' : ''}`}>
          <span>{findBad ? '✕ ' : '✓ '}{findMsg}</span>
          {found && found.length > 0 ? (
            <input
              className="q"
              placeholder="搜索模型 id…"
              aria-label="搜索上游模型"
              value={q}
              data-esc-local={q ? '1' : undefined}
              onChange={(ev) => setQ(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Escape' && q) {
                  ev.stopPropagation()
                  setQ('')
                }
              }}
            />
          ) : null}
        </div>
      ) : null}

      {found ? (
        <div className="sh-set-models-cand">
          {found.length === 0 ? (
            <div className="sh-set-empty">上游没有返回任何模型。</div>
          ) : candidates.length === 0 ? (
            <div className="sh-set-empty">
              {kw ? `没有匹配「${q.trim()}」的模型。` : `拉到的 ${found.length} 个模型都已经加入了。`}
            </div>
          ) : (
            candidates.map((m) => (
              <div className="row" key={m.id}>
                <span className="sh-set-mono id" title={m.id}>{m.id}</span>
                {m.owned_by ? <small>{m.owned_by}</small> : null}
                <span className="sh-grow" />
                <button
                  type="button"
                  className="sh-set-btn xs"
                  onClick={() => void addOne(m)}
                  disabled={busyId === m.id}
                >
                  {busyId === m.id ? <LoaderCircle size={12} className="sh-set-spin" /> : <Plus size={12} />}
                  加入
                </button>
              </div>
            ))
          )}
        </div>
      ) : null}

      {loading ? null : entries.length === 0 ? (
        <div className="sh-set-empty">还没有模型。点右上角「拉取上游模型」，挑几个加进来。</div>
      ) : (
        <div className="sh-set-models-list">
          {entries.map((e) => (
            <div className={`row${e.enabled ? '' : ' off'}`} key={e.id}>
              <input
                className="name"
                aria-label="显示名"
                value={draft[e.id] ?? e.name}
                onChange={(ev) => setDraft((d) => ({ ...d, [e.id]: ev.target.value }))}
                onBlur={() => {
                  const v = (draft[e.id] ?? e.name).trim()
                  setDraft((d) => {
                    const n = { ...d }
                    delete n[e.id]
                    return n
                  })
                  if (v && v !== e.name) void save(e, { name: v }, true)
                }}
                onKeyDown={(ev) => {
                  if (ev.key === 'Enter') (ev.target as HTMLInputElement).blur()
                }}
              />
              <ChipSelect dark value={e.scene} options={sceneOpts} onChange={(v) => void save(e, { scene: v }, true)} />
              <div className="sh-set-model-actions">
                {e.is_default ? (
                  <span className="sh-set-badge accent" title={`${e.scene_label || '该场景'}的默认模型（全站唯一）`}>默认</span>
                ) : (
                  <button
                    type="button"
                    className="sh-set-btn xs icon"
                    title="设为该场景的默认模型（全站唯一，会顶掉其它渠道的默认）"
                    aria-label={`把「${e.name}」设为默认`}
                    disabled={busyId === e.id}
                    onClick={() => void setDefault(e)}
                  >
                    <Star size={12} />
                  </button>
                )}
                <button
                  type="button"
                  role="switch"
                  aria-checked={e.enabled}
                  aria-label={`在模型选择器里展示「${e.name}」`}
                  title={e.enabled ? '展示中：出现在生成页的模型选择器里' : '没展示：用户端看不到，配置留着'}
                  disabled={busyId === e.id}
                  className={`sh-set-switch sm${e.enabled ? ' on' : ''}`}
                  onClick={() => void save(e, { enabled: !e.enabled }, true)}
                >
                  <i />
                </button>
                <button
                  type="button"
                  className="sh-set-btn xs icon danger"
                  title="从目录里移除"
                  aria-label={`移除「${e.name}」`}
                  onClick={() => void remove(e)}
                  disabled={busyId === e.id}
                >
                  <Trash2 size={12} />
                </button>
              </div>
              <div className="sh-set-model-id">
                模型 ID
                <span className="sh-set-mono id">{e.upstream_model}</span>
              </div>
              {e.scene === 'video_generation' ? (
                <div className="sh-set-model-ref">
                  <ChipSelect
                    dark
                    label="角色参考"
                    value={e.capabilities?.character_reference_mode === 'sheet' ? 'sheet' : 'bust'}
                    options={CHARACTER_REFERENCE_OPTS}
                    title="分镜逐个处理角色参考图，不改变原图，也不限制同框人数"
                    onChange={(v) =>
                      void save(
                        e,
                        { capabilities: { ...(e.capabilities || {}), character_reference_mode: v } },
                        true,
                      )
                    }
                  />
                  <small>
                    {e.capabilities?.character_reference_mode === 'sheet'
                      ? '保留整张设定图，方便参考服装和体态。'
                      : '按角色取头像，减少重复出镜，可多人同框。'}
                  </small>
                </div>
              ) : null}
              {showsSeedreamGeneration(e, providerProtocol) ? (() => {
                const chosen = normalizeGeneration(e.capabilities?.[SEEDREAM_GENERATION_FIELD])
                const unknown = !chosen && !generationFromModelId(e.upstream_model)
                return (
                  <ChipSelect
                    dark
                    className="sh-set-model-generation"
                    value={chosen || 'auto'}
                    options={seedreamGenerationOpts(e.upstream_model)}
                    title={
                      unknown
                        ? `${GENERATION_UNKNOWN_HINT}：选了以后按那一代的像素范围和档位出图（5.0 / 5.5 没有 4K）`
                        : '按哪一代 Seedream 的像素范围和档位出图（5.0 / 5.5 没有 4K）。自动 = 按模型 id 认'
                    }
                    onChange={(v) => {
                      const caps: Record<string, unknown> = { ...(e.capabilities || {}) }
                      const g = normalizeGeneration(v)
                      if (g) caps[SEEDREAM_GENERATION_FIELD] = g
                      else delete caps[SEEDREAM_GENERATION_FIELD]
                      void save(e, { capabilities: caps }, true)
                    }}
                  />
                )
              })() : null}
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/* ================================================================
 * B3（11-25 打磨 4）：删渠道时连带删模型 + 清理孤儿模型
 *
 * 后端：GET /models/providers/{key}/delete-preview、DELETE /models/providers/{key}（级联删模型，先备份）、
 *      GET /models/orphans（只读预览）、POST /models/orphans/cleanup（先备份再删）。
 * 正被项目设置 / 画布 / 进行中任务用着的模型只提示、不删。
 * 后端还没重启到新版时：删渠道退回原来的确认文案，孤儿检查提示「重启后端」。
 * ================================================================ */


/** 设置 → 模型服务 底部：「清理孤儿模型」。先预览，确认后才删；被引用的只提示不删。管理员才渲染。 */
export function OrphanModelsCleanup({ onChanged }: { onChanged?: () => void | Promise<void> }) {
  const ask = useAsk()
  const toast = useToast()
  const [plan, setPlan] = useState<CleanupPlan | null>(null)
  const [loading, setLoading] = useState(false)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')

  async function check(quiet = false): Promise<CleanupPlan | null> {
    setLoading(true)
    setError('')
    try {
      const next = await get<CleanupPlan>('/models/orphans')
      const safe: CleanupPlan = { ...next, items: Array.isArray(next?.items) ? next.items : [], delete_ids: next?.delete_ids || [] }
      setPlan(safe)
      if (!quiet && safe.items.length === 0) toast.ok('没有孤儿模型：所有模型都挂在现有渠道上')
      return safe
    } catch (e) {
      setPlan(null)
      setError(
        isOldBackend(e)
          ? '后端还是旧版本，没有这个功能。重启后端（双击 _restart_backend.cmd）后再点一次。'
          : errText(e, '读取失败，请确认后端在运行后再试'),
      )
      return null
    } finally {
      setLoading(false)
    }
  }

  async function run() {
    if (!plan || plan.delete_count <= 0) return
    const yes = await ask.confirm({
      title: `删除 ${plan.delete_count} 个孤儿模型？`,
      body:
        '这些模型原来的渠道已经删掉了，模型选择器里早就看不到。删除前会先把它们导出成 JSON 备份（backend\\data\\backups）。' +
        (plan.keep_count ? `另有 ${plan.keep_count} 个正被项目或任务使用，这次不删。` : ''),
      okText: `删除 ${plan.delete_count} 个`,
      danger: true,
    })
    if (!yes) return
    setRunning(true)
    try {
      const out = await post<OrphanCleanupOut>('/models/orphans/cleanup', { ids: plan.delete_ids })
      const kept = out?.kept?.length || 0
      toast.ok(
        `已删除 ${out?.deleted ?? 0} 个孤儿模型` +
          (out?.backup_file ? `，备份在 ${shortBackupPath(out.backup_file)}` : '') +
          (kept ? `；${kept} 个先保留` : ''),
        { ms: 7000 },
      )
      await onChanged?.()
      await check(true)
    } catch (e) {
      toast.err(errText(e, '清理失败，没有删除任何模型，请稍后重试'))
    } finally {
      setRunning(false)
    }
  }

  const items = plan?.items || []
  return (
    <section className="sh-set-card sh-set-orphans" aria-label="孤儿模型">
      <div className="sh-set-card-head">
        <b>孤儿模型</b>
        <small title="原来的渠道已经删掉、但还留在库里的模型。它们不会出现在模型选择器里。">渠道已删除、还留在库里的模型</small>
        <span className="sh-grow" />
        <button type="button" className="sh-set-btn sm" disabled={loading || running} onClick={() => void check()}>
          {loading ? <LoaderCircle size={12} className="sh-set-spin" /> : <RefreshCw size={12} />}
          {plan ? '重新检查' : '清理孤儿模型…'}
        </button>
      </div>
      {error ? <div className="sh-set-note bad">{error}</div> : null}
      {plan && items.length === 0 ? <div className="sh-set-empty">没有孤儿模型。</div> : null}
      {plan && items.length > 0 ? (
        <>
          <div className="sh-set-note">
            共 {plan.total} 个（原渠道：{(plan.missing_providers || []).join('、') || '已删除'}），
            {plan.delete_count} 个可以删{plan.keep_count ? `，${plan.keep_count} 个先保留` : ''}。
            {plan.env_fallback ? '现在没有可用渠道、正靠 .env 的 Key 在跑，所以先都不删。' : ''}
          </div>
          <div className="sh-set-models-list">
            {items.map((i) => (
              <div className={`row${i.deletable ? '' : ' off'}`} key={i.id}>
                <span className="name" title={i.name}>{i.name}</span>
                <small>{i.scene_label}</small>
                <span className="sh-set-mono id" title={i.model_str}>{i.model_str}</span>
                <span className="sh-grow" />
                {i.deletable ? (
                  <span className="sh-set-badge">会删除</span>
                ) : (
                  <span className="sh-set-badge accent" title={i.used_by.length ? `用到它的地方：${i.used_by.join('、')}` : i.keep_reason}>
                    保留：{i.keep_reason}
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="sh-set-card-head">
            <span className="sh-grow" />
            <button type="button" className="sh-set-btn sm" disabled={running} onClick={() => setPlan(null)}>
              收起
            </button>
            <button
              type="button"
              className="sh-set-btn sm danger"
              disabled={running || plan.delete_count <= 0}
              title={plan.delete_count <= 0 ? '没有能删的：剩下的都正被使用' : '删除前会先备份成 JSON 文件'}
              onClick={() => void run()}
            >
              {running ? <LoaderCircle size={12} className="sh-set-spin" /> : <Trash2 size={12} />}
              {running ? '删除中…' : `删除 ${plan.delete_count} 个（先备份）`}
            </button>
          </div>
        </>
      ) : null}
    </section>
  )
}
