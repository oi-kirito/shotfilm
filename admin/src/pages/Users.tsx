import { useCallback, useEffect, useState } from 'react'
import { get, patch } from '../lib/api'
import { useAuth, useToast } from '../lib/store'
import type { AdminUser, ListOut, UserOverview } from '../lib/types'
import { DOMAIN_LABEL, PLANS, TASK_STATUS, statusTone, taskTypeLabel } from '../lib/types'
import Page from '../components/Page'
import Modal from '../components/Modal'
import ChipSelect from '../components/ChipSelect'
import { formatTime, initials, shortId } from '../lib/format'

export default function Users() {
  const toast = useToast()
  const { user: me } = useAuth()
  const [items, setItems] = useState<AdminUser[]>([])
  const [total, setTotal] = useState(0)
  const [q, setQ] = useState('')
  const [plan, setPlan] = useState('')
  const [loading, setLoading] = useState(true)
  const [detail, setDetail] = useState<UserOverview | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const out = await get<ListOut<AdminUser>>('/admin/users', {
        q: q || undefined,
        plan: plan || undefined,
        limit: 50,
      })
      setItems(out.items || [])
      setTotal(out.total ?? (out.items || []).length)
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setLoading(false)
    }
  }, [q, plan, toast])

  useEffect(() => {
    const t = window.setTimeout(() => void load(), q ? 300 : 0)
    return () => window.clearTimeout(t)
  }, [load, q])

  async function update(u: AdminUser, body: Record<string, unknown>, label: string) {
    const name = u.nickname || u.email
    // 停用 / 撤掉管理员会直接影响对方能不能登录、能不能进后台，先确认；对自己做等于把自己锁在门外，直接拦下
    if (body.is_active === false || body.is_admin === false) {
      if (me && u.id === me.id) {
        toast.warn(body.is_active === false ? '不能停用自己当前登录的账号' : '不能取消自己的管理员（会被踢出后台）')
        return
      }
      const what = body.is_active === false ? `停用「${name}」？停用后对方无法登录。` : `取消「${name}」的管理员？对方将进不了后台。`
      if (!window.confirm(what)) return
    }
    try {
      const out = await patch<{ user: AdminUser }>(`/admin/users/${u.id}`, body)
      setItems((prev) => prev.map((x) => (x.id === u.id ? out.user : x)))
      toast.ok(label)
    } catch (e) {
      toast.err((e as Error).message)
    }
  }

  async function openDetail(u: AdminUser) {
    setDetailLoading(true)
    setDetail({ user: u, assets: [], tasks: [], projects: [] })
    try {
      const out = await get<UserOverview>(`/admin/users/${u.id}/overview`)
      setDetail(out)
    } catch (e) {
      toast.err((e as Error).message)
      setDetail(null)
    } finally {
      setDetailLoading(false)
    }
  }

  return (
    <Page
      title="用户管理"
      sub={items.length < total ? `共 ${total} 人 · 显示前 ${items.length} 个，可搜索缩小范围` : `共 ${total} 人`}
      actions={
        <>
          <ChipSelect
            value={plan}
            onChange={setPlan}
            align="right"
            style={{ width: 110 }}
            options={[
              { value: '', label: '全部等级' },
              ...PLANS.map((p) => ({ value: p.key, label: p.label })),
            ]}
          />
          <input
            className="ad-input"
            style={{ width: 200 }}
            placeholder="搜索邮箱 / 昵称"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </>
      }
    >
      <div className="ad-card pad0">
        <table className="ad-table">
          <thead>
            <tr>
              <th>用户</th>
              <th>等级</th>
              <th>来源</th>
              <th>注册时间</th>
              <th>状态</th>
              <th style={{ textAlign: 'right' }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={6} className="ad-empty">
                  <span className="ad-spin" /> 加载中
                </td>
              </tr>
            ) : items.length === 0 ? (
              <tr>
                <td colSpan={6} className="ad-empty">
                  {q || plan ? '没有符合条件的用户，换个关键词或等级看看' : '还没有用户'}
                </td>
              </tr>
            ) : (
              items.map((u) => (
                <tr key={u.id}>
                  <td>
                    <div className="ad-row" style={{ gap: 8 }}>
                      <div
                        style={{
                          width: 26,
                          height: 26,
                          borderRadius: '50%',
                          background: 'var(--panel-3)',
                          display: 'grid',
                          placeItems: 'center',
                          fontSize: 11.5,
                          flex: '0 0 auto',
                        }}
                      >
                        {initials(u.nickname, u.email)}
                      </div>
                      <div style={{ minWidth: 0 }}>
                        <div className="ad-truncate" style={{ maxWidth: 260 }} title={u.nickname || undefined}>{u.nickname || '未命名'}</div>
                        <div className="ad-small ad-muted ad-truncate" style={{ maxWidth: 260 }} title={u.email}>{u.email}</div>
                      </div>
                    </div>
                  </td>
                  <td>
                    <ChipSelect
                      value={u.plan}
                      onChange={(v) => void update(u, { plan: v }, '等级已更新')}
                      style={{ width: 92 }}
                      options={PLANS.map((p) => ({ value: p.key, label: p.label }))}
                    />
                  </td>
                  <td>
                    <span className="ad-tag">{PROVIDER_LABEL[u.login_provider] || u.login_provider || '—'}</span>
                  </td>
                  <td className="ad-small ad-muted">{formatTime(u.created_at)}</td>
                  <td>
                    <div className="ad-row" style={{ gap: 5 }}>
                      {u.is_admin && <span className="ad-tag violet">管理员</span>}
                      <span className={`ad-tag ${u.is_active ? 'ok' : 'err'}`}>
                        {u.is_active ? '正常' : '停用'}
                      </span>
                    </div>
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button className="ad-btn ghost sm" onClick={() => void openDetail(u)}>
                      详情
                    </button>
                    <button
                      className="ad-btn ghost sm"
                      onClick={() =>
                        void update(u, { is_active: !u.is_active }, u.is_active ? '已停用' : '已启用')
                      }
                    >
                      {u.is_active ? '停用' : '启用'}
                    </button>
                    <button
                      className="ad-btn ghost sm"
                      onClick={() =>
                        void update(u, { is_admin: !u.is_admin }, u.is_admin ? '已取消管理员' : '已设为管理员')
                      }
                    >
                      {u.is_admin ? '取消管理员' : '设为管理员'}
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <Modal
        open={!!detail}
        title={`用户概览 · ${detail?.user.nickname || detail?.user.email || ''}`}
        onClose={() => setDetail(null)}
        width={760}
      >
        {detailLoading ? (
          <div className="ad-empty">
            <span className="ad-spin" /> 加载中
          </div>
        ) : detail ? (
          <div className="ad-col">
            <div className="ad-grid" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
              <Mini k="素材" v={detail.assets.length} />
              <Mini k="任务" v={detail.tasks.length} />
              <Mini k="项目" v={detail.projects.length} />
            </div>
            <div className="ad-title" style={{ marginTop: 6 }}>
              最近任务
            </div>
            <table className="ad-table">
              <tbody>
                {detail.tasks.length === 0 ? (
                  <tr>
                    <td className="ad-empty">这个用户还没有任务</td>
                  </tr>
                ) : (
                  detail.tasks.slice(0, 6).map((t) => (
                    <tr key={t.id}>
                      <td className="ad-mono" title={t.id}>
                        {shortId(t.id, 8)}
                      </td>
                      <td>{DOMAIN_LABEL[t.domain] || t.domain}</td>
                      <td title={t.task_type}>{taskTypeLabel(t.task_type)}</td>
                      <td>
                        <span className={`ad-tag ${statusTone(t.status)}`}>{TASK_STATUS[t.status] || t.status}</span>
                      </td>
                      <td className="ad-small ad-muted">{formatTime(t.created_at)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        ) : null}
      </Modal>
    </Page>
  )
}

/** 注册方式 */
const PROVIDER_LABEL: Record<string, string> = {
  email: '邮箱',
  password: '邮箱',
  demo: '演示',
  wechat: '微信',
  desktop: '桌面版',
}

function Mini({ k, v }: { k: string; v: number }) {
  return (
    <div className="ad-stat">
      <div className="ad-stat-k">{k}</div>
      <div className="ad-stat-v">{v}</div>
    </div>
  )
}
