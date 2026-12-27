import { useEffect, useMemo, useState } from 'react'
import Page from '../components/Page'
import { get, patch, post, put } from '../lib/api'

type Item = {
  id: string
  project_type: string
  project_type_label: string
  style: string
  style_label: string
  stage: string
  stage_label: string
  duration: number | null
  scope: string | null
  title: string
  body: string
  enabled: boolean
  note: string | null
  updated_at: string
}

type Meta = {
  project_types: {
    key: string
    label: string
    enabled?: boolean
    builtin?: boolean
  }[]
  styles: { key: string; label: string }[]
  stages: { key: string; label: string }[]
}

type Resp = { items: Item[] } & Meta

type Builtin = {
  project_type: string
  project_type_label: string
  stage: string
  stage_label: string
  body: string
  saved: boolean
  customized: boolean
  enabled: boolean
  updated_at: string | null
}

/** 采纳后写进对应题材和阶段的系统提示词。 */
type QaCandidate = {
  id: string
  project_type: string
  project_type_label: string
  stage: string
  /** issue = 质检打回的问题；good = 用户标记满意的有效做法 */
  kind: string
  rule_text: string
  hits: number
  projects: number
  status: string
  adopted_at: string | null
  updated_at: string | null
}

const QA_STATUS: Record<string, string> = {
  pending: '待处理',
  adopted: '已采纳',
  dismissed: '已丢弃',
}

