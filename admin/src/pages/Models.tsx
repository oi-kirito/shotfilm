import { useCallback, useEffect, useState } from 'react'
import { del, get, patch, post } from '../lib/api'
import { useToast } from '../lib/store'
import type { ModelsOverview, ModelItem, ProviderRow } from '../lib/types'
import { SCENES } from '../lib/types'
import Page from '../components/Page'
import Modal from '../components/Modal'
import ChipSelect from '../components/ChipSelect'

type EntryForm = {
  scene: string
  display_name: string
  upstream_model: string
  provider_key: string
  is_default: boolean
  enabled: boolean
  sort_order: number
  price_multiplier: number
}

const EMPTY_PROVIDER: ProviderRow = {
  key: '',
  name: '',
  base_url: '',
  protocol: 'openai',
  enabled: true,
  has_key: false,
}

const PROTOCOLS = [
  { value: 'ark', label: 'ark（火山方舟）' },
  { value: 'openai', label: 'openai 兼容' },
]

const EMPTY: EntryForm = {
  scene: 'text_generation',
  display_name: '',
  upstream_model: '',
  provider_key: '',
  is_default: false,
  enabled: true,
  sort_order: 100,
  price_multiplier: 1,
}

export default function Models() {
  const toast = useToast()
  const [data, setData] = useState<ModelsOverview | null>(null)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState('text_generation')

  const [entryOpen, setEntryOpen] = useState(false)
  const [editing, setEditing] = useState<ModelItem | null>(null)
  const [form, setForm] = useState<EntryForm>(EMPTY)

  const [provOpen, setProvOpen] = useState(false)
  /** 正在编辑的已有渠道标识；空 = 新增渠道（标识可填） */
  const [provEditing, setProvEditing] = useState('')
  const [prov, setProv] = useState<ProviderRow>(EMPTY_PROVIDER)
  const [provKey, setProvKey] = useState('')
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    try {
      const out = await get<ModelsOverview>('/admin/models')
      setData(out)
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void load()
  }, [load])

  function openCreate() {
    setEditing(null)
    setForm({ ...EMPTY, scene: tab, provider_key: data?.providers[0]?.key || '' })
    setEntryOpen(true)
  }

  function openEdit(m: ModelItem) {
    setEditing(m)
    setForm({
      scene: m.scene || tab,
      display_name: m.name,
      upstream_model: m.upstream_model || m.model_name,
      provider_key: m.provider_key,
      is_default: m.is_default,
      enabled: m.enabled,
      sort_order: m.sort_order ?? 100,
      price_multiplier: m.price_multiplier,
    })
    setEntryOpen(true)
  }

  function openProvider(p: ProviderRow | null) {
    setProvEditing(p?.key || '')
    setProv(p ? { ...p } : EMPTY_PROVIDER)
    setProvKey('')
    setProvOpen(true)
  }

  async function saveEntry() {
    if (!form.display_name.trim() || !form.upstream_model.trim()) {
      toast.warn('显示名与上游模型 ID 必填')
      return
    }
    if (!editing && !form.provider_key.trim()) {
      toast.warn('先选一个渠道')
      return
    }
    if (saving) return
    setSaving(true)
    try {
      if (editing?.id) {
        await patch(`/admin/models/entries/${editing.id}`, {
          display_name: form.display_name,
          upstream_model: form.upstream_model,
          is_default: form.is_default,
          enabled: form.enabled,
          sort_order: form.sort_order,
          price_multiplier: form.price_multiplier,
        })
        toast.ok('模型已更新')
      } else {
        await post('/admin/models/entries', {
          scene: form.scene,
          display_name: form.display_name,
          upstream_model: form.upstream_model,
          provider_key: form.provider_key,
          is_default: form.is_default,
          enabled: form.enabled,
          sort_order: form.sort_order,
          price_multiplier: form.price_multiplier,
          capabilities: {},
          access: {},
          specs: {},
        })
        toast.ok('模型已新增')
      }
      setEntryOpen(false)
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  async function removeEntry(m: ModelItem) {
    if (!m.id || !window.confirm(`删除模型「${m.name}」？删除后用户端就选不到它了。`)) return
    try {
      await del(`/admin/models/entries/${m.id}`)
      toast.ok('已删除')
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    }
  }

  async function toggleEntry(m: ModelItem) {
    if (!m.id) return
    try {
      await patch(`/admin/models/entries/${m.id}`, { enabled: !m.enabled })
      toast.ok(m.enabled ? `已停用「${m.name}」` : `已启用「${m.name}」`)
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    }
  }

  async function saveProvider() {
    if (!prov.key.trim() || !prov.name.trim()) {
      toast.warn('渠道标识和名称必填')
      return
    }
    if (!provEditing && (data?.providers || []).some((p) => p.key === prov.key.trim())) {
      toast.warn(`已经有标识为「${prov.key.trim()}」的渠道了，去列表里点它的「编辑」`)
      return
    }
    if (saving) return
    setSaving(true)
    try {
      await post('/admin/models/providers', {
        key: prov.key,
        name: prov.name,
        base_url: prov.base_url,
        protocol: prov.protocol,
        enabled: prov.enabled,
        api_key: provKey || undefined,
      })
      toast.ok('渠道已保存，马上生效')
      setProvOpen(false)
      setProvKey('')
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  const protocolOptions = PROTOCOLS.some((p) => p.value === prov.protocol)
    ? PROTOCOLS
    : [...PROTOCOLS, { value: prov.protocol, label: prov.protocol }]

  const scene = data?.scenes.find((s) => s.key === tab)
  const models = scene?.models || []

  return (
    <Page
      title="模型路由"
      sub={`${data?.providers.length ?? 0} 个渠道`}
      actions={
        <>
          <button className="ad-btn sm" onClick={() => openProvider(null)}>
            新增渠道
          </button>
          <button className="ad-btn primary sm" onClick={openCreate}>
            新增模型
          </button>
        </>
      }
    >
      <div className="ad-card ad-mb">
        <div className="ad-title">上游渠道</div>
        <table className="ad-table">
          <thead>
            <tr>
              <th>标识</th>
              <th>名称</th>
              <th>协议</th>
              <th>基础地址</th>
              <th>密钥</th>
              <th>状态</th>
              <th style={{ textAlign: 'right' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {!loading && (data?.providers || []).length === 0 && (
              <tr>
                <td colSpan={7} className="ad-empty">
                  {data ? '还没有渠道，点右上角「新增渠道」填一个' : '渠道列表没读出来（原因见右下角提示），刷新页面再试'}
                </td>
              </tr>
            )}
            {(data?.providers || []).map((p) => (
              <tr key={p.key}>
                <td className="ad-mono">{p.key}</td>
                <td>{p.name}</td>
                <td className="ad-mono">{p.protocol}</td>
                <td className="ad-mono ad-truncate" style={{ maxWidth: 300 }} title={p.base_url}>
                  {p.base_url}
                </td>
                <td>
                  <span className={`ad-tag ${p.has_key ? 'ok' : 'warn'}`}>
                    {p.has_key ? '已配置' : '未配置'}
                  </span>
                </td>
                <td>
                  <span className={`ad-tag ${p.enabled ? 'ok' : ''}`}>{p.enabled ? '启用' : '停用'}</span>
                </td>
                <td style={{ textAlign: 'right' }}>
                  <button className="ad-btn ghost sm" onClick={() => openProvider(p)}>
                    编辑
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="ad-row ad-mb" style={{ gap: 6 }}>
        {SCENES.map((s) => (
          <button
            key={s.key}
            className={`ad-btn sm${tab === s.key ? ' primary' : ''}`}
            onClick={() => setTab(s.key)}
          >
            {s.label}
            <span className="ad-muted">
              {(data?.scenes.find((x) => x.key === s.key)?.models || []).length}
            </span>
          </button>
        ))}
      </div>

      <div className="ad-card pad0">
        <table className="ad-table">
          <thead>
            <tr>
              <th>显示名</th>
              <th>上游模型 ID</th>
              <th title="用户端 / 任务里引用这个模型用的标识（model_str）">调用标识</th>
              <th>排序</th>
              <th>倍率</th>
              <th>默认</th>
              <th>启用</th>
              <th style={{ textAlign: 'right' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={8} className="ad-empty">
                  <span className="ad-spin" /> 加载中
                </td>
              </tr>
            ) : models.length === 0 ? (
              <tr>
                <td colSpan={8} className="ad-empty">
                  {data ? '这个场景下还没有模型，点右上角「新增模型」' : '模型列表没读出来，刷新页面再试'}
                </td>
              </tr>
            ) : (
              models.map((m) => (
                <tr key={m.id || m.model_str}>
                  <td>{m.name}</td>
                  <td className="ad-mono">
                    <div className="ad-truncate" style={{ maxWidth: 240 }} title={m.upstream_model || m.model_name}>{m.upstream_model || m.model_name}</div>
                  </td>
                  <td className="ad-mono ad-small">
                    <div className="ad-truncate" style={{ maxWidth: 240 }} title={m.model_str}>{m.model_str}</div>
                  </td>
                  <td className="ad-mono">{m.sort_order ?? '—'}</td>
                  <td className="ad-mono">{m.price_multiplier}×</td>
                  <td>
                    {m.is_default ? <span className="ad-tag accent">默认</span> : <span className="ad-muted">—</span>}
                  </td>
                  <td>
                    <label className="ad-check">
                      <input type="checkbox" checked={m.enabled} aria-label={m.enabled ? `停用「${m.name}」` : `启用「${m.name}」`} onChange={() => void toggleEntry(m)} />
                    </label>
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button className="ad-btn ghost sm" onClick={() => openEdit(m)}>
                      编辑
                    </button>
                    <button className="ad-btn ghost sm" onClick={() => void removeEntry(m)}>
                      删除
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={entryOpen}
        title={editing ? '编辑模型' : '新增模型'}
        onClose={() => setEntryOpen(false)}
        footer={
          <>
            <button className="ad-btn" onClick={() => setEntryOpen(false)}>
              取消
            </button>
            <button className="ad-btn primary" onClick={() => void saveEntry()} disabled={saving}>
              {saving && <span className="ad-spin" />}
              保存
            </button>
          </>
        }
      >
        <div className="ad-field">
          <label className="ad-label">场景{editing ? '（已有模型不能换场景，要换就删掉重新加）' : ''}</label>
          <ChipSelect
            value={form.scene}
            onChange={(v) => setForm({ ...form, scene: v })}
            disabled={!!editing}
            options={SCENES.map((s) => ({ value: s.key, label: s.label }))}
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">显示名</label>
          <input
            className="ad-input"
            value={form.display_name}
            onChange={(e) => setForm({ ...form, display_name: e.target.value })}
            placeholder="例：Seedream 3.0"
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">上游模型 ID</label>
          <input
            className="ad-input ad-mono"
            value={form.upstream_model}
            onChange={(e) => setForm({ ...form, upstream_model: e.target.value })}
            placeholder="输入渠道侧模型 ID"
          />
        </div>
        {!editing && (
          <div className="ad-field">
            <label className="ad-label">渠道</label>
            {(data?.providers || []).length ? (
              <ChipSelect
                value={form.provider_key}
                onChange={(v) => setForm({ ...form, provider_key: v })}
                options={(data?.providers || []).map((p) => ({
                  value: p.key,
                  label: `${p.name || p.key}（${p.key}）${p.enabled ? '' : ' · 已停用'}`,
                }))}
              />
            ) : (
              <div className="ad-small ad-muted">还没有渠道，先关掉这个窗口点「新增渠道」。</div>
            )}
          </div>
        )}
        <div className="ad-row" style={{ gap: 14 }}>
          <div className="ad-field ad-grow">
            <label className="ad-label">排序</label>
            <input
              className="ad-input"
              type="number"
              value={form.sort_order}
              onChange={(e) => setForm({ ...form, sort_order: Number(e.target.value) || 0 })}
            />
          </div>
          <div className="ad-field ad-grow">
            <label className="ad-label">价格倍率</label>
            <input
              className="ad-input"
              type="number"
              step="0.1"
              value={form.price_multiplier}
              onChange={(e) => setForm({ ...form, price_multiplier: Number(e.target.value) || 1 })}
            />
          </div>
        </div>
        <div className="ad-row" style={{ gap: 18 }}>
          <label className="ad-check">
            <input
              type="checkbox"
              checked={form.is_default}
              onChange={(e) => setForm({ ...form, is_default: e.target.checked })}
            />
            设为该场景默认
          </label>
          <label className="ad-check">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            启用
          </label>
        </div>
      </Modal>

      <Modal
        open={provOpen}
        title={provEditing ? `编辑渠道 · ${prov.name || provEditing}` : '新增渠道'}
        onClose={() => setProvOpen(false)}
        footer={
          <>
            <button className="ad-btn" onClick={() => setProvOpen(false)}>
              取消
            </button>
            <button className="ad-btn primary" onClick={() => void saveProvider()} disabled={saving}>
              {saving && <span className="ad-spin" />}
              保存
            </button>
          </>
        }
      >
        <div className="ad-field">
          <label className="ad-label">渠道标识{provEditing ? '（已有渠道不能改标识）' : ''}</label>
          <input
            className="ad-input ad-mono"
            value={prov.key}
            readOnly={!!provEditing}
            placeholder="例：ark、openai_proxy（英文，保存后不能改）"
            onChange={(e) => setProv({ ...prov, key: e.target.value })}
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">名称</label>
          <input
            className="ad-input"
            value={prov.name}
            onChange={(e) => setProv({ ...prov, name: e.target.value })}
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">基础地址</label>
          <input
            className="ad-input ad-mono"
            value={prov.base_url}
            onChange={(e) => setProv({ ...prov, base_url: e.target.value })}
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">协议</label>
          <ChipSelect
            value={prov.protocol}
            onChange={(v) => setProv({ ...prov, protocol: v })}
            options={protocolOptions}
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">
            API Key{prov.has_key ? '（已配置，留空则不修改）' : ''}
          </label>
          <input
            className="ad-input ad-mono"
            type="password"
            value={provKey}
            onChange={(e) => setProvKey(e.target.value)}
            placeholder={prov.has_key ? '••••••••' : '粘贴 Key'}
            autoComplete="new-password"
          />
          <div className="ad-small ad-muted" style={{ marginTop: 4 }}>
            只存到后端，页面上不会再显示出来。
          </div>
        </div>
        <label className="ad-check">
          <input
            type="checkbox"
            checked={prov.enabled}
            onChange={(e) => setProv({ ...prov, enabled: e.target.checked })}
          />
          启用该渠道
        </label>
      </Modal>
    </Page>
  )
}
