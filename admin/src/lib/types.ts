export type ListOut<T> = { items: T[]; total?: number; count?: number }

export type AdminUser = {
  id: string
  email: string
  nickname: string | null
  avatar_url: string | null
  plan: string
  plan_label: string
  plan_expires_at: string | null
  is_admin: boolean
  is_active: boolean
  login_provider: string
  created_at: string | null
}

export type AdminStats = {
  users: { total: number; active: number; new_24h: number }
  content: {
    assets: number
    images: number
    videos: number
    projects: number
    conversations: number
    messages: number
  }
  tasks: {
    total: number
    last_24h: number
    by_status: Record<string, number>
    by_domain: Record<string, number>
  }
  runtime: Record<string, unknown>
}

export type TaskRow = {
  id: string
  domain: string
  task_type: string
  status: string
  progress: number
  stage: string | null
  error: string | null
  result: Record<string, unknown> | null
  asset_ids: string[]
  payload: Record<string, unknown> | null
  created_at: string | null
  finished_at: string | null
  worker_name?: string | null
  attempts?: number
  poll_count?: number
}

export type ModelItem = {
  id?: string
  scene?: string
  name: string
  provider: string
  provider_key: string
  model_name: string
  model_str: string
  upstream_model?: string
  /** 仅后台 /admin/models 下发，用户端目录没有 */
  sort_order?: number
  is_default: boolean
  enabled: boolean
  capabilities: Record<string, unknown>
  access: Record<string, unknown>
  specs: Record<string, unknown>
  price_multiplier: number
}

export type ProviderRow = {
  key: string
  name: string
  base_url: string
  protocol: string
  enabled: boolean
  has_key: boolean
}

export type ModelsOverview = {
  providers: ProviderRow[]
  scenes: Array<{ key: string; models: ModelItem[] }>
}

export type CmsRow = {
  id: string
  outlet_key: string
  title: string
  subtitle: string | null
  image_url: string | null
  prompt: string | null
  style_key: string | null
  icon: string | null
  tags: string[]
  payload: Record<string, unknown>
  sort_order: number
  enabled: boolean
  is_recommended: boolean
}

export type CmsListOut = {
  total: number
  known_outlets: Array<{ key: string; label: string }>
  items: CmsRow[]
}

export type SettingItem = {
  key: string
  label: string
  type: 'text' | 'number' | 'boolean'
  value: unknown
  /** 代码 / .env 层面的默认值；改回它就等于清除覆盖 */
  default?: unknown
  overridden: boolean
}

export type SettingsOut = {
  groups: Array<{ group: string; items: SettingItem[] }>
  overlay_keys: string[]
}

export type RuntimeOut = {
  runtime: Record<string, unknown>
  config: Record<string, unknown>
}

export type UserOverview = {
  user: AdminUser
  assets: Array<Record<string, unknown>>
  tasks: TaskRow[]
  projects: Array<Record<string, unknown>>
}

export const SCENES = [
  { key: 'text_generation', label: '文本生成' },
  { key: 'image_generation', label: '图像生成' },
  { key: 'video_generation', label: '视频生成' },
  { key: 'audio_generation', label: '语音合成' },
]

export const PLANS = [
  { key: 'free', label: '免费' },
  { key: 'vip', label: 'VIP' },
  { key: 'svip', label: 'SVIP' },
  { key: 'ssvip', label: 'SSVIP' },
]

export const TASK_STATUS: Record<string, string> = {
  pending: '排队中',
  leased: '准备中',
  running: '运行中',
  awaiting_poll: '等模型返回',
  requeued: '继续处理中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
}

/** 任务类别（task_runs.domain） */
export const DOMAIN_LABEL: Record<string, string> = {
  chat: '对话',
  image: '图片',
  video: '视频',
  audio: '音频',
  comic: '漫剧',
  canvas: '画布',
  comfyui: 'ComfyUI',
}

/**
 * 任务类型 → 中文名。和用户端 frontend/src/lib/taskLabels.ts 同一套叫法（素材出图 / 出片 / 片段…），
 * 后台列表里仍会在下面小字显示原始类型名，方便对日志。
 */
export const TASK_TYPE_LABEL: Record<string, string> = {
  analyze_script: '剧本分析',
  extract_assets: '素材出图',
  generate_storyboard: '生成分镜',
  generate_clip_prompt: '生成片段提示词',
  render_fragment: '出片',
  render_episode: '整集出片',
  auto_episode: '整集生成',
  synthesize_voice: '配音',
  precompile_h3: '准备英文稿',
  junction_verify: '衔接核验',
  character_check: '人物一致性检查',
  export_episode: '整集导出',
  episode_export: '整集导出',
  compose: '视频合成',
  canvas_node: '画布节点',
  generate: '生成',
}

export function taskTypeLabel(type: string | null | undefined): string {
  const key = String(type || '')
  return TASK_TYPE_LABEL[key] || key || '—'
}

export function statusTone(s: string): string {
  if (s === 'succeeded') return 'ok'
  if (s === 'failed') return 'err'
  if (s === 'canceled') return ''
  if (s === 'pending' || s === 'requeued') return 'warn'
  /* q1126u：进行中统一紫色（和主站一样）；青色留给后台自己的按钮、标签等强调色 */
  return 'violet'
}
