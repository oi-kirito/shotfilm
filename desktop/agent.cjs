const { setTimeout: delay } = require('node:timers/promises')

function normalizeApiBase(value) {
  const base = String(value || '').trim().replace(/\/+$/, '')
  if (!base) return ''
  return base.endsWith('/api/v1') ? base : `${base}/api/v1`
}

async function probeInstance(instance) {
  const base = String(instance?.base_url || '').trim().replace(/\/+$/, '')
  if (!base) return { online: false, queue_length: 0 }
  const signal =
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(3500)
      : undefined
  try {
    const stats = await fetch(`${base}/system_stats`, { signal })
    if (!stats.ok) return { online: false, queue_length: 0 }
    let queueLength = 0
    const queue = await fetch(`${base}/queue`, { signal })
    if (queue.ok) {
      const data = await queue.json()
      queueLength =
        (Array.isArray(data?.queue_running) ? data.queue_running.length : 0) +
        (Array.isArray(data?.queue_pending) ? data.queue_pending.length : 0)
    }
    return { online: true, queue_length: queueLength }
  } catch {
    return { online: false, queue_length: 0 }
  }
}

function comfyHistoryError(item) {
  if (String(item?.status?.status_str || '').toLowerCase() !== 'error') return ''
  const messages = Array.isArray(item?.status?.messages) ? item.status.messages : []
  const failure = messages
    .slice()
    .reverse()
    .find((message) => Array.isArray(message) && message[0] === 'execution_error')
  return String(failure?.[1]?.exception_message || 'ComfyUI 执行失败')
}

function setPromptInput(prompt, path, value) {
  const parts = String(path || '').split('.')
  if (parts.length < 3 || parts[1] !== 'inputs' || !prompt?.[parts[0]]) return
  const inputs = prompt[parts[0]].inputs || {}
  inputs[parts.slice(2).join('.')] = value
  prompt[parts[0]].inputs = inputs
}

async function uploadReferenceMedia(base, job) {
  const prompt = job.prompt_json
  for (const item of Array.isArray(job.reference_uploads) ? job.reference_uploads : []) {
    const kind =
      item.kind === 'audio'
        ? '参考音频'
        : item.kind === 'video'
          ? '源视频'
          : '参考图'
    const response = await fetch(item.url)
    if (!response.ok) throw new Error(`${kind}下载失败：${response.status}`)
    const blob = await response.blob()
    const form = new FormData()
    form.append('image', blob, item.filename || 'shotfilm-ref.png')
    form.append('overwrite', 'true')
    form.append('type', 'input')
    const uploaded = await fetch(`${base}/upload/image`, {
      method: 'POST',
      body: form,
    })
    if (!uploaded.ok) throw new Error(`${kind}上传失败：${await uploaded.text()}`)
    const data = await uploaded.json()
    const name = String(data?.name || item.filename || 'shotfilm-ref.png')
    const subfolder = String(data?.subfolder || '').replace(/^\/+|\/+$/g, '')
    setPromptInput(prompt, item.path, subfolder ? `${subfolder}/${name}` : name)
  }
}

class ComfyAgent {
  constructor(log = () => {}) {
    this.log = log
    this.session = { apiBase: '', token: '' }
    this.running = false
    this.stopping = false
    this.inflight = null
    this.agentId = `desktop-${process.pid}`
    this.instances = []
    this.timer = null
    this.wakeLoop = null
  }

  setSession(session) {
    this.session = {
      apiBase: normalizeApiBase(session?.apiBase || ''),
      token: String(session?.token || ''),
    }
    this._wake()
  }

  start() {
    if (this.running) return
    this.running = true
    this.stopping = false
    this._loop().catch((error) => this.log(`代理停止：${error.message}`))
  }

  async stop() {
    this.stopping = true
    this._wake()
    if (this.inflight) {
      await this._failJob(this.inflight, 'ShotFilm 桌面端已关闭，本机 ComfyUI 任务已中断')
    }
    this.running = false
  }

  _wake() {
    const wake = this.wakeLoop
    this.wakeLoop = null
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    wake?.()
  }

  async _headers(json = false) {
    const headers = { Authorization: `Bearer ${this.session.token}` }
    if (json) headers['Content-Type'] = 'application/json'
    return headers
  }

  async _fetch(path, options = {}) {
    if (!this.session.apiBase || !this.session.token) throw new Error('桌面会话尚未连接')
    const isForm = typeof FormData !== 'undefined' && options.body instanceof FormData
    const response = await fetch(`${this.session.apiBase}${path}`, {
      ...options,
      headers: { ...(await this._headers(Boolean(options.body) && !isForm)), ...(options.headers || {}) },
    })
    if (!response.ok) {
      const text = await response.text()
      let message = text
      try {
        message = JSON.parse(text)?.detail || text
      } catch {}
      throw new Error(message || `请求失败 ${response.status}`)
    }
    return response
  }

