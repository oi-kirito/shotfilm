import { useCallback, useEffect, useRef, useState } from 'react'
import { api, del, get, patch, post } from '../lib/api'
import { comfyAddress } from '../lib/comfyAddress'
import { RefreshCw, ScanLine } from 'lucide-react'
import { useAsk, useToast } from '../lib/store'
import ChipSelect from './ChipSelect'
import { IconClose, IconEdit, IconPlus, IconUpload } from './Icons'

type Instance = {
  id: string
  name: string
  scope: 'local' | 'lan' | 'remote'
  base_url: string
  enabled: boolean
  status: string
  queue_length: number
  tags: string[]
  /** 地址是 *.chenyu.cn 的云机（11-25 打磨 7） */
  chenyu?: boolean
  /** 晨羽智云 API Key 填没填（Key 本身后端永远不回） */
  chenyu_key_set?: boolean
}

/** 晨羽智云云机真实状态（后端只回安全字段） */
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
}
type CloudOut = { ok: boolean; cloud: CloudInfo; running_tasks: number; noop?: boolean }
type CloudState = { loading?: boolean; info?: CloudInfo; err?: string; runningTasks?: number; polling?: boolean }

/** 开机 / 关机后轮询：每 5 秒一次，最多 24 次（约 2 分钟），状态变了就停 */
const CLOUD_POLL_MS = 5000
const CLOUD_POLL_MAX = 24

function gpuText(info?: CloudInfo) {
  if (!info?.gpu_name) return '显卡未知'
  return info.gpu_nums && info.gpu_nums > 1 ? `${info.gpu_name} × ${info.gpu_nums}` : info.gpu_name
}

type Workflow = {
  id: string
  name: string
  field_map: Record<string, unknown>
  detected_fields: Record<string, unknown>
  output_type: string
  workflow_json?: Record<string, { class_type?: string; inputs?: Record<string, unknown> }>
}

/** 采样步数：映射了 steps 的工作流才显示。value = 设置里固定的步数，fallback = 工作流自带的步数 */
function workflowSteps(workflow: Workflow): { value: number | null; fallback: number | null } | null {
  const spec = workflow.field_map?.steps as { path?: string; value?: unknown } | undefined
  if (!spec || typeof spec !== 'object' || !spec.path) return null
  const [nodeId, , key] = String(spec.path).split('.')
  const raw = workflow.workflow_json?.[nodeId]?.inputs?.[key]
  return {
    value: typeof spec.value === 'number' ? spec.value : null,
    fallback: typeof raw === 'number' ? raw : null,
  }
}

type DiscoveredWorkflow = {
  path: string
  name: string
  format: 'api' | 'ui' | 'unknown'
  output_type: string
  importable?: boolean
  error?: string
}

type ScanResult = { items?: DiscoveredWorkflow[]; error?: string }

const SCOPE_LABEL: Record<Instance['scope'], string> = {
  local: '本机',
  lan: '局域网',
  remote: '远程',
}

const SCOPE_HINT: Record<Instance['scope'], string> = {
  local: 'http://127.0.0.1:8188',
  lan: 'http://192.168.1.100:8188',
  remote: 'https://comfy.example.com',
}

/**
 * ComfyUI 机器与工作流管理。
 * workflowsOnly：设置弹窗里机器列表已经由「服务与模型 → ComfyUI」统一管理，这里只显示工作流部分。
 * onChanged：导入 / 删除工作流后通知外层刷新数量和「当前使用」。
 */
/** 接口报错翻成中文；ComfyUI 机器连不上时说清楚可能是云机关机或换了地址 */
function comfyErrText(error: unknown): string {
  const msg = String((error as Error)?.message || error || '').trim()
  if (/后端/.test(msg)) return msg
  if (/timeout|timed out|超时/i.test(msg)) return 'ComfyUI 机器响应超时：云机可能还在启动，等一会儿再试'
  if (/refused|connect|getaddrinfo|name or service|unreachable|\b50[234]\b/i.test(msg)) {
    return 'ComfyUI 机器连不上：确认云机已开机；地址变了（例如 gz15 变成 gz14）到「服务与模型 → ComfyUI」点「改地址」'
  }
  if (/[\u4e00-\u9fa5]/.test(msg)) return msg
  return msg ? `操作失败：${msg.slice(0, 120)}` : '操作失败，请稍后重试'
}

function scanFailure(error: unknown, address: string) {
  const message = String((error as Error)?.message || '')
  if (/后端/.test(message)) return message
  if (/\b40[13]\b|unauthorized|forbidden/i.test(message)) return '没有读取权限，请检查 ComfyUI 访问权限。'
  if (/\b404\b/.test(message)) return '未找到工作流目录。请核对地址，在 ComfyUI 中保存工作流后重试。'
  const { kind } = comfyAddress(address)
  if (kind === '本机') return '请确认本机 ComfyUI 已启动、端口正确，并在 ComfyUI 中保存工作流。'
  if (kind === '局域网') return '请核对局域网 IP 和端口，确认另一台电脑已允许局域网访问。'
  return comfyErrText(error)
}

