import { useCallback, useEffect, useState } from 'react'
import { del, get, mediaUrl, patch, post } from '../lib/api'
import { useToast } from '../lib/store'
import type { CmsListOut, CmsRow } from '../lib/types'
import Page from '../components/Page'
import Modal from '../components/Modal'
import ChipSelect from '../components/ChipSelect'

type Form = {
  outlet_key: string
  title: string
  subtitle: string
  image_url: string
  prompt: string
  style_key: string
  icon: string
  tags: string
  payload: string
  sort_order: number
  enabled: boolean
  is_recommended: boolean
}

const EMPTY: Form = {
  outlet_key: 'recommend_prompts',
  title: '',
  subtitle: '',
  image_url: '',
  prompt: '',
  style_key: '',
  icon: '',
  tags: '',
  payload: '{}',
  sort_order: 100,
  enabled: true,
  is_recommended: true,
}

export default function Cms() {
  const toast = useToast()
  const [outlet, setOutlet] = useState('')
  const [items, setItems] = useState<CmsRow[]>([])
  const [outlets, setOutlets] = useState<Array<{ key: string; label: string }>>([])
  const [total, setTotal] = useState(0)
  const [loading, setLoading] = useState(true)

  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState<CmsRow | null>(null)
  const [form, setForm] = useState<Form>(EMPTY)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const out = await get<CmsListOut>('/admin/cms/contents', {
        outlet_key: outlet || undefined,
        limit: 200,
      })
      setItems(out.items || [])
      setOutlets(out.known_outlets || [])
      setTotal(out.total ?? (out.items || []).length)
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [outlet, toast])

  useEffect(() => {
    void load()
  }, [load])

  function openCreate() {
    setEditing(null)
    setForm({ ...EMPTY, outlet_key: outlet || 'recommend_prompts' })
    setOpen(true)
  }

  function openEdit(c: CmsRow) {
    setEditing(c)
    setForm({
      outlet_key: c.outlet_key,
      title: c.title,
      subtitle: c.subtitle || '',
      image_url: c.image_url || '',
      prompt: c.prompt || '',
      style_key: c.style_key || '',
      icon: c.icon || '',
      tags: (c.tags || []).join(', '),
      payload: JSON.stringify(c.payload || {}, null, 2),
      sort_order: c.sort_order,
      enabled: c.enabled,
      is_recommended: c.is_recommended,
    })
    setOpen(true)
  }

  async function save() {
    if (!form.title.trim()) {
      toast.warn('先填标题')
      return
    }
    let payload: Record<string, unknown> = {}
    try {
      payload = form.payload.trim() ? JSON.parse(form.payload) : {}
    } catch {
      toast.warn('「payload」那一栏不是合法的 JSON：检查括号、逗号和英文双引号')
      return
    }
    const body: Record<string, unknown> = {
      title: form.title,
      subtitle: form.subtitle || null,
      image_url: form.image_url || null,
      prompt: form.prompt || null,
      style_key: form.style_key || null,
      icon: form.icon || null,
      tags: form.tags
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      payload,
      sort_order: form.sort_order,
      enabled: form.enabled,
      is_recommended: form.is_recommended,
    }
    try {
      if (editing) {
        await patch(`/admin/cms/contents/${editing.id}`, body)
        toast.ok('内容已更新')
      } else {
        await post('/admin/cms/contents', { ...body, outlet_key: form.outlet_key })
        toast.ok('内容已新增')
      }
      setOpen(false)
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    }
  }

  async function remove(c: CmsRow) {
    if (!window.confirm(`删除「${c.title}」？删除后用户端马上看不到，也不能恢复；只想暂时隐藏的话，取消勾选「上架」就行。`)) return
    try {
      await del(`/admin/cms/contents/${c.id}`)
      toast.ok('已删除')
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    }
  }

  async function toggle(c: CmsRow, key: 'enabled' | 'is_recommended') {
    try {
      await patch(`/admin/cms/contents/${c.id}`, { [key]: !c[key] })
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    }
  }

  return (
    <Page
      title="内容位"
      sub={`共 ${total} 条`}
      actions={
        <>
          <ChipSelect
            value={outlet}
            onChange={setOutlet}
            align="right"
            style={{ width: 160 }}
            options={[
              { value: '', label: '全部内容位' },
              ...outlets.map((o) => ({ value: o.key, label: o.label })),
            ]}
          />
          <button className="ad-btn primary sm" onClick={openCreate}>
            新增内容
          </button>
        </>
      }
    >
      <div className="ad-card pad0">
        <table className="ad-table">
          <thead>
            <tr>
              <th style={{ width: 56 }}>图</th>
              <th>标题</th>
              <th>内容位</th>
              <th>提示词 / 风格</th>
              <th>排序</th>
              <th>上架</th>
              <th>推荐</th>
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
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={8} className="ad-empty">
                  {outlet ? '这个内容位下还没有内容，点右上角「新增内容」' : '还没有内容，点右上角「新增内容」'}
                </td>
              </tr>
            ) : (
              items.map((c) => (
                <tr key={c.id}>
                  <td>
                    {c.image_url ? (
                      <img
                        src={mediaUrl(c.image_url)}
                        alt=""
                        loading="lazy"
                        style={{ width: 40, height: 40, objectFit: 'cover', borderRadius: 6, background: 'var(--panel-3)' }}
                        // 图挂了（地址失效 / 相对路径）就别显示裂图
                        onError={(e) => {
                          e.currentTarget.style.visibility = 'hidden'
                        }}
                      />
                    ) : c.icon ? (
                      <span style={{ fontSize: 20 }}>{c.icon}</span>
                    ) : (
                      <span className="ad-muted">—</span>
                    )}
                  </td>
                  <td>
                    <div className="ad-truncate" style={{ maxWidth: 220 }} title={c.title}>
                      {c.title}
                    </div>
                    {c.subtitle && (
                      <div className="ad-small ad-muted ad-truncate" style={{ maxWidth: 220 }} title={c.subtitle}>
                        {c.subtitle}
                      </div>
                    )}
                  </td>
                  <td>
                    <span className="ad-tag accent">
                      {outlets.find((o) => o.key === c.outlet_key)?.label || c.outlet_key}
                    </span>
                  </td>
                  <td className="ad-small ad-muted">
                    <div className="ad-truncate" style={{ maxWidth: 240 }} title={c.prompt || ''}>
                      {c.prompt || '—'}
                    </div>
                    {c.style_key && <div className="ad-mono">{c.style_key}</div>}
                  </td>
                  <td className="ad-mono">{c.sort_order}</td>
                  <td>
                    <label className="ad-check">
                      <input type="checkbox" checked={c.enabled} aria-label="上架" onChange={() => void toggle(c, 'enabled')} />
                    </label>
                  </td>
                  <td>
                    <label className="ad-check">
                      <input
                        type="checkbox"
                        checked={c.is_recommended}
                        aria-label="平台推荐"
                        onChange={() => void toggle(c, 'is_recommended')}
                      />
                    </label>
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button className="ad-btn ghost sm" onClick={() => openEdit(c)}>
                      编辑
                    </button>
                    <button className="ad-btn ghost sm" onClick={() => void remove(c)}>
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
        open={open}
        title={editing ? '编辑内容' : '新增内容'}
        onClose={() => setOpen(false)}
        width={620}
        footer={
          <>
            <button className="ad-btn" onClick={() => setOpen(false)}>
              取消
            </button>
            <button className="ad-btn primary" onClick={() => void save()}>
              保存
            </button>
          </>
        }
      >
        <div className="ad-row" style={{ gap: 14 }}>
          <div className="ad-field ad-grow">
            <label className="ad-label">内容位{editing ? '（已有内容不能换位置）' : ''}</label>
            <ChipSelect
              value={form.outlet_key}
              onChange={(v) => setForm({ ...form, outlet_key: v })}
              disabled={!!editing}
              options={outlets.map((o) => ({ value: o.key, label: o.label }))}
            />
          </div>
          <div className="ad-field" style={{ width: 110 }}>
            <label className="ad-label">排序</label>
            <input
              className="ad-input"
              type="number"
              value={form.sort_order}
              onChange={(e) => setForm({ ...form, sort_order: Number(e.target.value) || 0 })}
            />
          </div>
        </div>
        <div className="ad-field">
          <label className="ad-label">标题</label>
          <input
            className="ad-input"
            value={form.title}
            placeholder="例：电影感冷调人像"
            onChange={(e) => setForm({ ...form, title: e.target.value })}
          />
        </div>
        <div className="ad-row" style={{ gap: 14 }}>
          <div className="ad-field ad-grow">
            <label className="ad-label">副标题</label>
            <input
              className="ad-input"
              value={form.subtitle}
              placeholder="卡片第二行小字（可空）"
              onChange={(e) => setForm({ ...form, subtitle: e.target.value })}
            />
          </div>
          <div className="ad-field" style={{ width: 90 }}>
            <label className="ad-label">图标</label>
            <input
              className="ad-input"
              value={form.icon}
              placeholder="✨"
              onChange={(e) => setForm({ ...form, icon: e.target.value })}
            />
          </div>
        </div>
        <div className="ad-field">
          <label className="ad-label">封面图 URL</label>
          <input
            className="ad-input ad-mono"
            value={form.image_url}
            onChange={(e) => setForm({ ...form, image_url: e.target.value })}
          />
        </div>
        <div className="ad-field">
          <label className="ad-label">提示词正文（点击后填入输入框）</label>
          <textarea
            className="ad-textarea"
            rows={3}
            value={form.prompt}
            onChange={(e) => setForm({ ...form, prompt: e.target.value })}
          />
        </div>
        <div className="ad-row" style={{ gap: 14 }}>
          <div className="ad-field ad-grow">
            <label className="ad-label">风格标识 style_key</label>
            <input
              className="ad-input ad-mono"
              value={form.style_key}
              onChange={(e) => setForm({ ...form, style_key: e.target.value })}
            />
          </div>
          <div className="ad-field ad-grow">
            <label className="ad-label">标签（逗号分隔）</label>
            <input className="ad-input" value={form.tags} onChange={(e) => setForm({ ...form, tags: e.target.value })} />
          </div>
        </div>
        <div className="ad-field">
          <label className="ad-label">payload（JSON，可带 model_str / 后缀提示词）</label>
          <textarea
            className="ad-textarea ad-mono"
            rows={4}
            value={form.payload}
            onChange={(e) => setForm({ ...form, payload: e.target.value })}
          />
        </div>
        <div className="ad-row" style={{ gap: 18 }}>
          <label className="ad-check">
            <input
              type="checkbox"
              checked={form.enabled}
              onChange={(e) => setForm({ ...form, enabled: e.target.checked })}
            />
            上架
          </label>
          <label className="ad-check">
            <input
              type="checkbox"
              checked={form.is_recommended}
              onChange={(e) => setForm({ ...form, is_recommended: e.target.checked })}
            />
            平台推荐
          </label>
        </div>
      </Modal>
    </Page>
  )
}