  async _heartbeat() {
    const response = await this._fetch('/comfy/instances')
    const items = (await response.json()).items || []
    this.instances = items.filter(
      (item) => item.enabled && ['local', 'lan'].includes(item.scope),
    )
    const probes = await Promise.all(
      this.instances.map(async (instance) => ({
        instance,
        ...(await probeInstance(instance)),
      })),
    )
    await this._fetch('/comfy/agent/heartbeat', {
      method: 'POST',
      body: JSON.stringify({
        agent_id: this.agentId,
        instances: probes.map(({ instance, online, queue_length }) => ({
          id: instance.id,
          online,
          queue_length,
        })),
      }),
    })
  }

  async _claim() {
    if (!this.instances.length) return null
    const response = await this._fetch('/comfy/agent/claim', {
      method: 'POST',
      body: JSON.stringify({
        agent_id: this.agentId,
        instance_ids: this.instances.map((instance) => instance.id),
      }),
    })
    return (await response.json()).job || null
  }

  async _renewJobLease(job) {
    try {
      await this._fetch(`/comfy/agent/jobs/${job.id}/heartbeat`, {
        method: 'POST',
        body: JSON.stringify({ agent_id: this.agentId, instance_ids: [] }),
      })
    } catch (error) {
      this.log(`ComfyUI 任务续租失败 ${job.id.slice(0, 8)}：${error.message}`)
    }
  }

  async _tick() {
    if (!this.session.apiBase || !this.session.token) return
    await this._heartbeat()
    const job = await this._claim()
    if (job) await this._execute(job)
  }

  async _loop() {
    while (!this.stopping) {
      try {
        await this._tick()
      } catch (error) {
        if (this.session.token) this.log(`ComfyUI 代理：${error.message}`)
      }
      if (this.stopping) break
      await new Promise((resolve) => {
        this.wakeLoop = resolve
        this.timer = setTimeout(() => {
          this.timer = null
          this.wakeLoop = null
          resolve()
        }, 2500)
      })
    }
    this.running = false
  }

  async _execute(job) {
    this.inflight = job
    const base = String(job.instance?.base_url || '').replace(/\/+$/, '')
    if (!base) {
      await this._failJob(job, 'ComfyUI 实例地址为空')
      this.inflight = null
      return
    }
    try {
      this.log(`领取 ComfyUI 任务 ${job.id.slice(0, 8)}`)
      await uploadReferenceMedia(base, job)
      const submitted = await fetch(`${base}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: job.prompt_json,
          client_id: `${this.agentId}-${Date.now()}`,
        }),
      })
      if (!submitted.ok) throw new Error(`ComfyUI 提交失败：${await submitted.text()}`)
      const promptId = (await submitted.json()).prompt_id
      if (!promptId) throw new Error('ComfyUI 没有返回 prompt_id')

      let media = null
      for (let attempt = 0; attempt < 600 && !this.stopping; attempt += 1) {
        await this._renewJobLease(job)
        await delay(2000)
        const historyResponse = await fetch(`${base}/history/${promptId}`)
        if (!historyResponse.ok) continue
        const history = await historyResponse.json()
        const item = history?.[promptId]
        if (!item) continue
        const executionError = comfyHistoryError(item)
        if (executionError) throw new Error(executionError)
        const outputs = item.outputs || {}
        for (const output of Object.values(outputs)) {
          const rows = output?.images || output?.gifs || output?.videos
          if (Array.isArray(rows) && rows.length) {
            media = rows[0]
            break
          }
        }
        if (media) break
        if (item.status?.completed || item.status?.status_str === 'success') {
          throw new Error('ComfyUI 已完成，但没有返回结果文件')
        }
      }
      if (!media) throw new Error('ComfyUI 生成超时或没有结果文件')
      const fileResponse = await fetch(
        `${base}/view?filename=${encodeURIComponent(media.filename || '')}` +
          `&subfolder=${encodeURIComponent(media.subfolder || '')}` +
          `&type=${encodeURIComponent(media.type || 'output')}`,
      )
      if (!fileResponse.ok) throw new Error('ComfyUI 结果下载失败')
      const blob = await fileResponse.blob()
      const form = new FormData()
      form.append('file', blob, media.filename || `comfy-${job.id}.png`)
      form.append('output_type', job.output_type || 'image')
      await this._fetch(`/comfy/agent/jobs/${job.id}/result`, {
        method: 'POST',
        body: form,
        headers: {},
      })
      this.log(`ComfyUI 任务完成 ${job.id.slice(0, 8)}`)
    } catch (error) {
      await this._failJob(job, error.message)
    } finally {
      this.inflight = null
    }
  }

  async _failJob(job, message) {
    if (!job?.id || !this.session.token) return
    try {
      await this._fetch(`/comfy/agent/jobs/${job.id}/fail`, {
        method: 'POST',
        body: JSON.stringify({ error: String(message).slice(0, 4000) }),
      })
      this.log(`ComfyUI 任务失败 ${job.id.slice(0, 8)}：${message}`)
    } catch {}
  }
}

module.exports = {
  ComfyAgent,
  comfyHistoryError,
  probeInstance,
  uploadReferenceMedia,
}
