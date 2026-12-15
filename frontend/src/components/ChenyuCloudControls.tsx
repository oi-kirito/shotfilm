import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'

/*
 * 云机（目前是晨羽智云）：真实状态 + 开机 / 关机 + 开关机过程（11-25 打磨 7 / 打磨 8）。
 * 设置弹窗「服务与模型 → ComfyUI」每台云机下面都放一份。
 * 打磨 8：API Key 改成账号级，在 ComfyPanel 顶部「晨羽智云账号」里填，这里只留状态和开关机。
 * 开机会计费，必须先确认；开机过程分步骤显示，ComfyUI 起来才算「可以出片」。
 * 打磨 12：查状态偶发超时不再报红（自动重试一次，还不行就显示上次的状态）；运行中显示「已开机多久」和
 * 「空闲多久后自动关机」；开机走到「可以出片」时，如果还没确认设了空闲自动关机，就顺手设上（不花钱）；
 * 余额不够 / 显卡没货给出怎么办和控制台入口；平台状态码不直接给用户看（放在鼠标悬停提示里）。
 */

const CONSOLE_URL = 'https://www.chenyu.cn'
/** q1126k：一键关机后账号行（CloudAccountBar 里同名常量）广播：detail.stopped = 刚发了关机指令的 ShotFilm 机器 id */
const POWER_EVENT = 'shotfilm:cloud-power'
const IDLE_MINUTES = 30

export type ChenyuInstanceLite = {
  id: string
  name: string
  chenyu?: boolean
  chenyu_key_set?: boolean
  /** 云平台上的实例编号（设空闲自动关机用）；老后端没有这个字段 */
  cloud_instance_id?: string | null
}

/** 给外层机器卡片用：云机真实状态（查不到 = null） */
export type ChenyuCloudState = { running: boolean; stopped: boolean; text: string } | null

type CloudInfo = {
  instance_uuid: string
  status_code: number | null
  status_text: string
  running: boolean
  stopped: boolean
  title: string
  gpu_name: string
  gpu_nums: number | null
  charging_type: number | null
  /** 开机时间（秒或毫秒时间戳，0 / 空 = 不知道） */
  start_time?: number | null
}
type IdleInfo = { minutes: number; set_at: string; by: string }
type CloudOut = {
  ok: boolean
  cloud: CloudInfo
  running_tasks: number
  noop?: boolean
  address_changed?: { old: string; new: string }
  /* 打磨 12（后端重启后才有，老后端没有这些字段也不报错） */
  stale?: boolean
  stale_seconds?: number
  notice?: string
  idle_close?: IdleInfo | null
  idle_close_result?: { ok: boolean; minutes: number; error: string }
  activity?: { busy: number; last_active_at: string | null }
}

type Phase =
  | '' | 'sent' | 'booting' | 'comfy' | 'ready' | 'cloud_timeout' | 'comfy_timeout'
  | 'stop_sent' | 'stopping' | 'stopped' | 'stop_timeout'

/* 轮询节奏与上限：云机部分约 3 分钟，ComfyUI 部分约 5 分钟；超时可以点「继续等」 */
const CLOUD_POLL_MS = 5000
const CLOUD_WAIT_MS = 3 * 60 * 1000
const COMFY_POLL_MS = 8000
const COMFY_WAIT_MS = 5 * 60 * 1000

const BOOT_STEPS = ['已发开机指令', '平台开机中', '云机已运行', 'ComfyUI 启动中', '可以出片']
const STOP_STEPS = ['已发关机指令', '关机中', '已关机']
const BOOT_INDEX: Partial<Record<Phase, number>> = { sent: 1, booting: 1, cloud_timeout: 1, comfy: 3, comfy_timeout: 3, ready: 5 }
const STOP_INDEX: Partial<Record<Phase, number>> = { stop_sent: 1, stopping: 1, stop_timeout: 1, stopped: 3 }
const ACTIVE: Phase[] = ['sent', 'booting', 'comfy', 'stop_sent', 'stopping']

function gpuText(info?: CloudInfo | null) {
  if (!info?.gpu_name) return '显卡未知'
  return info.gpu_nums && info.gpu_nums > 1 ? `${info.gpu_name} × ${info.gpu_nums}` : info.gpu_name
}

