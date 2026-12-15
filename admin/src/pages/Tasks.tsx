import { useCallback, useEffect, useState } from 'react'
import { get, post } from '../lib/api'
import { useToast } from '../lib/store'
import type { ListOut, RuntimeOut, TaskRow } from '../lib/types'
import { DOMAIN_LABEL, TASK_STATUS, statusTone, taskTypeLabel } from '../lib/types'
import Page from '../components/Page'
import Modal from '../components/Modal'
import ChipSelect from '../components/ChipSelect'
import { formatTime, relativeTime, shortId } from '../lib/format'

// 和后端 models/task.py 的 TASK_STATUSES 一致（requeued 后端没有，筛出来永远是空，去掉）
const STATUSES = ['', 'pending', 'leased', 'running', 'awaiting_poll', 'succeeded', 'failed', 'canceled']
const DOMAINS = ['', 'chat', 'image', 'video', 'comic']
const ACTIVE = ['pending', 'leased', 'running', 'awaiting_poll']

export default function Tasks() {
  const toast = useToast()
  const [items, setItems] = useState<TaskRow[]>([])
  const [total, setTotal] = useState(0)
  const [status, setStatus] = useState('')
  const [domain, setDomain] = useState('')
  const [q, setQ] = useState('')
  const [loading, setLoading] = useState(true)
  const [auto, setAuto] = useState(true)
  const [detail, setDetail] = useState<TaskRow | null>(null)
  const [runtime, setRuntime] = useState<RuntimeOut | null>(null)
  /** 自动刷新失败的原因（只在顶部提示，不弹 toast 刷屏） */
  const [offline, setOffline] = useState('')
  const [retrying, setRetrying] = useState('')

  const load = useCallback(
    async (quiet = false) => {
      if (!quiet) setLoading(true)
      try {
        const [out, rt] = await Promise.all([
          get<ListOut<TaskRow>>('/admin/tasks', {
            status: status || undefined,
            domain: domain || undefined,
            q: q || undefined,
            limit: 60,
          }),
          get<RuntimeOut>('/admin/runtime'),
        ])
        setItems(out.items || [])
        setTotal(out.total ?? (out.items || []).length)
        setRuntime(rt)
        setOffline('')
      } catch (e) {
        const msg = (e as Error).message
        setOffline(msg)
        if (!quiet) toast.err(msg)
      } finally {
        setLoading(false)
      }
    },
    [status, domain, q, toast],
  )

  useEffect(() => {
    const t = window.setTimeout(() => void load(), q ? 300 : 0)
    return () => window.clearTimeout(t)
  }, [load, q])

  useEffect(() => {
    if (!auto) return
    const timer = window.setInterval(() => void load(true), 4000)
    return () => window.clearInterval(timer)
  }, [auto, load])

  async function retry(t: TaskRow) {
    if (retrying) return
    // 重新执行 = 清掉上次结果从头跑；出图 / 出片 / 配音类会再调一次上游，要花钱，先确认
    const ok = window.confirm(
      `重新执行「${taskTypeLabel(t.task_type)}」（${shortId(t.id, 8)}）？\n\n` +
        '会清掉上次的结果从头再跑一遍；出图、出片、配音这类任务会再次消耗额度。',
    )
    if (!ok) return
    setRetrying(t.id)
    try {
      await post(`/admin/tasks/${t.id}/retry`)
      toast.ok('已重新排队')
      void load(true)
    } catch (e) {
      toast.err((e as Error).message)
    } finally {
      setRetrying('')
    }
  }

  const rt = (runtime?.runtime || {}) as Record<string, unknown>
  const cfg = (runtime?.config || {}) as Record<string, unknown>

  return (
    <Page
      title="任务中心"
      sub={items.length < total ? `共 ${total} 条 · 只显示最近 ${items.length} 条，可按状态 / 类别缩小范围` : `共 ${total} 条`}
      actions={
        <>
          <label className="ad-check">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
            自动刷新
          </label>
          <ChipSelect
            value={domain}
            onChange={setDomain}
            align="right"
            style={{ width: 118 }}
            options={DOMAINS.map((d) => ({ value: d, label: d ? DOMAIN_LABEL[d] || d : '全部类别' }))}
          />
          <ChipSelect
            value={status}
            onChange={setStatus}
            align="right"
            style={{ width: 118 }}
            options={STATUSES.map((s) => ({ value: s, label: s ? TASK_STATUS[s] || s : '全部状态' }))}
          />
          <input
            className="ad-input"
            style={{ width: 160 }}
            placeholder="按类型名搜，如 render"
            title="按任务类型的英文名模糊匹配（render_fragment、analyze_script…）"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </>
      }
    >
      {offline && !loading && (
        <div className="ad-banner warn ad-mb" role="status">
          {offline}
          {auto ? '（列表是上次拿到的，4 秒后自动重试）' : ''}
        </div>
      )}
      <div className="ad-stats ad-mb">
        <Stat k="排队中" v={Number(rt.pending ?? 0)} />
        <Stat k="运行中" v={Number(rt.running ?? 0)} />
        <Stat k="等模型返回" v={Number(rt.awaiting_poll ?? 0)} />
        <Stat k="并发上限" v={Number(rt.concurrency ?? 0)} sub={String(rt.worker ?? rt.name ?? '')} />
        <Stat k="租约（秒）" v={Number(cfg.lease_sec ?? 0)} sub="领走后多久没回音算卡住" />
        <Stat k="轮询并发" v={Number(cfg.poll_concurrency ?? 0)} sub="同时去问模型结果的个数" />
      </div>
      {/* 打磨17（q1126z）：「重新执行」灰掉的原因原来只在悬停提示里 */}
      <div className="ad-small ad-muted ad-mb">
        「重新执行」只对已结束（已完成 / 失败 / 已取消）的任务能点，进行中的要等它结束；出图、出片、配音类重新执行会再花一次钱。
      </div>

      <div className="ad-card pad0">
        <table className="ad-table">
          <thead>
            <tr>
              <th>任务</th>
              <th>类别</th>
              <th>状态</th>
              <th>进度</th>
              <th>执行进程</th>
              <th title="执行次数 / 轮询上游次数">尝试</th>
              <th>创建</th>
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
                  {status || domain || q ? '没有符合筛选条件的任务，换个状态 / 类别，或清空搜索看看' : '还没有任务记录'}
                </td>
              </tr>
            ) : (
              items.map((t) => (
                <tr key={t.id}>
                  <td>
                    <div>{taskTypeLabel(t.task_type)}</div>
                    <div className="ad-small ad-muted ad-mono" title={t.id}>
                      {t.task_type} · {shortId(t.id, 8)}
                    </div>
                  </td>
                  <td>
                    <span className="ad-tag">{DOMAIN_LABEL[t.domain] || t.domain}</span>
                  </td>
                  <td>
                    <span className={`ad-tag ${statusTone(t.status)}`}>
                      {TASK_STATUS[t.status] || t.status}
                    </span>
                    {t.error && (
                      <div className="ad-small" style={{ color: 'var(--err)', maxWidth: 200 }} title={t.error}>
                        <span className="ad-truncate" style={{ display: 'block' }}>
                          {t.error}
                        </span>
                      </div>
                    )}
                  </td>
                  <td style={{ minWidth: 110 }}>
                    <div className="ad-row" style={{ gap: 7 }}>
                      <div className="ad-bar ad-grow">
                        <i style={{ width: `${Math.min(100, t.progress || 0)}%` }} />
                      </div>
                      <span className="ad-small ad-muted">{t.progress || 0}%</span>
                    </div>
                    {t.stage && (
                      <div className="ad-small ad-muted ad-truncate" style={{ maxWidth: 180 }} title={t.stage}>
                        {t.stage}
                      </div>
                    )}
                  </td>
                  <td className="ad-mono ad-small">{t.worker_name || '—'}</td>
                  <td
                    className="ad-mono ad-small"
                    title={`执行 ${t.attempts ?? 0} 次${t.poll_count ? `，轮询上游 ${t.poll_count} 次` : ''}`}
                  >
                    {t.attempts ?? 0}
                    {t.poll_count ? ` / ${t.poll_count}p` : ''}
                  </td>
                  <td className="ad-small ad-muted" title={formatTime(t.created_at)}>
                    {relativeTime(t.created_at)}
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    <button className="ad-btn ghost sm" onClick={() => setDetail(t)}>
                      详情
                    </button>
                    <button
                      className="ad-btn ghost sm"
                      disabled={ACTIVE.includes(t.status) || retrying === t.id}
                      title={ACTIVE.includes(t.status) ? '任务还在进行中，结束后才能重新执行' : '清掉上次结果，从头再跑一遍'}
                      onClick={() => void retry(t)}
                    >
                      {retrying === t.id ? '提交中…' : '重新执行'}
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
        title={`任务详情 · ${detail ? taskTypeLabel(detail.task_type) : ''}`}
        onClose={() => setDetail(null)}
        width={680}
      >
        {detail && (
          <div className="ad-col">
            <table className="ad-table">
              <tbody>
                <tr>
                  <td className="ad-muted" style={{ width: 90 }}>
                    任务 ID
                  </td>
                  <td className="ad-mono">{detail.id}</td>
                </tr>
                <tr>
                  <td className="ad-muted">类型</td>
                  <td>
                    {taskTypeLabel(detail.task_type)}{' '}
                    <span className="ad-mono">
                      {DOMAIN_LABEL[detail.domain] || detail.domain} / {detail.task_type}
                    </span>
                  </td>
                </tr>
                <tr>
                  <td className="ad-muted">时间</td>
                  <td className="ad-small">
                    创建 {formatTime(detail.created_at)}
                    {detail.finished_at ? ` · 结束 ${formatTime(detail.finished_at)}` : ''}
                  </td>
                </tr>
                <tr>
                  <td className="ad-muted">状态</td>
                  <td>
                    <span className={`ad-tag ${statusTone(detail.status)}`}>
                      {TASK_STATUS[detail.status] || detail.status}
                    </span>
                  </td>
                </tr>
                <tr>
                  <td className="ad-muted">进度</td>
                  <td>{detail.progress}%</td>
                </tr>
                <tr>
                  <td className="ad-muted">阶段</td>
                  <td>{detail.stage || '—'}</td>
                </tr>
                <tr>
                  <td className="ad-muted">错误</td>
                  <td style={{ color: detail.error ? 'var(--err)' : undefined, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                    {detail.error || '—'}
                  </td>
                </tr>
                <tr>
                  <td className="ad-muted">执行进程</td>
                  <td className="ad-mono">{detail.worker_name || '—'}</td>
                </tr>
              </tbody>
            </table>
            <div className="ad-title">提交参数（payload）</div>
            <pre className="ad-textarea" style={{ minHeight: 0, margin: 0, overflow: 'auto', maxHeight: 180 }}>
              {JSON.stringify(detail.payload, null, 2)}
            </pre>
            <div className="ad-title">运行结果（result）</div>
            <pre className="ad-textarea" style={{ minHeight: 0, margin: 0, overflow: 'auto', maxHeight: 180 }}>
              {JSON.stringify(detail.result, null, 2)}
            </pre>
          </div>
        )}
      </Modal>
    </Page>
  )
}

function Stat({ k, v, sub }: { k: string; v: number; sub?: string }) {
  return (
    <div className="ad-stat">
      <div className="ad-stat-k">{k}</div>
      <div className="ad-stat-v">{v}</div>
      {sub && <div className="ad-stat-sub ad-truncate">{sub}</div>}
    </div>
  )
}
