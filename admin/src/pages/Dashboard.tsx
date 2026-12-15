import { useCallback, useEffect, useState } from 'react'
import { get } from '../lib/api'
import { useToast } from '../lib/store'
import type { AdminStats, TaskRow, ListOut } from '../lib/types'
import { DOMAIN_LABEL, TASK_STATUS, statusTone, taskTypeLabel } from '../lib/types'
import Page from '../components/Page'
import { formatTime, relativeTime, shortId } from '../lib/format'

export default function Dashboard() {
  const toast = useToast()
  const [stats, setStats] = useState<AdminStats | null>(null)
  const [recent, setRecent] = useState<TaskRow[]>([])
  const [loading, setLoading] = useState(true)
  /** 自动刷新失败的原因：顶部一条提示，不再每 10 秒弹一次 toast 刷屏 */
  const [offline, setOffline] = useState('')

  const load = useCallback(
    async (quiet = false) => {
      try {
        const [s, t] = await Promise.all([
          get<AdminStats>('/admin/stats'),
          get<ListOut<TaskRow>>('/admin/tasks', { limit: 12 }),
        ])
        setStats(s)
        setRecent(t.items || [])
        setOffline('')
      } catch (e) {
        const msg = (e as Error).message
        setOffline(msg)
        if (!quiet) toast.err(msg)
      } finally {
        setLoading(false)
      }
    },
    [toast],
  )

  useEffect(() => {
    void load()
    const timer = window.setInterval(() => void load(true), 10000)
    return () => window.clearInterval(timer)
  }, [load])

  const rt = (stats?.runtime || {}) as Record<string, unknown>

  return (
    <Page
      title="站点总览"
      sub={stats ? `任务 ${stats.tasks.total} · 近 24 小时 ${stats.tasks.last_24h}` : undefined}
      actions={
        <button className="ad-btn sm" onClick={() => void load()} disabled={loading}>
          刷新
        </button>
      }
    >
      {offline && !loading && (
        <div className="ad-banner warn ad-mb" role="status">
          {offline}
          {stats ? '（下面是上次拿到的数据，每 10 秒自动重试）' : '（每 10 秒自动重试）'}
        </div>
      )}
      {loading ? (
        <div className="ad-empty">
          <span className="ad-spin" /> 加载中
        </div>
      ) : !stats ? (
        /* 打磨17（q1126z）：没读到数据时原来显示一排 0，看着像站点没人用 */
        <div className="ad-empty">站点数据没读出来（原因见上方黄条），点右上角「刷新」再试。</div>
      ) : (
        <>
          <div className="ad-stats ad-mb">
            <Stat k="用户总数" v={stats?.users.total ?? 0} sub={`活跃 ${stats?.users.active ?? 0}`} />
            <Stat k="近 24 小时新增用户" v={stats?.users.new_24h ?? 0} />
            <Stat k="素材总数" v={stats?.content.assets ?? 0} sub={`图 ${stats?.content.images ?? 0} / 视频 ${stats?.content.videos ?? 0}`} />
            <Stat k="漫剧项目" v={stats?.content.projects ?? 0} />
            <Stat k="会话数" v={stats?.content.conversations ?? 0} sub={`消息 ${stats?.content.messages ?? 0}`} />
            <Stat k="任务总数" v={stats?.tasks.total ?? 0} sub={`近 24 小时 ${stats?.tasks.last_24h ?? 0}`} />
          </div>

          <div className="ad-grid" style={{ gridTemplateColumns: '1.4fr 1fr', alignItems: 'start' }}>
            <div className="ad-card pad0">
              <div style={{ padding: '12px 14px 8px' }} className="ad-title">
                最近任务
              </div>
              <table className="ad-table">
                <thead>
                  <tr>
                    <th>任务</th>
                    <th>类别</th>
                    <th>状态</th>
                    <th>进度</th>
                    <th>时间</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="ad-empty">
                        还没有任务记录
                      </td>
                    </tr>
                  ) : (
                    recent.map((t) => (
                      <tr key={t.id}>
                        <td>
                          <div>{taskTypeLabel(t.task_type)}</div>
                          <div className="ad-small ad-muted ad-mono" title={t.id}>
                            {t.task_type} · {shortId(t.id, 8)}
                          </div>
                        </td>
                        <td>{DOMAIN_LABEL[t.domain] || t.domain}</td>
                        <td>
                          <span className={`ad-tag ${statusTone(t.status)}`}>
                            {TASK_STATUS[t.status] || t.status}
                          </span>
                        </td>
                        <td style={{ minWidth: 90 }}>
                          <div className="ad-row" style={{ gap: 7 }}>
                            <div className="ad-bar ad-grow">
                              <i style={{ width: `${Math.min(100, t.progress || 0)}%` }} />
                            </div>
                            <span className="ad-small ad-muted">{t.progress || 0}%</span>
                          </div>
                        </td>
                        <td className="ad-small ad-muted" title={formatTime(t.created_at)}>
                          {relativeTime(t.created_at)}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>

            <div className="ad-col">
              <div className="ad-card">
                <div className="ad-title">任务状态分布</div>
                {Object.keys(stats?.tasks.by_status || {}).length === 0 ? (
                  <div className="ad-small ad-muted">还没有任务</div>
                ) : (
                  Object.entries(stats!.tasks.by_status).map(([k, v]) => (
                    <div key={k} className="ad-row ad-between" style={{ padding: '3px 0' }}>
                      <span className={`ad-tag ${statusTone(k)}`}>{TASK_STATUS[k] || k}</span>
                      <span className="ad-mono">{v}</span>
                    </div>
                  ))
                )}
              </div>

              <div className="ad-card">
                <div className="ad-title">任务类别分布</div>
                {Object.keys(stats?.tasks.by_domain || {}).length === 0 && (
                  <div className="ad-small ad-muted">还没有任务</div>
                )}
                {Object.entries(stats?.tasks.by_domain || {}).map(([k, v]) => (
                  <div key={k} className="ad-row ad-between" style={{ padding: '3px 0' }}>
                    <span>{DOMAIN_LABEL[k] || k}</span>
                    <span className="ad-mono">{v}</span>
                  </div>
                ))}
              </div>

              <div className="ad-card">
                <div className="ad-title">任务执行进程</div>
                <KV k="进程" v={String(rt.worker ?? rt.name ?? '—')} />
                <KV k="并发上限" v={String(rt.concurrency ?? '—')} />
                <KV k="排队中" v={String(rt.pending ?? 0)} />
                <KV k="运行中" v={String(rt.running ?? 0)} />
                <KV k="等模型返回" v={String(rt.awaiting_poll ?? 0)} />
              </div>
            </div>
          </div>
        </>
      )}
    </Page>
  )
}

function Stat({ k, v, sub }: { k: string; v: number; sub?: string }) {
  return (
    <div className="ad-stat">
      <div className="ad-stat-k">{k}</div>
      <div className="ad-stat-v">{v}</div>
      {sub && <div className="ad-stat-sub">{sub}</div>}
    </div>
  )
}

function KV({ k, v }: { k: string; v: string }) {
  return (
    <div className="ad-row ad-between" style={{ padding: '3px 0' }}>
      <span className="ad-muted ad-small">{k}</span>
      <span className="ad-mono">{v}</span>
    </div>
  )
}
