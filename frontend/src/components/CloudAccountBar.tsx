import { useCallback, useEffect, useState } from 'react'
import { del, get, post, put } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import CloudCreatePanel from './CloudCreatePanel'

/*
 * 云平台账号（打磨 8）：ComfyPanel 顶部一行。
 * - 账号级 API Key：每个用户每家平台一份，只往后端写，后端只回「已填 / 未填」。
 * - 「从晨羽智云添加」：列出账号下的云机，选一台即可加进 ShotFilm（地址取平台给的 WebUI 地址）。
 * 手填地址的方式不受影响（ComfyPanel 下面「再添加一台」照旧）。目前只有晨羽智云，后端按 provider 走。
 */

type ProviderRow = { provider: string; label: string; key_hint: string; key_set: boolean }
type CloudListItem = {
  instance_id: string
  title: string
  gpu: string
  status_text: string
  running: boolean
  stopped: boolean
  comfy_url: string
  http_urls: { title: string; url: string }[]
  usable: boolean
  note: string
  added_instance_id: string | null
}
type AddOut = { created: boolean; address_changed: boolean; instance: { id: string; name: string; base_url: string } }
/* q1126k：一键关机 */
type RunningItem = {
  instance_id: string
  title: string
  gpu: string
  status_text: string
  running: boolean
  added_instance_id: string | null
  added_name: string | null
  /** yes = 正在出片；no = 没在出片；unknown = 没加进 ShotFilm，看不到它在做什么 */
  rendering: 'yes' | 'no' | 'unknown'
  rendering_tasks: { task_id: string; clip_id: string | null; clip_label: string | null }[]
}
type RunningOut = { items: RunningItem[]; unassigned_tasks?: number }
type ShutAllResult = {
  instance_id: string
  added_instance_id: string | null
  name: string
  result: 'ok' | 'skipped' | 'failed'
  reason: string
}
type ShutAllOut = { results: ShutAllResult[]; summary: { ok: number; skipped: number; failed: number; total: number } }
/** 一键关机后广播给每张云机卡片（ChenyuCloudControls 里同名常量）：detail.stopped = 刚发了关机指令的 ShotFilm 机器 id */
const POWER_EVENT = 'shotfilm:cloud-power'

function errText(error: unknown, fallback: string) {
  const msg = String((error as Error)?.message || '').trim()
  return msg || fallback
}

/** 平台没翻译的状态（「状态码 N」）不直接给用户看 */
function plainStatus(text: string) {
  if (!text) return '状态未知'
  return /^状态码/.test(text) ? '平台处理中' : text
}

/** 确认框里一台云机正在出的是哪一段 */
function renderingText(item: RunningItem) {
  const tasks = item.rendering_tasks || []
  const first = tasks[0]
  const what = !first ? '' : first.clip_label ? `片段 ${first.clip_label}` : `任务 ${first.task_id.slice(0, 8)}`
  const more = tasks.length > 1 ? ` 等 ${tasks.length} 段` : ''
  return `正在出片：${what}${more}，关机会打断${tasks.length > 1 ? '这几段' : '这一段'}（已出完的保留）`
}

