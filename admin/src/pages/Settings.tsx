import { useCallback, useEffect, useState } from 'react'
import { get, post } from '../lib/api'
import { useToast } from '../lib/store'
import type { RuntimeOut, SettingsOut } from '../lib/types'
import Page from '../components/Page'

type Draft = Record<string, string | number | boolean>

export default function Settings() {
  const toast = useToast()
  const [data, setData] = useState<SettingsOut | null>(null)
  const [runtime, setRuntime] = useState<RuntimeOut | null>(null)
  const [draft, setDraft] = useState<Draft>({})
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [s, rt] = await Promise.all([get<SettingsOut>('/admin/settings'), get<RuntimeOut>('/admin/runtime')])
      setData(s)
      setRuntime(rt)
      const d: Draft = {}
      for (const g of s.groups) {
        for (const it of g.items) d[it.key] = (it.value ?? '') as string | number | boolean
      }
      setDraft(d)
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [toast])

  useEffect(() => {
    void load()
  }, [load])

  function dirty(key: string): boolean {
    const item = data?.groups.flatMap((g) => g.items).find((i) => i.key === key)
    if (!item) return false
    const orig = (item.value ?? '') as string | number | boolean
    return String(draft[key]) !== String(orig)
  }

  const dirtyKeys = (data?.groups || []).flatMap((g) => g.items.map((i) => i.key)).filter(dirty)

  async function save() {
    if (dirtyKeys.length === 0) {
      toast.warn('没有改动')
      return
    }
    setSaving(true)
    try {
      const updates: Record<string, unknown> = {}
      for (const k of dirtyKeys) {
        const item = data?.groups.flatMap((g) => g.items).find((i) => i.key === k)
        const v = draft[k]
        if (item?.type === 'number') updates[k] = Number(v)
        else if (item?.type === 'boolean') updates[k] = Boolean(v)
        else updates[k] = v
      }
      await post('/admin/settings', { updates })
      toast.ok(`已保存 ${dirtyKeys.length} 项，马上生效，不用重启`)
      void load()
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setSaving(false)
    }
  }

  /** 撤销本地的未保存改动 */
  function revertDraft(key: string) {
    const item = data?.groups.flatMap((g) => g.items).find((i) => i.key === key)
    if (!item) return
    setDraft((prev) => ({ ...prev, [key]: (item.value ?? '') as string | number | boolean }))
  }

  /** 填回代码默认值 —— 保存后后端会删掉 overlay 行，等于清除覆盖 */
  function fillDefault(key: string) {
    const item = data?.groups.flatMap((g) => g.items).find((i) => i.key === key)
    if (!item) return
    setDraft((prev) => ({ ...prev, [key]: (item.default ?? '') as string | number | boolean }))
  }

  const cfg = (runtime?.config || {}) as Record<string, unknown>

  return (
    <Page
      title="站点设置"
      sub={data ? `改过 ${data.overlay_keys.length} 项（其余用默认值）` : undefined}
      actions={
        <>
          <button
            className="ad-btn sm"
            onClick={() => {
              /* 打磨17（q1126z）：有没保存的改动时，重新加载原来会悄悄丢掉 */
              if (dirtyKeys.length && !window.confirm(`有 ${dirtyKeys.length} 项改了还没保存，重新加载会丢掉这些改动。确定吗？`)) return
              void load()
            }}
          >
            重新加载
          </button>
          <button className="ad-btn primary sm" disabled={saving || dirtyKeys.length === 0} onClick={() => void save()}>
            {saving ? '保存中…' : dirtyKeys.length ? `保存 ${dirtyKeys.length} 项` : '保存'}
          </button>
        </>
      }
    >
      {loading ? (
        <div className="ad-empty">
          <span className="ad-spin" /> 加载中
        </div>
      ) : (
        <>
          <div className="ad-card ad-mb">
            <div className="ad-title">运行参数（只读，来自启动配置）</div>
            <div className="ad-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
              <KV k="后台执行任务" v={onOff(cfg.task_runtime_enabled)} />
              <KV k="进程名" v={String(cfg.task_runtime_name ?? '—')} />
              <KV k="并发上限" v={String(cfg.max_concurrency ?? '—')} />
              <KV k="轮询并发" v={String(cfg.poll_concurrency ?? '—')} />
              <KV k="租约（秒）" v={String(cfg.lease_sec ?? '—')} />
              <KV k="维护任务" v={onOff(cfg.maintenance_enabled)} />
            </div>
            <div className="ad-small ad-muted" style={{ marginTop: 8 }}>
              这几项来自启动配置，这里改不了：要改就改项目里的 <code>.env</code> 文件，再重启后端。
            </div>
          </div>

          {/* q1126u：读失败时原来只剩一块「运行参数」，下面什么都没有，看不出是没读到 */}
          {!data ? (
            <div className="ad-empty">站点设置没读出来，点右上角「重新加载」再试。</div>
          ) : data.groups.length === 0 ? (
            <div className="ad-empty">后端没有提供可以在这里修改的设置项。</div>
          ) : null}
          {(data?.groups || []).map((g) => (
            <div className="ad-card ad-mb" key={g.group}>
              <div className="ad-title">{g.group}</div>
              <table className="ad-table">
                <tbody>
                  {g.items.map((it) => {
                    const overridden = data?.overlay_keys.includes(it.key)
                    const changed = dirty(it.key)
                    return (
                      <tr key={it.key}>
                        <td style={{ width: 220 }}>
                          <div>{it.label}</div>
                          <div className="ad-small ad-muted ad-mono" style={{ overflowWrap: 'anywhere' }}>{it.key}</div>
                        </td>
                        <td>
                          {it.type === 'boolean' ? (
                            <label className="ad-check">
                              <input
                                type="checkbox"
                                checked={Boolean(draft[it.key])}
                                onChange={(e) => setDraft({ ...draft, [it.key]: e.target.checked })}
                              />
                              {Boolean(draft[it.key]) ? '开启' : '关闭'}
                            </label>
                          ) : (
                            <input
                              className="ad-input ad-mono"
                              style={{ maxWidth: 340 }}
                              type={it.type === 'number' ? 'number' : 'text'}
                              value={String(draft[it.key] ?? '')}
                              onChange={(e) => setDraft({ ...draft, [it.key]: e.target.value })}
                            />
                          )}
                        </td>
                        <td style={{ width: 150 }}>
                          {changed ? (
                            <span className="ad-tag warn">未保存</span>
                          ) : overridden ? (
                            <span className="ad-tag accent">已改过</span>
                          ) : (
                            <span className="ad-muted ad-small">默认</span>
                          )}
                        </td>
                        <td style={{ width: 150, textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {changed ? (
                            <button className="ad-btn ghost sm" onClick={() => revertDraft(it.key)}>
                              撤销
                            </button>
                          ) : (
                            overridden && (
                              <button
                                className="ad-btn ghost sm"
                                title={`填回默认值 ${String(it.default ?? '')}，点「保存」后生效`}
                                onClick={() => fillDefault(it.key)}
                              >
                                恢复默认
                              </button>
                            )
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ))}
        </>
      )}
    </Page>
  )
}

/** true / false 显示成「开 / 关」，没有这个字段（老后端）显示 — */
function onOff(v: unknown): string {
  if (v === true || v === 'true') return '开'
  if (v === false || v === 'false') return '关'
  return v === undefined || v === null || v === '' ? '—' : String(v)
}

function KV({ k, v }: { k: string; v: string }) {
  return (
    <div className="ad-row ad-between" style={{ padding: '4px 0' }}>
      <span className="ad-muted ad-small">{k}</span>
      <span className="ad-mono">{v}</span>
    </div>
  )
}