function errText(error: unknown, fallback: string) {
  const msg = String((error as Error)?.message || '').trim()
  return msg || fallback
}

function waited(ms: number) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rest = sec % 60
  return rest ? `${min} 分 ${rest} 秒` : `${min} 分钟`
}

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

/** 网络慢 / 一时连不上这类，过一会儿自己会好的错误 */
function isTransient(msg: string) {
  return /超时|连不上|网络|timeout|Failed to fetch|NetworkError/i.test(msg)
}

/** 平台没翻译的状态（「状态码 N」）不直接给用户看 */
function plainStatus(text: string | undefined) {
  if (!text) return '未知'
  return /^状态码/.test(text) ? '平台处理中' : text
}

function epochMs(value: number | null | undefined) {
  if (!value || value <= 0) return 0
  return value < 1e12 ? value * 1000 : value
}

function clock(ms: number) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function span(ms: number) {
  const min = Math.max(0, Math.round(ms / 60000))
  if (min < 60) return `${min} 分钟`
  const h = Math.floor(min / 60)
  const rest = min % 60
  return rest ? `${h} 小时 ${rest} 分` : `${h} 小时`
}

/** 开机失败时告诉用户怎么办（余额不够 / 没货） */
function startFix(msg: string) {
  if (/余额|充值|欠费/.test(msg)) return '去晨羽智云充值，到账后回来再点「开机」。没开成不扣钱。'
  if (/没货|库存|不足/.test(msg)) return '这款显卡暂时被租完了：等几分钟再点「开机」；急用可以去晨羽智云控制台看看别的区域。没开成不扣钱。'
  return ''
}