export default function CloudAccountBar({
  provider = 'chenyu',
  onKeyState,
  reload,
}: {
  provider?: string
  /** Key 填没填，告诉 ComfyPanel（机器卡片上的开关机要用） */
  onKeyState?: (set: boolean) => void
  /** 添加 / 更新云机后刷新机器列表 */
  reload: () => Promise<void>
}) {
  const ask = useAsk()
  const toast = useToast()
  const [info, setInfo] = useState<ProviderRow | null>(null)
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<CloudListItem[] | null>(null)
  const [listing, setListing] = useState(false)
  const [listErr, setListErr] = useState('')
  const [picks, setPicks] = useState<Record<string, string>>({})
  const [adding, setAdding] = useState('')
  /* 打磨 9：一键多开云机 */
  const [createOpen, setCreateOpen] = useState(false)
  /* q1126k：一键关机（checking = 正在查哪些开着；shutting = 正在逐台关） */
  const [shutPhase, setShutPhase] = useState<'' | 'checking' | 'shutting'>('')

  const loadInfo = useCallback(async () => {
    try {
      const out = await get<{ items: ProviderRow[] }>('/comfy/cloud/providers')
      const row = out.items.find((item) => item.provider === provider) || null
      setInfo(row)
      onKeyState?.(Boolean(row?.key_set))
    } catch {
      /* 老后端没有这个接口：这一行不显示，机器卡片退回实例级 Key */
      setInfo(null)
    }
  }, [provider, onKeyState])

  useEffect(() => {
    void loadInfo()
  }, [loadInfo])

  const label = info?.label || '晨羽智云'

  async function saveKey() {
    const raw = draft.trim()
    if (!raw || busy) return
    setBusy(true)
    try {
      await put(`/comfy/cloud/${provider}/key`, { api_key: raw })
      setDraft('')
      toast.ok(`${label} API Key 已保存`)
      await loadInfo()
    } catch (error) {
      toast.err(errText(error, '保存失败'))
    } finally {
      setBusy(false)
    }
  }

  async function clearKey() {
    const yes = await ask.confirm({
      title: `清除${label} API Key？`,
      body: '清除后不能在这里查状态、开关机、从平台添加云机；已经添加的机器和地址保留，手填地址照常能出片。',
      okText: '清除',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    try {
      await del(`/comfy/cloud/${provider}/key`)
      toast.ok('已清除')
      setOpen(false)
      await loadInfo()
    } catch (error) {
      toast.err(errText(error, '清除失败'))
    } finally {
      setBusy(false)
    }
  }

  async function loadList() {
    setListing(true)
    setListErr('')
    try {
      const out = await get<{ items: CloudListItem[] }>(`/comfy/cloud/${provider}/instances`)
      setItems(out.items || [])
    } catch (error) {
      setListErr(errText(error, '读取云机列表失败'))
    } finally {
      setListing(false)
    }
  }

  async function toggleList() {
    if (open) {
      setOpen(false)
      return
    }
    setOpen(true)
    await loadList()
  }

  async function addOne(item: CloudListItem) {
    const url = item.comfy_url || picks[item.instance_id] || ''
    if (!url) {
      toast.warn('先选一个 ComfyUI 的网页地址')
      return
    }
    setAdding(item.instance_id)
    try {
      const out = await post<AddOut>(`/comfy/cloud/${provider}/instances/${item.instance_id}/add`, {
        base_url: item.comfy_url ? '' : url,
      })
      if (out.created) toast.ok(`已添加「${out.instance.name}」${item.running ? '' : '，用之前在卡片上点「开机」'}`)
      else if (out.address_changed) toast.ok('这台已经添加过，已换成平台上的新地址')
      else toast.ok('这台已经添加过了，地址没变')
      await reload()
      await loadList()
    } catch (error) {
      toast.err(errText(error, '添加失败'))
    } finally {
      setAdding('')
    }
  }

  /* q1126k：一键关机：先查账号下开着的云机，逐台列进确认框；确认后只关确认框里列出的这几台 */
  async function shutdownAll() {
    if (shutPhase) return
    /* q1126z：查询时按钮会灰掉，浏览器会把焦点丢回页面最前面；确认框关掉 / 查完以后把焦点还给「全部关机」按钮，键盘用户不用从头 Tab */
    const focused = document.activeElement
    const trigger = focused instanceof HTMLElement && focused !== document.body ? focused : null
    const refocus = () => window.setTimeout(() => {
      if (trigger && trigger.isConnected && !document.querySelector('.sf-ask')) trigger.focus({ preventScroll: true })
    }, 30)
    setShutPhase('checking')
    let list: RunningOut
    try {
      list = await get<RunningOut>(`/comfy/cloud/${provider}/running`)
    } catch (error) {
      /* 11-26：前端热更新比后端先到——后端没重启时这个接口还不存在（404「Not Found」），说清楚要重启 */
      const status = (error as { status?: number } | null)?.status
      const msg = String((error as Error | null)?.message || '')
      if (status === 404 || /not found/i.test(msg)) {
        toast.err('「全部关机」是新功能，后端还没重启所以用不了：双击 _check_and_run.cmd 重启后再点。现在要关机，先点每张云机卡片上的「关机」', { ms: 12000 })
        /* q1126u：原来这里直接 return，按钮会一直停在「正在查…」点不动 */
        setShutPhase('')
        refocus()
        return
      }
      toast.err(errText(error, '查不到账号下的云机，稍后再试'))
      setShutPhase('')
      refocus()
      return
    }
    setShutPhase('')
    const items = list.items || []
    if (!items.length) {
      toast.ok(`${label}账号下没有开着的云机`)
      refocus()
      return
    }
    const busyCount = items.filter((item) => item.rendering === 'yes').length
    /* q1126u：台数多时确认框要滚动，正在出片的排在最前面，免得被挤到看不见的地方 */
    const ordered = [...items].sort((a, b) => Number(b.rendering === 'yes') - Number(a.rendering === 'yes'))
    const waiting = list.unassigned_tasks || 0
    const yes = await ask.confirm({
      title: `关掉 ${items.length} 台云机？`,
      content: (
        <>
          {busyCount > 0 ? (
            <p className="sf-ask-shutall-sum">其中 {busyCount} 台正在出片（红框），关掉会打断正在出的那几段，已出完的保留。</p>
          ) : null}
          <ul className="sf-ask-shutall">
            {ordered.map((item) => (
              <li key={item.instance_id} className={item.rendering === 'yes' ? 'busy' : undefined}>
                <span>
                  <b className="nm">{item.title || item.added_name || item.instance_id.slice(0, 8)}</b>
                  <span className="meta"> · {item.gpu || '显卡未知'} · {plainStatus(item.status_text)}</span>
                </span>
                {item.rendering === 'yes' ? <span className="bad">{renderingText(item)}</span> : null}
                {item.rendering === 'unknown' ? <span className="dim">这台没加进 ShotFilm，看不到它在做什么</span> : null}
              </li>
            ))}
          </ul>
          {waiting > 0 ? (
            <p className="sf-ask-shutall-warn">另外还有 {waiting} 段在排队、还没分到机器：全关掉后它们没有机器可用，要等你再开机。</p>
          ) : null}
          <p className="sf-ask-shutall-foot">关机不花钱；关掉后停止计费。</p>
        </>
      ),
      okText: `关掉这 ${items.length} 台`,
      danger: busyCount > 0,
    })
    if (!yes) {
      refocus()
      return
    }
    setShutPhase('shutting')
    try {
      const out = await post<ShutAllOut>(`/comfy/cloud/${provider}/shutdown-all`, {
        instance_ids: items.map((item) => item.instance_id),
      })
      const results = out.results || []
      const sum = out.summary || { ok: 0, skipped: 0, failed: 0, total: results.length }
      const failed = results.filter((r) => r.result === 'failed')
      const skipped = results.filter((r) => r.result === 'skipped')
      const parts = [`关了 ${sum.ok} 台`]
      if (sum.skipped) parts.push(`跳过 ${sum.skipped} 台`)
      if (sum.failed) parts.push(`失败 ${sum.failed} 台`)
      let text = `一键关机：${parts.join('，')}`
      if (sum.ok) text += '（平台一两分钟内关好，关好后停止计费）'
      if (failed.length) text += `。没关成：${failed.map((r) => `「${r.name}」${r.reason}`).join('；')}`
      if (skipped.length) text += `。跳过：${skipped.map((r) => `「${r.name}」${r.reason}`).join('；')}`
      if (failed.length) toast.err(text, { ms: 12000 })
      else toast.ok(text, skipped.length ? { ms: 9000 } : undefined)
      /* 刚发了关机指令的那几张卡片自己跟到「已关机」，其余卡片顺手刷新一次状态（只查，不花钱） */
      const stopped = results
        .filter((r) => r.result === 'ok')
        .map((r) => r.added_instance_id)
        .filter((id): id is string => Boolean(id))
      window.dispatchEvent(new CustomEvent(POWER_EVENT, { detail: { stopped } }))
      await reload()
      if (open) await loadList()
    } catch (error) {
      toast.err(errText(error, '一键关机没成功，稍后再试'))
    } finally {
      setShutPhase('')
      refocus()
    }
  }

  if (!info) return null
  /* p12ui1：原来 Key 输入框、保存、清除、从平台添加、多开云机挤在一行，窄一点就把「收起多开」挤到下一行；
     输入框直接挂了 .sh-set-input（那是外层容器的类名），显示成浅灰底的原生输入框。
     现在分两行：上面一行填 Key（输入框 + 保存 + 清除），下面一行是两个入口按钮；按钮统一 28px 高。 */
  const account = (
    <div className="sh-set-cloud-account sh-cab">
      <div className="sh-cab-key">
        <b className="sh-cab-label">{label}账号</b>
        <div className="sh-set-input">
          <input
            type="password"
            autoComplete="new-password"
            aria-label={`${label} API Key`}
            value={draft}
            placeholder={info.key_set ? '已填，重新填写可替换' : `${label} API Key（${info.key_hint || '在平台控制台创建'}）`}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void saveKey() }}
          />
        </div>
        <button type="button" className="sh-set-btn sm" disabled={!draft.trim() || busy} onClick={() => void saveKey()}>保存 Key</button>
        {info.key_set ? <button type="button" className="sh-set-btn sm" disabled={busy} onClick={() => void clearKey()}>清除</button> : null}
      </div>
      <div className="sh-cab-acts">
        <button type="button" className={`sh-set-btn sm${open ? ' on' : ''}`} disabled={!info.key_set} aria-expanded={open}
          title={info.key_set ? `列出${label}账号下的云机，选一台加进来（不花钱）` : `先填${label} API Key`}
          onClick={() => void toggleList()}>
          {open ? '收起' : `从${label}添加`}
        </button>
        <button type="button" className={`sh-set-btn sm${createOpen ? ' on' : ''}`} disabled={!info.key_set} aria-expanded={createOpen}
          title={info.key_set ? '用你的个人镜像一次新建 1–3 台云机，出片更快（会计费，点了先确认）' : `先填${label} API Key`}
          onClick={() => setCreateOpen((v) => !v)}>
          {createOpen ? '收起多开' : '多开云机'}
        </button>
        <button type="button" className="sh-set-btn sm" disabled={!info.key_set || Boolean(shutPhase)}
          title={!info.key_set ? `先填${label} API Key`
            : shutPhase === 'shutting' ? '正在逐台关机，稍等'
              : `一次关掉${label}账号下所有开着的云机（关机不花钱，点了先列出来让你确认）`}
          onClick={() => void shutdownAll()}>
          {shutPhase === 'shutting' ? '正在关机…' : shutPhase === 'checking' ? '正在查…' : '全部关机'}
        </button>
      </div>
      <small className="sh-set-muted sh-cab-hint">
        {info.key_set ? '可直接添加账号下的云机并管理开关机。云机按时长计费，用完记得关机。'
          : '保存 Key 后可从账号添加云机、管理开关机。已有 ComfyUI 地址可直接在下方连接。'}
      </small>

      {createOpen && info.key_set ? (
        <CloudCreatePanel provider={provider} label={label} onClose={() => setCreateOpen(false)}
          reload={async () => { await reload(); if (open) await loadList() }} />
      ) : null}

      {open ? (
        <div className="sh-cab-list">
          {listing && !items ? <small className="sh-set-muted">正在读取云机列表…</small> : null}
          {listErr ? <div className="sh-set-note bad">{listErr}</div> : null}
          {items && !items.length ? <small className="sh-set-muted">这个账号下还没有云机，先去{label}控制台创建（镜像选带 ComfyUI 的）。</small> : null}
          {(items || []).map((item) => {
            const picked = item.comfy_url || picks[item.instance_id] || ''
            return (
              <div key={item.instance_id} className={`sh-cab-item${item.usable ? '' : ' off'}`}>
                <div className="sh-cab-item-top">
                  <b title={item.title || item.instance_id}>{item.title || item.instance_id.slice(0, 8)}</b>
                  <span className="sh-set-muted">{item.gpu || '显卡未知'} · {item.status_text}</span>
                  {item.added_instance_id ? <span className="sh-set-tone ok">已添加</span> : null}
                  <span className="sh-grow" />
                  <button type="button" className="sh-set-btn sm primary"
                    disabled={!item.usable || !picked || adding === item.instance_id}
                    title={!item.usable ? item.note : !picked ? '先选一个 ComfyUI 的网页地址' : undefined}
                    onClick={() => void addOne(item)}>
                    {adding === item.instance_id ? '添加中…' : item.added_instance_id ? '更新地址' : '添加'}
                  </button>
                </div>
                {item.comfy_url ? <code className="sh-cab-url" title={item.comfy_url}>{item.comfy_url}</code> : null}
                {!item.comfy_url && item.http_urls.length ? (
                  <select className="sh-cab-select" aria-label="选 ComfyUI 地址" value={picks[item.instance_id] || ''}
                    onChange={(event) => setPicks((current) => ({ ...current, [item.instance_id]: event.target.value }))}>
                    <option value="">选一个 ComfyUI 的网页地址…</option>
                    {item.http_urls.map((entry) => (
                      <option key={entry.url} value={entry.url}>{entry.title ? `${entry.title} · ` : ''}{entry.url}</option>
                    ))}
                  </select>
                ) : null}
                {item.note ? <small className={item.usable ? 'sh-set-muted' : 'sh-set-tone warn'}>{item.note}</small> : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
  return info.key_set ? account : (
    <details className="sh-comfy-cloud">
      <summary>通过{label}账号添加云机（可选）</summary>
      {account}
    </details>
  )
}