export default function ComfySettings({ workflowsOnly = false, machines, scanRequest, onChanged }: {
  workflowsOnly?: boolean
  machines?: Instance[]
  scanRequest?: Instance
  onChanged?: () => void
} = {}) {
  const toast = useToast()
  const ask = useAsk()
  const [ownInstances, setInstances] = useState<Instance[]>([])
  const instances = machines ?? ownInstances
  const managed = machines !== undefined
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [addOpen, setAddOpen] = useState(false)
  const [editingId, setEditingId] = useState('')
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'local' | 'lan' | 'remote'>('local')
  const [baseUrl, setBaseUrl] = useState(SCOPE_HINT.local)
  const [tags, setTags] = useState('')
  const [busy, setBusy] = useState(false)
  const [testingId, setTestingId] = useState('')
  const [target, setTarget] = useState<Instance>()
  const source = target && instances.find(item => item.id === target.id && item.base_url === target.base_url)
  const [response, setResponse] = useState<ScanResult & { target: Instance }>()
  const scan: ScanResult = response && response.target === target ? response : {}
  const [imported, setImported] = useState<Record<string, string>>({})
  const scanPanel = useRef<HTMLDivElement>(null)
  const scanning = Boolean(source && !scan.items && !scan.error)
  const [importingPath, setImportingPath] = useState('')
  /* 导入 JSON 进行中：防止连点同一个文件导入两份 */
  const [importingFile, setImportingFile] = useState(false)
  /* 读取配置失败的原因：列表为空时在列表位置显示「读取失败 · 重试」，不只弹一次提示 */
  const [loadErr, setLoadErr] = useState('')
  const [reloading, setReloading] = useState(false)
  /* 晨羽智云：每台云机的真实状态、Key 输入草稿、正在开/关机的实例 */
  const [cloud, setCloud] = useState<Record<string, CloudState>>({})
  const [keyDraft, setKeyDraft] = useState<Record<string, string>>({})
  const [cloudBusy, setCloudBusy] = useState('')
  const cloudPollRef = useRef<Record<string, number>>({})
  const cloudAliveRef = useRef(true)
  useEffect(() => {
    cloudAliveRef.current = true
    const timers = cloudPollRef.current
    return () => {
      cloudAliveRef.current = false
      Object.values(timers).forEach((timer) => window.clearTimeout(timer))
    }
  }, [])

  const refreshCloud = useCallback(async (id: string, quiet = false): Promise<CloudInfo | null> => {
    setCloud((prev) => ({ ...prev, [id]: { ...prev[id], loading: true, err: quiet ? prev[id]?.err : '' } }))
    try {
      const out = await get<CloudOut>(`/comfy/instances/${id}/chenyu`)
      if (!cloudAliveRef.current) return null
      setCloud((prev) => ({ ...prev, [id]: { ...prev[id], loading: false, info: out.cloud, runningTasks: out.running_tasks, err: '' } }))
      return out.cloud
    } catch (error) {
      if (!cloudAliveRef.current) return null
      const why = String((error as Error)?.message || '查询云机状态失败')
      setCloud((prev) => ({ ...prev, [id]: { ...prev[id], loading: false, err: why } }))
      return null
    }
  }, [])

  function pollCloud(id: string, fromCode: number | null, left = CLOUD_POLL_MAX) {
    window.clearTimeout(cloudPollRef.current[id])
    setCloud((prev) => ({ ...prev, [id]: { ...prev[id], polling: true } }))
    cloudPollRef.current[id] = window.setTimeout(async () => {
      if (!cloudAliveRef.current) return
      const info = await refreshCloud(id, true)
      /* 「关机中」还会再变成「已关机」，所以只在落到运行中 / 已关机时才算稳定 */
      const settled = info && info.status_code !== fromCode && (info.running || info.stopped)
      if (settled || left <= 1) {
        setCloud((prev) => ({ ...prev, [id]: { ...prev[id], polling: false } }))
        if (!settled) toast.warn('云机状态还没变过来，稍后点「刷新」再看')
        else void load()
        return
      }
      pollCloud(id, fromCode, left - 1)
    }, CLOUD_POLL_MS)
  }

  async function saveCloudKey(instance: Instance) {
    const raw = (keyDraft[instance.id] || '').trim()
    if (!raw) return
    setCloudBusy(instance.id)
    try {
      await post(`/comfy/instances/${instance.id}/chenyu-key`, { api_key: raw })
      setKeyDraft((prev) => ({ ...prev, [instance.id]: '' }))
      toast.ok('晨羽智云 API Key 已保存')
      await load()
      void refreshCloud(instance.id)
    } catch (error) {
      toast.err(String((error as Error)?.message || '保存失败'))
    } finally {
      setCloudBusy('')
    }
  }

  async function startCloud(instance: Instance) {
    const state = cloud[instance.id]
    const yes = await ask.confirm({
      title: `开机「${instance.name}」？`,
      body: `开机后开始按秒计费（显卡 ${gpuText(state?.info)}），出完片记得关机；已设空闲 30 分钟自动关机。开机后 ComfyUI 还要一两分钟才能接任务。`,
      okText: '开机（开始计费）',
      danger: true,
    })
    if (!yes) return
    setCloudBusy(instance.id)
    try {
      const out = await post<CloudOut>(`/comfy/instances/${instance.id}/chenyu/startup`, {})
      setCloud((prev) => ({ ...prev, [instance.id]: { ...prev[instance.id], info: out.cloud, runningTasks: out.running_tasks, err: '' } }))
      if (out.noop) toast.ok('云机已经在运行中')
      else {
        toast.ok('已发送开机指令，正在等云机开起来…')
        pollCloud(instance.id, out.cloud.running ? null : state?.info?.status_code ?? null)
      }
    } catch (error) {
      toast.err(String((error as Error)?.message || '开机失败'))
    } finally {
      setCloudBusy('')
    }
  }

  async function stopCloud(instance: Instance) {
    /* 先查一次，拿到最新的「在跑任务数」 */
    const latest = await get<CloudOut>(`/comfy/instances/${instance.id}/chenyu`).catch(() => null)
    if (latest) setCloud((prev) => ({ ...prev, [instance.id]: { ...prev[instance.id], info: latest.cloud, runningTasks: latest.running_tasks, err: '' } }))
    const info = latest?.cloud || cloud[instance.id]?.info
    const running = latest?.running_tasks ?? cloud[instance.id]?.runningTasks ?? 0
    const yes = await ask.confirm({
      title: `关机「${instance.name}」？`,
      body: running > 0
        ? `现在还有 ${running} 个 ComfyUI 任务在排队或运行，关机会把它们中断（要重新生成）。关机后停止计费。`
        : `关机后停止计费，下次出片前再开机。${info ? `（当前：${info.status_text}）` : ''}`,
      okText: '关机',
      danger: running > 0,
    })
    if (!yes) return
    setCloudBusy(instance.id)
    try {
      const out = await post<CloudOut>(`/comfy/instances/${instance.id}/chenyu/shutdown`, {})
      setCloud((prev) => ({ ...prev, [instance.id]: { ...prev[instance.id], info: out.cloud, runningTasks: out.running_tasks, err: '' } }))
      if (out.noop) toast.ok(out.cloud.stopped ? '云机已经关机了' : '云机正在关机')
      else {
        toast.ok('已发送关机指令')
        pollCloud(instance.id, out.cloud.stopped ? null : 2)
      }
    } catch (error) {
      toast.err(String((error as Error)?.message || '关机失败'))
    } finally {
      setCloudBusy('')
    }
  }

  function cloudBlock(instance: Instance) {
    const state = cloud[instance.id] || {}
    const info = state.info
    const hasKey = Boolean(instance.chenyu_key_set)
    const busy = cloudBusy === instance.id || Boolean(state.polling)
    const reason = !hasKey ? '先填晨羽智云 API Key' : !info ? '先点「刷新」查到云机状态' : ''
    return (
      <div className="sf-comfy-cloud" style={{ gridColumn: '1 / -1', display: 'grid', gap: 6, paddingTop: 8, borderTop: '1px dashed #e5e5df' }}>
        <div className="sf-flex" style={{ gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <span className="sf-hint" style={{ margin: 0 }}>晨羽智云：</span>
          <b>{state.loading && !info ? '查询中…' : info ? info.status_text : hasKey ? '未查询' : '未填 Key'}</b>
          {info ? <span className="sf-hint" style={{ margin: 0 }}>{gpuText(info)}{info.charging_type != null ? ` · 计费类型 ${info.charging_type}` : ''}</span> : null}
          {state.polling ? <span className="sf-hint" style={{ margin: 0 }}><span className="sf-spin" /> 等状态变化…</span> : null}
          <span style={{ flex: 1 }} />
          <button className="sf-btn xs" disabled={!hasKey || Boolean(state.loading)} onClick={() => void refreshCloud(instance.id)} title={hasKey ? '向晨羽智云查真实状态（不花钱）' : '先填 API Key'}>
            {state.loading ? <span className="sf-spin" /> : null}刷新
          </button>
          <button className="sf-btn xs primary" disabled={Boolean(reason) || busy || Boolean(info?.running) || info?.status_code === 21} onClick={() => void startCloud(instance)} title={reason || (info?.running ? '已经在运行' : '开机（会开始计费）')}>
            开机
          </button>
          <button className="sf-btn xs" disabled={Boolean(reason) || busy || Boolean(info?.stopped) || info?.status_code === 21} onClick={() => void stopCloud(instance)} title={reason || (info?.stopped ? '已经关机' : '关机（停止计费）')}>
            关机
          </button>
        </div>
        {reason ? <div className="sf-hint" style={{ margin: 0 }}>开机 / 关机不可用：{reason}</div> : null}
        {state.err ? <div className="sf-hint" style={{ margin: 0, color: '#c0392b' }}>{state.err}</div> : null}
        <div className="sf-flex" style={{ gap: 6, alignItems: 'center' }}>
          <input
            className="sf-input"
            type="password"
            autoComplete="new-password"
            style={{ flex: 1, minWidth: 0 }}
            value={keyDraft[instance.id] || ''}
            placeholder={hasKey ? '已填，重新填写可替换' : '晨羽智云 API Key（控制台 → 开放接口）'}
            onChange={(e) => setKeyDraft((prev) => ({ ...prev, [instance.id]: e.target.value }))}
            onKeyDown={(e) => { if (e.key === 'Enter') void saveCloudKey(instance) }}
          />
          <button className="sf-btn xs" disabled={!(keyDraft[instance.id] || '').trim() || cloudBusy === instance.id} onClick={() => void saveCloudKey(instance)}>
            保存 Key
          </button>
        </div>
      </div>
    )
  }

  function openComfyForm(next: 'local' | 'remote') {
    setEditingId('')
    setScope(next)
    setBaseUrl(next === 'remote' ? '' : SCOPE_HINT[next])
    setName('')
    setTags('')
    setAddOpen(true)
  }

  function editInstance(instance: Instance) {
    setEditingId(instance.id)
    setScope(instance.scope)
    setBaseUrl(instance.base_url)
    setName(instance.name)
    setTags((instance.tags || []).join(', '))
    setAddOpen(true)
  }

  function closeComfyForm() {
    setEditingId('')
    setAddOpen(false)
  }

  const load = useCallback(async () => {
    try {
      const [instanceOut, workflowOut] = await Promise.all([
        managed ? null : get<{ items: Instance[] }>('/comfy/instances'),
        get<{ items: Workflow[] }>('/comfy/workflows'),
      ])
      /* 后端重启中可能回空包：缺字段按空列表处理，不崩 */
      if (!managed) setInstances(Array.isArray(instanceOut?.items) ? instanceOut.items : [])
      setWorkflows(Array.isArray(workflowOut?.items) ? workflowOut.items : [])
      setLoadErr('')
    } catch (error) {
      const why = comfyErrText(error)
      setLoadErr(why)
      toast.err(`ComfyUI 配置读取失败：${why}`)
    }
  }, [managed, toast])
  /* 有 Key 的晨羽智云云机：列表加载后自动查一次真实状态（只查列表，不花钱） */
  const cloudAutoRef = useRef<Set<string>>(new Set())
  useEffect(() => {
    /* 打磨 12：只显示工作流时（设置弹窗里），云机卡片已经由 ChenyuCloudControls 查状态；
       这里再查一遍会让同一台云机同时发两次查询（晨羽智云偶发超时的诱因之一），而且结果根本不显示 */
    if (workflowsOnly) return
    instances.forEach((item) => {
      if (item.chenyu && item.chenyu_key_set && !cloudAutoRef.current.has(item.id)) {
        cloudAutoRef.current.add(item.id)
        void refreshCloud(item.id, true)
      }
    })
  }, [instances, refreshCloud, workflowsOnly])
  const reloadComfy = async () => {
    setReloading(true)
    try {
      await load()
    } finally {
      setReloading(false)
    }
  }
  const loadErrBox = (
    <div className="sf-hint sf-comfy-loaderr" role="status">
      <span>读取失败：{loadErr}</span>
      <button className="sf-btn xs" disabled={reloading} onClick={() => void reloadComfy()}>
        {reloading ? <span className="sf-spin" /> : null}
        {reloading ? '读取中…' : '重试'}
      </button>
    </div>
  )

  useEffect(() => {
    void load()
  }, [load])

  async function addInstance() {
    if (busy || !baseUrl.trim()) return
    let address = baseUrl.trim()
    let instanceName = name.trim()
    if (scope === 'remote') {
      try {
        const url = new URL(address)
        if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash || url.username || url.password) {
          throw new Error()
        }
        address = `${url.origin}${url.pathname.replace(/\/+$/, '')}`
        instanceName ||= url.host
      } catch {
        toast.err('请粘贴完整的 ComfyUI 地址，以 http:// 或 https:// 开头')
        return
      }
      if (instances.some((item) => item.id !== editingId && item.scope === 'remote' &&
        item.base_url.replace(/\/+$/, '') === address)) {
        toast.warn('这个 ComfyUI 地址已经添加')
        return
      }
    }
    if (!instanceName) return
    const updating = Boolean(editingId)
    setBusy(true)
    try {
      const payload = {
        name: instanceName,
        scope,
        base_url: address,
        enabled: instances.find((item) => item.id === editingId)?.enabled ?? true,
        tags: tags
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      }
      const out = editingId
        ? await patch<{ instance: Instance }>(
            `/comfy/instances/${editingId}`,
            payload,
          )
        : await post<{ instance: Instance }>('/comfy/instances', payload)
      closeComfyForm()
      setName('')
      setTags('')
      await load()
      if (scope === 'remote') {
        if (out.instance.status === 'online') {
          toast.ok(updating ? '远程 ComfyUI API 已更新' : '远程 ComfyUI API 已连接')
        } else {
          toast.warn(
            updating
              ? '地址已更新，但当前无法连接'
              : '远程 API 地址已保存，但当前无法连接',
          )
        }
      } else if (updating) {
        toast.ok('ComfyUI 实例已更新')
      }
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      setBusy(false)
    }
  }

  async function removeInstance(id: string) {
    try {
      await del(`/comfy/instances/${id}`)
      await load()
    } catch (error) {
      toast.err((error as Error).message)
    }
  }

  async function testInstance(id: string) {
    if (testingId) return
    setTestingId(id)
    try {
      const out = await post<{ ok: boolean; error?: string; version?: string }>(
        `/comfy/instances/${id}/test`,
      )
      if (out?.ok) {
        toast.ok(
          out.version
            ? `ComfyUI 已连接 · ${out.version}`
            : 'ComfyUI 已连接',
        )
      } else {
        toast.err(comfyErrText(out?.error || 'ComfyUI 当前不可用'))
      }
      await load()
    } catch (error) {
      toast.err(comfyErrText(error))
    } finally {
      setTestingId('')
    }
  }

  async function importWorkflow(file: File | null) {
    if (!file || importingFile) return
    setImportingFile(true)
    try {
      let workflow: Record<string, unknown>
      try {
        workflow = JSON.parse(await file.text()) as Record<string, unknown>
      } catch {
        toast.err(`「${file.name}」不是有效的 JSON 文件：请在 ComfyUI 里用「导出 (API)」重新导出后再导入`)
        return
      }
      const out = await post<{ workflow: Workflow; auto_detected: boolean }>(
        '/comfy/workflows',
        {
          name: file.name.replace(/\.json$/i, ''),
          workflow_json: workflow,
          field_map: {},
        },
      )
      toast.ok(
        out.auto_detected
          ? `已识别 ${Object.keys(out.workflow.detected_fields || {}).length} 个字段`
          : '工作流已导入',
      )
      await load()
      onChanged?.()
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      setImportingFile(false)
    }
  }

  async function removeWorkflow(workflow: Workflow) {
    const yes = await ask.confirm({
      title: `删除工作流「${workflow.name}」？`,
      body: '只会从 ShotFilm 的已导入列表里删除，不会删除 ComfyUI 本机保存的原文件。',
      danger: true,
    })
    if (!yes) return
    try {
      await del(`/comfy/workflows/${workflow.id}`)
      await load()
      onChanged?.()
      toast.ok('工作流已删除')
    } catch (error) {
      toast.err((error as Error).message)
    }
  }

  async function setWorkflowOption(
    workflow: Workflow,
    key: 'character_reference_mode' | 'prompt_optimizer',
    mode: string,
  ) {
    try {
      await patch(`/comfy/workflows/${workflow.id}`, {
        [key]: mode,
      })
      setWorkflows((rows) =>
        rows.map((row) =>
          row.id === workflow.id
            ? {
                ...row,
                field_map: {
                  ...row.field_map,
                  [key]: mode,
                },
              }
            : row,
        ),
      )
    } catch (error) {
      toast.err((error as Error).message)
    }
  }

  /* 采样步数：停止输入 0.7 秒自动保存（G8），失焦 / 回车立即保存，关掉弹窗时还没保存的补存一次。
     stepsSaved 记每个工作流最后一次（正在）保存的值，免得自动保存后失焦又重复提交一次 */
  const stepsSaved = useRef(new Map<string, number | null>())
  const stepsTimers = useRef(new Map<string, { timer: number; run: () => void }>())
  useEffect(() => {
    const timers = stepsTimers.current
    return () => {
      for (const { timer, run } of timers.values()) {
        window.clearTimeout(timer)
        run()
      }
      timers.clear()
    }
  }, [])
  function scheduleWorkflowSteps(workflow: Workflow, input: HTMLInputElement) {
    const prev = stepsTimers.current.get(workflow.id)
    if (prev) window.clearTimeout(prev.timer)
    /* 清空了输入框多半是要重打，不自动改回默认；失焦时才按「留空 = 用工作流自带」保存 */
    if (!input.value.trim()) {
      stepsTimers.current.delete(workflow.id)
      return
    }
    const run = () => {
      stepsTimers.current.delete(workflow.id)
      void setWorkflowSteps(workflow, input)
    }
    stepsTimers.current.set(workflow.id, { timer: window.setTimeout(run, 700), run })
  }
  function flushWorkflowSteps(workflow: Workflow, input: HTMLInputElement) {
    const prev = stepsTimers.current.get(workflow.id)
    if (prev) window.clearTimeout(prev.timer)
    stepsTimers.current.delete(workflow.id)
    void setWorkflowSteps(workflow, input)
  }

  /** 设置页改采样步数：留空 = 用工作流自带的步数 */
  async function setWorkflowSteps(workflow: Workflow, input: HTMLInputElement) {
    const steps = workflowSteps(workflow)
    if (!steps) return
    const saved = stepsSaved.current.has(workflow.id) ? stepsSaved.current.get(workflow.id) ?? null : steps.value
    const trimmed = input.value.trim()
    const next = trimmed ? Number(trimmed) : null
    /* 没保存成功时把输入框改回已保存的值，免得看着像改好了 */
    const revert = (to: number | null) => {
      if (input.isConnected) input.value = to == null ? '' : String(to)
    }
    if (next !== null && (!Number.isInteger(next) || next < 1 || next > 50)) {
      toast.err('采样步数要填 1–50 的整数，留空表示用工作流自带的步数')
      revert(saved)
      return
    }
    if (next === saved) return
    stepsSaved.current.set(workflow.id, next)
    try {
      const out = await patch<{ workflow: Workflow }>(`/comfy/workflows/${workflow.id}`, {
        fixed_values: { steps: next },
      })
      setWorkflows((rows) => rows.map((row) => (row.id === workflow.id ? { ...row, ...out.workflow } : row)))
      toast.ok(next === null ? `已改回工作流自带的 ${steps.fallback ?? ''} 步` : `采样步数已改为 ${next}，下次出片生效`)
    } catch (error) {
      stepsSaved.current.set(workflow.id, saved)
      revert(saved)
      toast.err(`采样步数没保存：${comfyErrText(error)}`)
    }
  }

  useEffect(() => {
    if (scanRequest) setTarget(scanRequest)
  }, [scanRequest])

  useEffect(() => {
    if (!target || !source?.id) return
    const controller = new AbortController()
    const { signal } = controller
    scanPanel.current?.scrollIntoView?.({ block: 'center' })
    void api<{ items: DiscoveredWorkflow[] }>('/comfy/workflows/discover', {
      query: { instance_id: source.id }, signal, retries: 0,
    }).then(out => {
      if (!signal.aborted) setResponse({ target, items: Array.isArray(out?.items) ? out.items : [] })
    }).catch(error => {
      if (!signal.aborted) setResponse({ target, error: scanFailure(error, target.base_url) })
    })
    return () => controller.abort()
  }, [target, source?.id])

  async function importDiscovered(item: DiscoveredWorkflow) {
    if (!source || !item.importable || importingPath) return
    setImportingPath(item.path)
    try {
      const out = await post<{ workflow: Workflow }>(
        '/comfy/workflows/discover/import',
        {
          instance_id: source.id,
          path: item.path,
        },
      )
      setImported(current => ({ ...current, [source.base_url + ':' + item.path]: out.workflow.id }))
      await load()
      onChanged?.()
      toast.ok(`已导入「${out.workflow.name}」`)
    } catch (error) {
      toast.err((error as Error).message)
    } finally {
      setImportingPath('')
    }
  }

  /* 图片、视频工作流放在一个列表里，每行标出类型（原来按类型筛选，默认只看图片，视频工作流像是丢了） */
  const visibleWorkflows = [...workflows].sort((a, b) => (a.output_type === b.output_type ? 0 : a.output_type === 'video' ? -1 : 1))

  return (
    <div className="sf-card sf-mb">
      {workflowsOnly ? null : (
      <>
      <div className="sf-row sf-between sf-mb">
        <div>
          <div className="sf-section-title" style={{ margin: 0 }}>ComfyUI</div>
          <div className="sf-hint">每台云机粘贴一次地址，兼容的云机会按队列负载接任务。</div>
        </div>
        <div className="sf-flex" style={{ gap: 6 }}>
          <button className="sf-btn sm" onClick={() => openComfyForm('local')}>
            <IconPlus size={13} />
            本机 / 局域网
          </button>
          <button className="sf-btn primary sm" onClick={() => openComfyForm('remote')}>
            <IconPlus size={13} />
            添加云机
          </button>
        </div>
      </div>

      {instances.length === 0 && loadErr ? loadErrBox : instances.length === 0 ? (
        <div className="sf-hint">
          远程 API 填地址即可由服务器直接执行；本机和局域网地址需要保持桌面端登录。
        </div>
      ) : (
        <div className="sf-comfy-list">
          {instances.map((instance) => {
            /* 晨羽智云云机查到真实状态且没在运行：不再显示 last_seen 的旧「在线」 */
            const cloudInfo = instance.chenyu ? cloud[instance.id]?.info : undefined
            const cloudDown = Boolean(cloudInfo && !cloudInfo.running)
            const online = instance.status === 'online' && !cloudDown
            return (
              <div key={instance.id} className="sf-comfy-row">
                <span className={`sf-status-dot${online ? ' online' : ''}`} />
                <div className="sf-comfy-main">
                  <div className="sf-comfy-name">
                    <b>{instance.name}</b>
                    <span className={`sf-comfy-state${online ? ' online' : ''}`}>
                      {cloudDown ? `云机${cloudInfo?.status_text}` : online ? '在线' : '离线'}
                    </span>
                  </div>
                  <span title={instance.base_url || '未填写地址'}>
                    {SCOPE_LABEL[instance.scope]} · {instance.base_url || '未填写地址'}
                  </span>
                </div>
                <span className="sf-comfy-queue">
                  {online ? `${instance.queue_length} 排队` : '未连接'}
                </span>
                <div className="sf-comfy-actions">
                  <button
                    className="sf-iconbtn"
                    onClick={() => editInstance(instance)}
                    title="编辑实例"
                  >
                    <IconEdit size={13} />
                  </button>
                  <button
                    className="sf-btn xs"
                    onClick={() => void testInstance(instance.id)}
                    disabled={Boolean(testingId)}
                  >
                    {testingId === instance.id ? <span className="sf-spin" /> : null}
                    测试
                  </button>
                  <button className="sf-iconbtn" onClick={() => void removeInstance(instance.id)} title="删除实例">
                    <IconClose size={13} />
                  </button>
                </div>
                {instance.chenyu ? cloudBlock(instance) : null}
              </div>
            )
          })}
        </div>
      )}

      {addOpen && (
        <div className="sf-comfy-form">
          {(scope !== 'remote' || editingId) && <div className="sf-field-row">
            <div className="sf-field">
              <label className="sf-label">名称</label>
              <input
                className="sf-input"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="本机 3060Ti"
              />
            </div>
            <div className="sf-field">
              <label className="sf-label">连接范围</label>
              <select
                className="sf-input"
                value={scope}
                onChange={(e) => {
                  const next = e.target.value as typeof scope
                  setScope(next)
                  setBaseUrl(next === 'remote' ? '' : SCOPE_HINT[next])
                }}
              >
                <option value="local">本机</option>
                <option value="lan">局域网</option>
                <option value="remote">远程 API</option>
              </select>
            </div>
          </div>}
          <div className="sf-field">
            <label className="sf-label" htmlFor="comfy-instance-url">{scope === 'remote' ? 'API 地址' : 'ComfyUI 地址'}</label>
              <input
                id="comfy-instance-url"
                className="sf-input"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder={SCOPE_HINT[scope]}
                spellCheck={false}
              />
            <div className="sf-hint">
              {scope === 'remote'
                ? '粘贴在浏览器里打开 ComfyUI 节点画布的地址。保存时会自动测试连接。'
                : '由当前登录的桌面端探测并执行，地址需要能从这台电脑访问。'}
            </div>
          </div>
          {(scope !== 'remote' || editingId) && <div className="sf-field">
            <label className="sf-label">兼容标签</label>
            <input
              className="sf-input"
              value={tags}
              onChange={(e) => setTags(e.target.value)}
              placeholder="sdxl, video（逗号分隔，选填）"
            />
          </div>}
          <div className="sf-row" style={{ justifyContent: 'flex-end' }}>
            <button className="sf-btn sm" onClick={closeComfyForm}>取消</button>
            <button
              className="sf-btn primary sm"
              onClick={() => void addInstance()}
              disabled={busy || (scope !== 'remote' && !name.trim()) || !baseUrl.trim()}
            >
              {editingId ? '保存修改' : scope === 'remote' ? '连接 API' : '保存实例'}
            </button>
          </div>
        </div>
      )}

      </>
      )}

      <div className="sf-comfy-workflows">
        <div className="sf-row sf-between">
          <span className="sf-label" style={{ margin: 0 }}>{workflowsOnly ? `已导入 ${workflows.length} 个` : 'API 工作流'}</span>
          <div className="sf-comfy-workflow-actions">
            <button
              type="button"
              className="sf-btn sm"
              aria-expanded={Boolean(source)}
              disabled={!instances.length || Boolean(importingPath)}
              title={instances.length ? '扫描 ComfyUI 已保存的工作流' : '先连接 ComfyUI 机器'}
              onClick={() => {
                const preferred = instances.find(item => item.enabled && item.status === 'online') || instances[0]
                setTarget(source ? undefined : { ...preferred })
              }}
            >
              <ScanLine size={14} />{source ? '收起扫描' : '扫描已保存'}
            </button>
            <label className={`sf-btn sm sf-upload-label${importingFile ? ' disabled' : ''}`} aria-disabled={importingFile || undefined}>
              {importingFile ? <span className="sf-spin" /> : <IconUpload size={13} />}
              {importingFile ? '导入中…' : '导入 JSON'}
              <input
                type="file"
                accept="application/json,.json"
                disabled={importingFile}
                onChange={(e) => {
                  const file = e.target.files?.[0] || null
                  /* 清空后同一个文件改完再选一次也能触发 */
                  e.target.value = ''
                  void importWorkflow(file)
                }}
              />
            </label>
          </div>
        </div>
        {source ? (
          <div className="sf-comfy-form" ref={scanPanel}>
            <div className="sf-comfy-source">
              <select
                className="sf-input"
                value={source.id}
                disabled={Boolean(importingPath)}
                onChange={event => {
                  const next = instances.find(item => item.id === event.target.value)
                  if (next) setTarget({ ...next })
                }}
                aria-label="选择 ComfyUI 实例"
              >
                {instances.map(instance => (
                  <option key={instance.id} value={instance.id}>
                    {instance.name} · {instance.status === 'online' ? '在线' : '离线'} · {instance.base_url}
                  </option>
                ))}
              </select>
              <button type="button" className="sf-btn sm" disabled={scanning || Boolean(importingPath)}
                onClick={() => setTarget({ ...source })}>
                <RefreshCw size={13} />重新扫描
              </button>
            </div>
            <div className={`sf-hint sf-scan-status${scan.error ? ' error' : ''}`} role="status">
              {scanning ? <><span className="sf-spin" />正在扫描已保存的工作流…</>
                : scan.error ? `扫描失败，${scan.error}`
                : scan.items?.length ? `共 ${scan.items.length} 个 · ${scan.items.filter(item => item.importable).length} 个兼容`
                : '没有找到已保存的工作流。在 ComfyUI 中保存后重新扫描，或直接导入 API 格式 JSON。'}
            </div>
            {scan.items?.length ? (
              <div className="sf-discovered-list">
                {scan.items.map(item => {
                  const id = imported[source.base_url + ':' + item.path]
                  const done = id && workflows.some(workflow => workflow.id === id)
                  const sameName = workflows.some(workflow => workflow.name === item.name)
                  return (
                    <div key={item.path} className="sf-workflow-row">
                      <div>
                        <b title={item.name}>{item.name}</b>
                        <span className="sf-scan-path" title={item.path}>
                          {item.importable ? (item.output_type === 'video' ? '视频 · ' : '图片 · ') : ''}
                          {item.path}
                        </span>
                        {item.error ? <span className="sf-scan-error">{item.error}</span> : null}
                      </div>
                      {!item.importable ? <span className="sf-scan-unavailable">{item.format === 'ui' ? 'UI 不兼容' : '无法识别'}</span>
                        : done ? <span className="sf-scan-done">已导入</span>
                        : <button type="button" className="sf-btn xs" disabled={Boolean(importingPath)}
                          title={sameName ? '已有同名工作流，导入会保留两份' : undefined}
                          onClick={() => void importDiscovered(item)}>
                          {importingPath === item.path ? '导入中…' : sameName ? '另存一份' : '导入'}
                        </button>}
                    </div>
                  )
                })}
              </div>
            ) : null}
          </div>
        ) : null}
        {visibleWorkflows.length === 0 && loadErr ? loadErrBox : visibleWorkflows.length === 0 ? (
          source ? null : <div className="sf-hint">
            {instances.length ? '扫描机器上已保存的工作流，或直接导入 API 格式 JSON。' : '先连接机器，或直接导入 ComfyUI 的 API 格式 JSON。'}
          </div>
        ) : (
          visibleWorkflows.map((workflow) => (
            <div key={workflow.id} className="sf-workflow-row">
              <div>
                <b>{workflow.name}</b>
                <span>
                  {
                    Object.keys(workflow.field_map || {}).filter(
                      (key) => !['character_reference_mode', 'prompt_optimizer'].includes(key),
                    ).length
                  }{' '}
                  个自动识别的字段（提示词、种子等） · {workflow.output_type === 'video' ? '视频' : workflow.output_type === 'image' ? '图片' : workflow.output_type === 'audio' ? '音频' : workflow.output_type || '未知类型'}
                </span>
                {/* q1126z：「提示词优化」下拉只在不是「文本改写」时才冒出来，原来只在悬停提示里说原因，新手看不懂为什么多了它、该选哪个 */}
                {(() => {
                  const optimizer = String(workflow.field_map?.prompt_optimizer || 'text_api')
                  if (optimizer === 'text_api' || !Object.values(workflow.workflow_json || {}).some((node) =>
                    node.class_type?.startsWith('MiniMaxH3'),
                  )) return null
                  /* 带首帧的工作流菜单里没有「直接提交工作台稿」，老数据存的就是它时靠下面 placeholder 显示中文，不露出 workbench */
                  const optNow = optimizer === 'workbench'
                    ? '「直接提交工作台稿」：出片时把工作台里的中文稿原样交给 ComfyUI'
                    : optimizer === 'local_vision'
                      ? '「本地看图」：出片时在 ComfyUI 机器上看参考图再改写（只支持能直连的远程地址）'
                      : `「${optimizer}」（旧设置）`
                  return (
                    <span className="sf-workflow-opt-note">
                      为什么多了「提示词优化」：这个工作流现在设成了{optNow}，官方英文稿不会用上。没有特别原因就选「文本改写（推荐）」，选好后这个下拉会自动收起。
                    </span>
                  )
                })()}
              </div>
              {workflow.output_type === 'video' ? (
                <ChipSelect
                  label="角色参考"
                  value={
                    workflow.field_map?.character_reference_mode === 'sheet'
                      ? 'sheet'
                      : 'bust'
                  }
                  options={[
                    { value: 'bust', label: '正面头像' },
                    { value: 'sheet', label: '完整多视图' },
                  ]}
                  title="正面头像会从每个角色的设定图取正面特写，减少重复出镜。完整多视图保留服装和体态。两种方式都支持多人同框。"
                  onChange={(value) =>
                    void setWorkflowOption(workflow, 'character_reference_mode', value)
                  }
                  align="right"
                />
              ) : null}
              {/* 11-24：「提示词优化」默认不显示（用户：多余）。官方模式只在「文本改写」下生效，选别的会悄悄退回中文结构稿；
                  只有老工作流已经存了别的值时才显示出来，方便改回去。 */}
              {Object.values(workflow.workflow_json || {}).some((node) =>
                node.class_type?.startsWith('MiniMaxH3'),
              ) && (workflow.field_map?.prompt_optimizer || 'text_api') !== 'text_api' ? (
                <ChipSelect
                  label="提示词优化"
                  value={String(workflow.field_map?.prompt_optimizer || 'text_api')}
                  options={[
                    { value: 'text_api', label: '文本改写（推荐）' },
                    { value: 'local_vision', label: '本地看图' },
                    ...(workflow.detected_fields?.first_frame || workflow.field_map?.first_frame
                      ? []
                      : [{ value: 'workbench', label: '直接提交工作台稿' }]),
                  ]}
                  placeholder={workflow.field_map?.prompt_optimizer === 'workbench' ? '直接提交工作台稿' : undefined}
                  title="当前不是「文本改写」：官方模式英文稿不会生效。改回「文本改写」后这个选项会自动隐藏。"
                  onChange={(value) => void setWorkflowOption(workflow, 'prompt_optimizer', value)}
                  align="right"
                />
              ) : null}
              {(() => {
                const steps = workflowSteps(workflow)
                if (!steps) return null
                return (
                  <label
                    className="sf-workflow-steps"
                    title={`出片时用的采样步数（1–50，停止输入 0.7 秒自动保存）；留空 = 工作流自带的 ${steps.fallback ?? '默认'} 步`}
                  >
                    <span>采样步数</span>
                    <input
                      key={workflow.id}
                      type="number"
                      min={1}
                      max={50}
                      defaultValue={steps.value ?? ''}
                      placeholder={steps.fallback != null ? String(steps.fallback) : ''}
                      onChange={(e) => scheduleWorkflowSteps(workflow, e.currentTarget)}
                      onBlur={(e) => flushWorkflowSteps(workflow, e.currentTarget)}
                      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
                    />
                  </label>
                )
              })()}
              <button
                className="sf-iconbtn"
                title="删除已导入工作流"
                onClick={() => void removeWorkflow(workflow)}
              >
                <IconClose size={13} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  )
}