export default function ChenyuCloudControls({
  instance,
  accountKeySet,
  onChanged,
  onEditAddress,
  onCloudState,
}: {
  instance: ChenyuInstanceLite
  /** 账号级 Key 填没填（ComfyPanel 顶部那一行）；老后端没这个接口时退回实例上的 chenyu_key_set */
  accountKeySet?: boolean
  /** 状态落定 / 地址自动更新后通知外层刷新机器列表 */
  onChanged?: () => void | Promise<void>
  /** 「改地址」入口（ComfyUI 一直起不来时用） */
  onEditAddress?: () => void
  /** 打磨 12：把真实状态告诉外层卡片（「在线」徽标要跟着变） */
  onCloudState?: (state: ChenyuCloudState) => void
}) {
  const ask = useAsk()
  const toast = useToast()
  const [info, setInfo] = useState<CloudInfo | null>(null)
  const [runningTasks, setRunningTasks] = useState(0)
  const [loading, setLoading] = useState(false)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState(false)
  const [phase, setPhase] = useState<Phase>('')
  const [phaseCode, setPhaseCode] = useState<number | null>(null)
  const [comfyErr, setComfyErr] = useState('')
  const [addrNote, setAddrNote] = useState('')
  const [startedAt, setStartedAt] = useState(0)
  const [endedAt, setEndedAt] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const [softNote, setSoftNote] = useState('')
  const [notice, setNotice] = useState('')
  const [idle, setIdle] = useState<IdleInfo | null>(null)
  const [idleErr, setIdleErr] = useState('')
  const [idleBusy, setIdleBusy] = useState(false)
  const [activity, setActivity] = useState<CloudOut['activity'] | null>(null)
  const [readyAt, setReadyAt] = useState(0)
  const infoRef = useRef<CloudInfo | null>(null)
  const idleRef = useRef<IdleInfo | null>(null)
  const refreshRef = useRef<((quiet?: boolean) => Promise<CloudInfo | null>) | null>(null)
  idleRef.current = idle
  const cloudStateRef = useRef(onCloudState)
  cloudStateRef.current = onCloudState
  const alive = useRef(true)
  const runId = useRef(0)
  const hasKey = Boolean(accountKeySet ?? instance.chenyu_key_set)
  const active = ACTIVE.includes(phase)
  const cloudId = instance.cloud_instance_id || info?.instance_uuid || ''

  /* 状态变了告诉外层卡片 */
  useEffect(() => {
    infoRef.current = info
    cloudStateRef.current?.(info ? { running: info.running, stopped: info.stopped, text: plainStatus(info.status_text) } : null)
  }, [info])

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      runId.current += 1
    }
  }, [])

  /* 过程进行中每秒刷新一次「已等多久」；云机运行中每 30 秒刷新一次「多久后自动关机」 */
  const running = Boolean(info?.running)
  useEffect(() => {
    if (!active && !running) return
    const t = window.setInterval(() => setNow(Date.now()), active ? 1000 : 30000)
    return () => window.clearInterval(t)
  }, [active, running])

  /* 运行中、设置开着：每 2 分钟悄悄再查一次（只查状态，不花钱），「多久后自动关机」才不会越放越旧 */
  useEffect(() => {
    if (!running || active || !hasKey) return
    const t = window.setInterval(() => { void refreshRef.current?.(true) }, 120000)
    return () => window.clearInterval(t)
  }, [running, active, hasKey])

  function absorb(out: CloudOut) {
    if (out.idle_close) setIdle(out.idle_close)
    if (out.activity) setActivity(out.activity)
    setSoftNote(out.stale ? (out.notice || '晨羽智云这会儿响应慢，下面是上次查到的状态') : '')
  }

  const refresh = useCallback(async (quiet = false): Promise<CloudInfo | null> => {
    setLoading(true)
    if (!quiet) setErr('')
    try {
      let out: CloudOut
      try {
        out = await get<CloudOut>(`/comfy/instances/${instance.id}/chenyu`)
      } catch (first) {
        /* 打磨 12：晨羽智云偶发超时（列表正常、单台查询 400「接口超时」），等 2 秒自动再查一次 */
        if (!isTransient(errText(first, ''))) throw first
        await sleep(2000)
        if (!alive.current) return null
        out = await get<CloudOut>(`/comfy/instances/${instance.id}/chenyu`)
      }
      if (!alive.current) return null
      setInfo(out.cloud)
      setRunningTasks(out.running_tasks || 0)
      setErr('')
      absorb(out)
      if (out.address_changed) {
        setAddrNote(`云机地址变了，已自动换成新地址：${out.address_changed.new}`)
        toast.ok('云机地址变了，已自动换成新地址')
        void onChanged?.()
      }
      return out.cloud
    } catch (error) {
      if (!alive.current) return null
      const why = errText(error, '查询云机状态失败')
      if (isTransient(why) && (quiet || infoRef.current)) {
        /* 网络慢：不报红，保留上次的状态；开关机过程中的轮询下一轮会接着查 */
        setSoftNote(infoRef.current
          ? '晨羽智云这会儿响应慢，下面是上次查到的状态；过一会儿点「刷新」再看'
          : '晨羽智云这会儿响应慢，还没查到状态；过一会儿点「刷新」再看')
      } else {
        setErr(`查不到云机状态：${why}`)
      }
      return null
    } finally {
      if (alive.current) setLoading(false)
    }
  }, [instance.id, onChanged, toast])
  refreshRef.current = refresh

  /* 填过 Key 的：打开设置时自动查一次（只查状态，不花钱） */
  const autoDone = useRef(false)
  useEffect(() => {
    if (hasKey && !autoDone.current) {
      autoDone.current = true
      void refresh(true)
    }
  }, [hasKey, refresh])

  /* q1126k：一键关机后，刚发了关机指令的这台跟到「已关机」；别的卡片顺手刷新一次状态（只查，不花钱）。
     begin / waitStop 是函数声明，这里可以直接用；每次渲染都换成最新的，监听只挂一次 */
  const powerRef = useRef<(stopped: string[]) => void>(() => {})
  powerRef.current = (stopped) => {
    if (!hasKey || !alive.current) return
    if (stopped.includes(instance.id)) {
      setErr('')
      setNotice('')
      const token = begin('stop_sent')
      /* q1126u：台数多时十几张卡片会同一瞬间去查晨羽智云，容易超时；每张错开 0–1.5 秒 */
      void sleep(CLOUD_POLL_MS + Math.round(Math.random() * 1500)).then(() => waitStop(token))
    } else if (!active) {
      void sleep(Math.round(Math.random() * 1500)).then(() => {
        if (alive.current) void refresh(true)
      })
    }
  }
  useEffect(() => {
    const onPower = (event: Event) => {
      const stopped = (event as CustomEvent<{ stopped?: string[] }>).detail?.stopped || []
      powerRef.current(stopped)
    }
    window.addEventListener(POWER_EVENT, onPower)
    return () => window.removeEventListener(POWER_EVENT, onPower)
  }, [])

  function finish(next: Phase) {
    setPhase(next)
    setEndedAt(Date.now())
  }

  /* 第 2 步：等平台把云机开起来 */
  async function waitBoot(token: number) {
    const deadline = Date.now() + CLOUD_WAIT_MS
    while (alive.current && token === runId.current) {
      const next = await refresh(true)
      if (token !== runId.current) return
      if (next?.running) {
        void onChanged?.()
        return waitComfy(token)
      }
      if (next && !next.stopped) {
        setPhase('booting')
        setPhaseCode(next.status_code)
      }
      if (Date.now() >= deadline) {
        finish('cloud_timeout')
        return
      }
      await sleep(CLOUD_POLL_MS)
    }
  }

  /* 第 4 步：云机运行后等 ComfyUI 能连上（用现有的「测试连接」接口） */
  async function waitComfy(token: number) {
    setPhase('comfy')
    const deadline = Date.now() + COMFY_WAIT_MS
    while (alive.current && token === runId.current) {
      try {
        const out = await post<{ ok: boolean; error?: string }>(`/comfy/instances/${instance.id}/test`, {})
        if (token !== runId.current) return
        if (out.ok) {
          finish('ready')
          setReadyAt(Date.now())
          setComfyErr('')
          void ensureIdle(true)
          toast.ok(`「${instance.name}」ComfyUI 已就绪，可以出片`)
          void onChanged?.()
          return
        }
        setComfyErr(out.error || '')
      } catch (error) {
        setComfyErr(errText(error, ''))
      }
      if (Date.now() >= deadline) {
        finish('comfy_timeout')
        return
      }
      await sleep(COMFY_POLL_MS)
    }
  }

  async function waitStop(token: number) {
    const deadline = Date.now() + CLOUD_WAIT_MS
    while (alive.current && token === runId.current) {
      const next = await refresh(true)
      if (token !== runId.current) return
      if (next?.stopped) {
        finish('stopped')
        void onChanged?.()
        return
      }
      if (next && !next.running) setPhase('stopping')
      if (Date.now() >= deadline) {
        finish('stop_timeout')
        return
      }
      await sleep(CLOUD_POLL_MS)
    }
  }

  function begin(first: Phase) {
    runId.current += 1
    setPhase(first)
    setPhaseCode(null)
    setComfyErr('')
    setStartedAt(Date.now())
    setEndedAt(0)
    setNow(Date.now())
    return runId.current
  }

  /* 「继续等」：从卡住的那一步接着轮询，已等时间继续累计 */
  function keepWaiting() {
    runId.current += 1
    const token = runId.current
    setEndedAt(0)
    setNow(Date.now())
    if (phase === 'cloud_timeout') {
      setPhase('booting')
      void waitBoot(token)
    } else if (phase === 'comfy_timeout') {
      void waitComfy(token)
    } else if (phase === 'stop_timeout') {
      setPhase('stopping')
      void waitStop(token)
    }
  }

  async function start() {
    const yes = await ask.confirm({
      title: `开机「${instance.name}」？`,
      body: `开机后开始按秒计费（显卡 ${gpuText(info)}），出完片记得关机。开好后会给它设「空闲 ${IDLE_MINUTES} 分钟自动关机」，忘了关也不会一直扣钱。开机后 ComfyUI 还要一两分钟才能接任务，地址变了会自动换成新的。`,
      okText: '开机（开始计费）',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    setErr('')
    try {
      const out = await post<CloudOut>(`/comfy/instances/${instance.id}/chenyu/startup`, {})
      setInfo(out.cloud)
      setRunningTasks(out.running_tasks || 0)
      absorb(out)
      setNotice(out.notice || '')
      if (out.idle_close_result?.ok) setIdle({ minutes: out.idle_close_result.minutes, set_at: new Date().toISOString(), by: 'shotfilm' })
      if (out.address_changed) {
        setAddrNote(`云机地址变了，已自动换成新地址：${out.address_changed.new}`)
        toast.ok('云机地址变了，已自动换成新地址')
      }
      const token = begin('sent')
      if (out.noop) toast.ok('云机已经在运行中，检查 ComfyUI…')
      if (out.cloud.running) {
        void onChanged?.()
        void waitComfy(token)
      } else {
        void sleep(CLOUD_POLL_MS).then(() => waitBoot(token))
      }
    } catch (error) {
      /* 开机失败的原因留在卡片上，不只弹一下就没了 */
      const why = errText(error, '开机失败')
      setErr(why.startsWith('开机没成功') ? why : `开机没成功：${why}`)
      setNotice('')
      toast.err(why)
    } finally {
      setBusy(false)
    }
  }

  async function stop() {
    /* 先查一次，拿到最新的「在跑任务数」 */
    const latest = await get<CloudOut>(`/comfy/instances/${instance.id}/chenyu`).catch(() => null)
    if (latest) {
      setInfo(latest.cloud)
      setRunningTasks(latest.running_tasks || 0)
    }
    const current = latest?.cloud || info
    const tasks = latest?.running_tasks ?? runningTasks
    const yes = await ask.confirm({
      title: `关机「${instance.name}」？`,
      body: tasks > 0
        ? `现在还有 ${tasks} 个 ComfyUI 任务在排队或运行，关机会把它们中断（要重新生成）。关机后停止计费。`
        : `关机后停止计费，下次出片前再开机。${current ? `（当前：${current.status_text}）` : ''}`,
      okText: '关机',
      danger: tasks > 0,
    })
    if (!yes) return
    setBusy(true)
    setErr('')
    try {
      const out = await post<CloudOut>(`/comfy/instances/${instance.id}/chenyu/shutdown`, {})
      setInfo(out.cloud)
      setRunningTasks(out.running_tasks || 0)
      absorb(out)
      setNotice(out.notice || '')
      const token = begin('stop_sent')
      if (out.cloud.stopped) {
        finish('stopped')
        if (out.noop) toast.ok('云机已经关机了')
      } else {
        if (!out.noop) toast.ok('已发送关机指令')
        void sleep(CLOUD_POLL_MS).then(() => waitStop(token))
      }
    } catch (error) {
      const why = errText(error, '关机失败')
      setErr(`关机没成功：${why}`)
      toast.err(why)
    } finally {
      setBusy(false)
    }
  }

  /* 设「空闲 30 分钟自动关机、不销毁」：不花钱。auto = 开机走到「可以出片」时自动设（已确认设过就跳过） */
  async function ensureIdle(auto = false) {
    if (!cloudId || idleBusy) return
    if (auto && idleRef.current) return
    setIdleBusy(true)
    setIdleErr('')
    try {
      await post(`/comfy/cloud/chenyu/instances/${cloudId}/idle-close`, {})
      if (!alive.current) return
      setIdle({ minutes: IDLE_MINUTES, set_at: new Date().toISOString(), by: 'shotfilm' })
      if (!auto) toast.ok(`已设好：空闲 ${IDLE_MINUTES} 分钟自动关机`)
    } catch (error) {
      if (alive.current) setIdleErr(`没设上：${errText(error, '稍后再试')}。出完片记得手动关机`)
    } finally {
      if (alive.current) setIdleBusy(false)
    }
  }

  const reason = !hasKey ? '先在上面「晨羽智云账号」填 API Key' : !info ? '先点「刷新」查到云机状态' : ''
  const locked = busy || active
  const tone = info?.running ? 'ok' : info?.stopped ? 'warn' : ''
  const booting = phase in BOOT_INDEX
  const steps = booting ? BOOT_STEPS : STOP_STEPS
  const index = (booting ? BOOT_INDEX[phase] : STOP_INDEX[phase]) ?? -1
  const timedOut = phase === 'cloud_timeout' || phase === 'comfy_timeout' || phase === 'stop_timeout'
  const elapsed = startedAt ? waited((endedAt || now) - startedAt) : ''

  function stepTitle(i: number) {
    return booting && i === 1 && phase === 'booting' && phaseCode !== null ? `平台状态码 ${phaseCode}` : undefined
  }

  /* 运行中：已开机多久、多久后自动关机（按最后一次出片 / 开好的时间估；平台按显卡空闲计时，以平台为准） */
  /* 平台的开机时间只在 2 天内才信（看不出是开机时间还是创建时间时就不显示） */
  const rawBoot = epochMs(info?.start_time)
  const bootMs = rawBoot && now - rawBoot >= 0 && now - rawBoot < 48 * 3600 * 1000 ? rawBoot : 0
  const lastActive = Math.max(
    activity?.last_active_at ? Date.parse(activity.last_active_at) || 0 : 0,
    readyAt,
    bootMs,
  )
  /* 只有知道这台最近有没有在出片（新后端给 activity，或刚在这里开好）才估剩余时间；老后端不给就不估，免得把正在出片的说成空闲 */
  const knowsActivity = Boolean(activity) || readyAt > 0
  const idleLeft = idle && lastActive && knowsActivity ? idle.minutes * 60000 - (now - lastActive) : null
  const startErrFix = err.startsWith('开机没成功') ? startFix(err) : ''

  return (
    <div className="sh-set-cloud" style={{ display: 'grid', gap: 6, marginTop: 8, paddingTop: 8, borderTop: '1px dashed rgba(255,255,255,.12)' }}>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <span className="sh-set-muted">晨羽智云：</span>
        <b className={tone ? `sh-set-tone ${tone}` : undefined} title={info?.status_code != null ? `平台状态码 ${info.status_code}` : undefined}>
          {loading && !info ? '查询中…' : info ? plainStatus(info.status_text) : hasKey ? '未查询' : '未填 Key'}
        </b>
        {info ? <span className="sh-set-muted">{gpuText(info)}</span> : null}
        {info?.running && bootMs ? <span className="sh-set-muted" title="按平台给的开机时间算，一直在计费">· 已开机 {span(now - bootMs)}</span> : null}
        <span style={{ flex: 1 }} />
        <button type="button" className="sh-set-btn xs" disabled={!hasKey || loading}
          title={hasKey ? '向晨羽智云查真实状态（不花钱）' : '先填 API Key'} onClick={() => void refresh()}>
          {loading ? '查询中…' : '刷新'}
        </button>
        {/* p12ui1：知道状态时只露一个按钮（关着只给「开机」、开着只给「关机」），免得灰掉的另一个单独掉到下一行 */}
        {info?.running ? null : <button type="button" className="sh-set-btn xs primary"
          disabled={Boolean(reason) || locked || Boolean(info?.running) || info?.status_code === 21}
          title={reason || (locked ? '正在处理上一步，稍等' : info?.status_code === 21 ? '平台正在处理这台云机，稍等片刻再点' : '开机（会开始计费）')} onClick={() => void start()}>
          开机
        </button>}
        {info?.stopped ? null : <button type="button" className="sh-set-btn xs"
          disabled={Boolean(reason) || locked || Boolean(info?.stopped) || info?.status_code === 21}
          title={reason || (locked ? '正在处理上一步，稍等' : info?.status_code === 21 ? '平台正在处理这台云机，稍等片刻再点' : '关机（停止计费）')} onClick={() => void stop()}>
          关机
        </button>}
      </div>
      {reason ? <small className="sh-set-muted">开机 / 关机不可用：{reason}</small> : null}
      {/* q1126z：平台状态码 21（平台正在处理这台）时开机 / 关机都灰着，原因原来只在悬停提示里 */}
      {!reason && !locked && info?.status_code === 21 ? <small className="sh-set-muted">平台正在处理这台云机（开机或关机进行中），开机 / 关机先灰着；稍等片刻点「刷新」再看</small> : null}

      {phase ? (
        <div className="sh-set-cloud-steps" style={{ display: 'grid', gap: 3, fontSize: 12 }}>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            {steps.map((label, i) => {
              const done = i < index
              const current = i === index
              const mark = done ? '✓' : current ? (timedOut ? '!' : '●') : '○'
              return (
                <span key={label} title={stepTitle(i)} className={done ? 'sh-set-tone ok' : current ? (timedOut ? 'sh-set-tone warn' : 'sh-set-tone accent') : 'sh-set-muted'}>
                  {mark} {label}
                </span>
              )
            })}
          </div>
          {elapsed ? <small className="sh-set-muted">{active ? `已等 ${elapsed}` : `用时 ${elapsed}`}</small> : null}
          {phase === 'comfy' && comfyErr ? <small className="sh-set-muted">ComfyUI 还没响应：{comfyErr}</small> : null}
        </div>
      ) : null}

      {phase === 'cloud_timeout' ? (
        <div className="sh-set-note warn">
          <div>等了 {elapsed}，平台上云机还没变成「运行中」（现在：{plainStatus(info?.status_text)}）。可能平台在排队分配显卡，或者开机没成功。</div>
          <div className="fix">可以继续等，或者去晨羽智云控制台看看这台云机。</div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <button type="button" className="sh-set-btn xs" onClick={keepWaiting}>继续等</button>
          </div>
        </div>
      ) : null}
      {phase === 'comfy_timeout' ? (
        <div className="sh-set-note warn">
          <div>云机已运行，但等了 5 分钟 ComfyUI 还连不上{comfyErr ? `（${comfyErr}）` : ''}。可能原因：</div>
          <div className="fix">① 镜像里没装 ComfyUI；② ComfyUI 没设开机自启（要进云机手动启动）；③ 地址选错了（不是 ComfyUI 的网页地址）。</div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <button type="button" className="sh-set-btn xs" onClick={keepWaiting}>继续等</button>
            {onEditAddress ? <button type="button" className="sh-set-btn xs" onClick={onEditAddress}>改地址</button> : null}
          </div>
        </div>
      ) : null}
      {phase === 'stop_timeout' ? (
        <div className="sh-set-note warn">
          <div>等了 {elapsed}，平台上云机还没变成「已关机」（现在：{plainStatus(info?.status_text)}）。关机没完成会继续计费。</div>
          <div className="fix">可以继续等，或者去晨羽智云控制台确认。</div>
          <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
            <button type="button" className="sh-set-btn xs" onClick={keepWaiting}>继续等</button>
          </div>
        </div>
      ) : null}

      {info?.running && !active ? (
        activity?.busy ? (
          <small className="sh-set-muted">正在出片（{activity.busy} 段），出完后空闲 {idle?.minutes || IDLE_MINUTES} 分钟才会自动关机</small>
        ) : idle && idleLeft !== null ? (
          <small className={idleLeft > 0 ? 'sh-set-muted' : 'sh-set-tone warn'}
            title="平台按显卡空闲时间计时，这里按最后一次出片的时间估算，以平台为准">
            {idleLeft > 0
              ? `没在出片：约 ${span(idleLeft)}后自动关机（${clock(lastActive + idle.minutes * 60000)} 左右）；想马上停止计费就点「关机」`
              : `已经空闲超过 ${idle.minutes} 分钟，平台应该很快自动关机；还没关的话点「关机」`}
          </small>
        ) : (
          <div className="sh-set-note">
            <div>{idle ? `已设空闲 ${idle.minutes} 分钟自动关机：不出片 ${idle.minutes} 分钟后平台会自动关机` : `没法确认这台设了「空闲 ${IDLE_MINUTES} 分钟自动关机」（平台不告诉我们），不出片时也会一直计费。`}</div>
            {!idle ? (
              <div style={{ display: 'flex', gap: 6, marginTop: 4, alignItems: 'center', flexWrap: 'wrap' }}>
                <button type="button" className="sh-set-btn xs" disabled={!cloudId || idleBusy}
                  title={!cloudId ? '还没查到这台在晨羽智云上的编号，先点「刷新」' : '只改平台上的设置，不花钱'}
                  onClick={() => void ensureIdle(false)}>
                  {idleBusy ? '设置中…' : `设成空闲 ${IDLE_MINUTES} 分钟自动关机`}
                </button>
                <small className="sh-set-muted">不花钱；出完片手动「关机」最省</small>
              </div>
            ) : null}
            {idleErr ? <div className="fix">{idleErr}</div> : null}
          </div>
        )
      ) : null}

      {addrNote ? <div className="sh-set-note ok">{addrNote}</div> : null}
      {notice ? <div className="sh-set-note ok">{notice}</div> : null}
      {softNote && !err ? <small className="sh-set-tone warn">{softNote}</small> : null}
      {err ? (
        <div className="sh-set-note bad">
          <div>{err}</div>
          {startErrFix ? (
            <>
              <div className="fix">怎么办：{startErrFix}</div>
              <div style={{ display: 'flex', gap: 6, marginTop: 4 }}>
                <a className="sh-set-btn xs" href={CONSOLE_URL} target="_blank" rel="noreferrer">去晨羽智云控制台</a>
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