export default function Prompts() {
  const [data, setData] = useState<Resp | null>(null)
  const [ptype, setPtype] = useState('')
  const [selId, setSelId] = useState('')
  const [bin, setBin] = useState<Builtin[]>([])
  const [bStage, setBStage] = useState('')
  const [bdraft, setBdraft] = useState('')
  const [draft, setDraft] = useState<{ title: string; body: string; enabled: boolean } | null>(null)
  const [saving, setSaving] = useState(false)
  const [ptOpen, setPtOpen] = useState(false)
  const [ptLabel, setPtLabel] = useState('')
  const [ptKey, setPtKey] = useState('')
  const [msg, setMsg] = useState('')
  const [err, setErr] = useState('')
  const [cands, setCands] = useState<QaCandidate[] | null>(null)
  const [cRefresh, setCRefresh] = useState(0)
  const [cError, setCError] = useState('')
  const [cCounts, setCCounts] = useState<Record<string, number>>({})
  const [cStatus, setCStatus] = useState('pending')

  async function load() {
    try {
      const [r, b] = await Promise.all([
        get<Resp>('/admin/prompt-templates'),
        get<{ items: Builtin[] }>('/admin/prompt-templates/builtin'),
      ])
      setData(r)
      setBin(b.items)
      setErr('')
      setPtype((p) => p || r.project_types[0]?.key || '')
    } catch (e) {
      setErr((e as Error).message || '加载失败')
    }
  }

  useEffect(() => {
    void load()
  }, [])

  useEffect(() => {
    if (!ptype) return
    let active = true
    setCands(null)
    setCError('')
    void get<{ items: QaCandidate[]; counts: Record<string, number> }>(
      '/admin/qa-candidates',
      { status: cStatus, project_type: ptype },
    ).then((r) => {
      if (!active) return
      setCands(r.items)
      setCCounts(r.counts || {})
    }).catch((e) => {
      if (active) setCError((e as Error).message || '候选规则加载失败')
    })
    return () => { active = false }
  }, [cStatus, ptype, cRefresh])

  async function act(c: QaCandidate, action: 'adopt' | 'dismiss' | 'undo') {
    if (action !== 'dismiss' && bsel?.stage === c.stage && bdraft !== bsel.body) {
      setErr(`请先保存「${bsel.stage_label}」的修改，再处理这条规则。`)
      return
    }
    setSaving(true)
    try {
      await post(`/admin/qa-candidates/${c.id}/${action}`)
      setMsg(
        action === 'adopt' ? '已采纳进提示词' : action === 'undo' ? '已撤销采纳' : '已丢弃',
      )
      setErr('')
      setCRefresh((n) => n + 1)
      if (action !== 'dismiss') await load()
    } catch (e) {
      setErr((e as Error).message || '操作失败')
    } finally {
      setSaving(false)
    }
  }

  const list = useMemo(
    () => (data?.items ?? []).filter((i) => i.project_type === ptype),
    [data, ptype],
  )

  // 按阶段分组，组内顺序沿用接口给的排序
  const groups = useMemo(() => {
    const g: { stage: string; label: string; items: Item[] }[] = []
    for (const it of list) {
      let g0 = g.find((x) => x.stage === it.stage)
      if (!g0) {
        g0 = { stage: it.stage, label: it.stage_label, items: [] }
        g.push(g0)
      }
      g0.items.push(it)
    }
    return g
  }, [list])

  const sel = list.find((i) => i.id === selId) ?? null

  const blist = useMemo(
    () => bin.filter((i) => i.project_type === ptype),
    [bin, ptype],
  )
  const bsel = blist.find((i) => i.stage === bStage) ?? null
  const curType = (data?.project_types ?? []).find((p) => p.key === ptype) ?? null

  // 库里的正文一变（首次加载 / 保存后刷新）就回填到编辑框
  useEffect(() => {
    setBdraft(bsel?.body ?? '')
  }, [bsel?.project_type, bsel?.stage, bsel?.body])

  useEffect(() => {
    setSelId('')
    setDraft(null)
    setMsg('')
  }, [ptype])

  /* 打磨17（q1126z）：右边改了还没保存时换模板 / 换题材，原来改动直接丢掉、一句提示都没有 */
  function confirmLeave(): boolean {
    const editingDirty =
      (!!sel && !!draft && (draft.title !== sel.title || draft.body !== sel.body || draft.enabled !== sel.enabled)) ||
      (!!bStage && !!bsel && bdraft !== bsel.body)
    return !editingDirty || window.confirm('右边的模板改了还没保存，换过去改动就没了。确定要换吗？')
  }

  function openBuiltin(stage: string) {
    if (stage !== bStage && !confirmLeave()) return
    setBStage(stage)
    setSelId('')
    setDraft(null)
    setMsg('')
    setErr('')
  }

  function open(it: Item) {
    if (it.id !== selId && !confirmLeave()) return
    setBStage('')
    setSelId(it.id)
    setDraft({ title: it.title, body: it.body, enabled: it.enabled })
    setMsg('')
    setErr('')
  }

  async function save() {
    if (!sel || !draft) return
    setSaving(true)
    try {
      await patch(`/admin/prompt-templates/${sel.id}`, {
        title: draft.title,
        body: draft.body,
        enabled: draft.enabled,
      })
      setMsg('已保存')
      await load()
    } catch (e) {
      setErr((e as Error).message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function saveBuiltin() {
    if (!bsel || !bdraft.trim()) return
    setSaving(true)
    try {
      await put(
        `/admin/prompt-templates/builtin/${bsel.project_type}/${bsel.stage}`,
        { body: bdraft },
      )
      setMsg('已保存')
      setErr('')
      await load()
    } catch (e) {
      setErr((e as Error).message || '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function resetBuiltin() {
    if (!bsel) return
    setSaving(true)
    try {
      await post(
        `/admin/prompt-templates/builtin/${bsel.project_type}/${bsel.stage}/reset`,
      )
      setMsg('已恢复默认')
      setErr('')
      await load()
    } catch (e) {
      setErr((e as Error).message || '恢复失败')
    } finally {
      setSaving(false)
    }
  }

  async function addType() {
    if (!ptLabel.trim()) return
    setSaving(true)
    try {
      const out = await post<{ item: { key: string } }>('/admin/project-types', {
        key: ptKey.trim(),
        label: ptLabel.trim(),
      })
      setPtOpen(false)
      setPtLabel('')
      setPtKey('')
      await load()
      setPtype(out.item.key)
      setBStage('script')
      setSelId('')
      setDraft(null)
      setMsg('已新增题材')
      setErr('')
    } catch (e) {
      setErr((e as Error).message || '新增题材失败')
    } finally {
      setSaving(false)
    }
  }

  function typeCount(key: string) {
    return (
      bin.filter((i) => i.project_type === key).length +
      (data?.items ?? []).filter((i) => i.project_type === key).length
    )
  }

  function selectType(key: string) {
    if (key === ptype || !confirmLeave()) return
    setPtype(key)
    setSelId('')
    setDraft(null)
    setErr('')
    // 没选具体条目时，切题材就自动落到「剧本分析」，右侧立刻换成该题材内容
    if (!bStage) setBStage('script')
  }

  async function toggleType(p: Meta['project_types'][number]) {
    setSaving(true)
    try {
      await patch(`/admin/project-types/${p.key}`, { enabled: !p.enabled })
      await load()
      setMsg(p.enabled ? '已停用题材' : '已启用题材')
      setErr('')
    } catch (e) {
      setErr((e as Error).message || '操作失败')
    } finally {
      setSaving(false)
    }
  }

  const dirty =
    !!sel &&
    !!draft &&
    (draft.title !== sel.title || draft.body !== sel.body || draft.enabled !== sel.enabled)

  return (
    <Page
      title="提示词模板"
      sub={
        data
          ? `按题材（${data.project_types.length} 个）× 风格 × 阶段组织；正文即生成时送模型的模板`
          : '加载中…'
      }
      actions={
        <button className="ad-btn" onClick={() => { void load(); setCRefresh((n) => n + 1) }} disabled={saving}>
          刷新
        </button>
      }
    >
      {err && (
        <div className="ad-card" style={{ color: 'var(--err)', marginBottom: 12 }}>
          {err}
        </div>
      )}

      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 12 }}>
        {(data?.project_types ?? []).map((p) => (
          <button
            key={p.key}
            className={`ad-btn sm${ptype === p.key ? ' primary' : ''}`}
            disabled={saving}
            onClick={() => selectType(p.key)}
          >
            {p.label}
            {p.enabled === false ? '（停用）' : ''}
            <span className="ad-muted" style={{ marginLeft: 6 }}>
              {typeCount(p.key)}
            </span>
          </button>
        ))}
        <button className="ad-btn sm" onClick={() => setPtOpen((v) => !v)} disabled={saving}>
          + 新增题材
        </button>
        {curType && !curType.builtin && (
          <button
            className="ad-btn sm"
            onClick={() => void toggleType(curType)}
            disabled={saving}
          >
            {curType.enabled === false ? '启用该题材' : '停用该题材'}
          </button>
        )}
      </div>

      {ptOpen && (
        <div className="ad-card" style={{ marginBottom: 12 }}>
          <div className="ad-row" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div className="ad-field" style={{ margin: 0, minWidth: 200, flex: 1 }}>
              <label>题材名称</label>
              <input
                className="ad-input"
                value={ptLabel}
                onChange={(e) => setPtLabel(e.target.value)}
                placeholder="例：科幻悬疑剧"
              />
            </div>
            <div className="ad-field" style={{ margin: 0, minWidth: 200, flex: 1 }}>
              <label>标识（可空）</label>
              <input
                className="ad-input"
                value={ptKey}
                onChange={(e) => setPtKey(e.target.value)}
                placeholder="例：kehuan_xuanyi"
              />
            </div>
            <button
              className="ad-btn primary"
              onClick={() => void addType()}
              disabled={saving || !ptLabel.trim()}
            >
              {saving ? '新增中…' : '新增'}
            </button>
            <button className="ad-btn" onClick={() => setPtOpen(false)} disabled={saving}>
              取消
            </button>
          </div>
          <div className="ad-small ad-muted" style={{ marginTop: 6 }}>
            标识留空会自动生成；新增后会自动带上三套默认提示词，可直接在左侧修改。
          </div>
        </div>
      )}

      {/* 出片质检候选规则：反复命中的问题，人工采纳后才进系统提示词 */}
      <div className="ad-card" style={{ marginBottom: 12 }}>
        <div className="ad-row wrap" style={{ gap: 8, alignItems: 'center' }}>
          <span style={{ fontWeight: 600 }}>质检候选规则</span>
          <span className="ad-small ad-muted">
            采纳后，规则会写入卡片所示题材和阶段的系统提示词。
          </span>
          <div className="ad-grow" />
          {(['pending', 'adopted', 'dismissed'] as const).map((s) => (
            <button
              key={s}
              className={`ad-btn sm${cStatus === s ? ' primary' : ''}`}
              onClick={() => setCStatus(s)}
              disabled={saving}
            >
              {QA_STATUS[s]} {cands ? cCounts[s] ?? 0 : '…'}
            </button>
          ))}
        </div>
        {cError ? (
          <div role="alert" className="ad-row" style={{ marginTop: 10, color: 'var(--err)' }}>
            {cError}
            <button className="ad-btn sm" onClick={() => setCRefresh((n) => n + 1)}>重试</button>
          </div>
        ) : !cands ? (
          <div role="status" className="ad-small ad-muted" style={{ marginTop: 10 }}>正在加载候选规则…</div>
        ) : cands.length === 0 ? (
          <div className="ad-small ad-muted" style={{ marginTop: 10 }}>
            {cStatus === 'pending'
              ? '当前题材暂无待处理的质检问题或用户反馈'
              : '这个状态下还没有记录'}
          </div>
        ) : (
          cands.map((c) => (
            <div
              key={c.id}
              style={{
                marginTop: 10,
                paddingTop: 10,
                borderTop: '1px solid rgba(255,255,255,0.08)',
              }}
            >
              <div className="ad-row wrap" style={{ gap: 6, alignItems: 'center' }}>
                <span className="ad-tag">{c.project_type_label}</span>
                <span className="ad-tag">{blist.find((b) => b.stage === c.stage)?.stage_label || c.stage}</span>
                {c.kind === 'good' ? (
                  <span className="ad-tag accent">正例 · 要沿用</span>
                ) : (
                  <span className="ad-tag">问题 · 要规避</span>
                )}
                <span className="ad-tag accent">命中 {c.hits} 次</span>
                <span className="ad-tag">{c.projects} 个项目</span>
                {c.status === 'adopted' && <span className="ad-tag ok">已进提示词</span>}
                {c.status === 'dismissed' && <span className="ad-tag">已丢弃</span>}
              </div>
              <div style={{ marginTop: 6, fontSize: 13, lineHeight: 1.6 }}>{c.rule_text}</div>
              <div className="ad-row" style={{ gap: 8, marginTop: 8 }}>
                <div className="ad-grow" />
                {c.status === 'pending' && (
                  <>
                    <button
                      className="ad-btn sm"
                      disabled={saving}
                      onClick={() => void act(c, 'dismiss')}
                    >
                      丢弃
                    </button>
                    <button
                      className="ad-btn sm primary"
                      disabled={saving}
                      onClick={() => void act(c, 'adopt')}
                    >
                      采纳进提示词
                    </button>
                  </>
                )}
                {(c.status === 'adopted' || c.status === 'dismissed') && (
                  <button
                    className="ad-btn sm"
                    disabled={saving}
                    onClick={() => void act(c, c.status === 'adopted' ? 'undo' : 'adopt')}
                  >
                    {c.status === 'adopted' ? '撤销采纳' : '采纳进提示词'}
                  </button>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(280px, 360px) 1fr', gap: 16 }}>
        {/* 左：模板清单 */}
        <div>
          <div style={{ marginBottom: 14 }}>
            <div className="ad-small ad-muted" style={{ margin: '0 0 6px 2px' }}>
              内置（存库，可改） · {blist.length}
            </div>
            {blist.map((b) => {
              const on = !selId && b.stage === bStage
              return (
                <button
                  key={b.stage}
                  onClick={() => openBuiltin(b.stage)}
                  className="ad-card"
                  style={{
                    display: 'block',
                    width: '100%',
                    textAlign: 'left',
                    cursor: 'pointer',
                    marginBottom: 8,
                    borderColor: on ? 'var(--accent)' : undefined,
                  }}
                >
                  <div className="ad-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                    <span className="ad-tag">内置</span>
                  </div>
                  <div style={{ fontWeight: 600, marginTop: 6 }}>{b.stage_label}</div>
                  <div className="ad-small ad-muted" style={{ marginTop: 2 }}>
                    {b.body.length.toLocaleString()} 字
                  </div>
                </button>
              )
            })}
          </div>
          <div className="ad-small ad-muted" style={{ margin: '0 0 6px 2px' }}>
            覆盖模板（可编辑） · {list.length}
          </div>
          {groups.length === 0 && (
            <div className="ad-card ad-muted">
              {data ? '这个题材还没有覆盖模板' : err ? '模板没读出来（原因见上方红字），点右上角「刷新」再试' : '正在读取…'}
            </div>
          )}
          {groups.map((g) => (
            <div key={g.stage} style={{ marginBottom: 14 }}>
              <div className="ad-small ad-muted" style={{ margin: '0 0 6px 2px' }}>
                {g.label} · {g.items.length}
              </div>
              {g.items.map((it) => {
                const on = it.id === selId
                return (
                  <button
                    key={it.id}
                    onClick={() => open(it)}
                    className="ad-card"
                    style={{
                      display: 'block',
                      width: '100%',
                      textAlign: 'left',
                      cursor: 'pointer',
                      marginBottom: 8,
                      borderColor: on ? 'var(--accent)' : undefined,
                    }}
                  >
                    <div className="ad-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      {it.style !== '*' && <span className="ad-tag">{it.style_label}</span>}
                      {it.duration ? <span className="ad-tag">{it.duration}秒</span> : null}
                      {!it.enabled && <span className="ad-tag">已停用</span>}
                    </div>
                    <div style={{ fontWeight: 600, marginTop: 6 }}>{it.title}</div>
                    <div className="ad-small ad-muted" style={{ marginTop: 2 }}>
                      {it.body.length.toLocaleString()} 字
                    </div>
                  </button>
                )
              })}
            </div>
          ))}
        </div>

        {/* 右：编辑器 */}
        <div>
          {bStage && bsel ? (
            <div className="ad-card">
              <div className="ad-row" style={{ gap: 8, alignItems: 'center', marginBottom: 10 }}>
                <span className="ad-tag">内置</span>
                <span style={{ fontWeight: 600 }}>{bsel.stage_label}</span>
                <span className="ad-small ad-muted">
                  {bsel.customized ? '已改过' : '未改过'}
                </span>
                <div className="ad-grow" />
                <span className="ad-small ad-muted">{bdraft.length.toLocaleString()} 字</span>
              </div>
              <textarea
                className="ad-textarea"
                style={{ minHeight: 420, fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
                value={bdraft}
                readOnly={saving}
                onChange={(e) => setBdraft(e.target.value)}
              />
              <div className="ad-row" style={{ gap: 12, alignItems: 'center', marginTop: 10 }}>
                <span className="ad-small ad-muted">
                  {bsel.customized ? '已改过，生成时用这一份' : '代码默认，保存后生成时用这一份'}
                </span>
                <div className="ad-grow" />
                {msg && <span className="ad-small ad-muted">{msg}</span>}
                <button
                  className="ad-btn"
                  onClick={() => void resetBuiltin()}
                  disabled={saving || !bsel.saved}
                >
                  恢复默认
                </button>
                <button
                  className="ad-btn primary"
                  onClick={() => void saveBuiltin()}
                  disabled={saving || !bdraft.trim() || bdraft === bsel.body}
                >
                  {saving ? '保存中…' : '保存'}
                </button>
              </div>
            </div>
          ) : !sel || !draft ? (
            <div className="ad-card ad-muted">从左边选一条模板开始编辑</div>
          ) : (
            <div className="ad-card">
              <div className="ad-field">
                <label>标题</label>
                <input
                  className="ad-input"
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
              </div>

              <div className="ad-field">
                <label>
                  正文
                  <span className="ad-muted" style={{ marginLeft: 8, fontWeight: 400 }}>
                    {draft.body.length.toLocaleString()} 字
                  </span>
                </label>
                <textarea
                  className="ad-textarea"
                  style={{ minHeight: 420, fontFamily: 'ui-monospace, monospace', fontSize: 12 }}
                  value={draft.body}
                  onChange={(e) => setDraft({ ...draft, body: e.target.value })}
                />
              </div>

              <div className="ad-row" style={{ gap: 12, alignItems: 'center' }}>
                <label className="ad-row" style={{ gap: 6, alignItems: 'center' }}>
                  <input
                    type="checkbox"
                    checked={draft.enabled}
                    onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                  />
                  <span>启用</span>
                </label>
                <div className="ad-grow" />
                {msg && <span className="ad-small ad-muted">{msg}</span>}
                <button className="ad-btn" onClick={() => open(sel)} disabled={!dirty || saving}>
                  还原
                </button>
                <button className="ad-btn primary" onClick={() => void save()} disabled={!dirty || saving}>
                  {saving ? '保存中…' : '保存'}
                </button>
              </div>

              {sel.note && (
                <div className="ad-small ad-muted" style={{ marginTop: 10 }}>
                  {sel.note}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </Page>
  )
}
