/* 与后端 app/api/_ser.py + app/services/model_catalog.py 严格对齐 */

/* ---------- 通用包装 ---------- */
export type ListOut<T> = { items: T[]; total?: number; count?: number }
export type One<T, K extends string> = { [P in K]: T }

/* ---------- 用户 ---------- */
export type User = {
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

export type TokenOut = {
  access_token: string
  token_type: string
  expires_in: number
  user: User
}

export type ApiKey = {
  id: string
  name: string
  key_prefix: string
  last_used_at: string | null
  created_at: string | null
}

export type NewApiKey = { id: string; name: string; key_prefix: string; api_key: string }

/* ---------- 素材 ---------- */
export type Asset = {
  id: string
  type: 'image' | 'video' | 'audio' | string
  url: string | null
  cdn_url: string | null
  thumbnail_url: string | null
  width: number | null
  height: number | null
  duration_sec: number | null
  file_size_bytes: number | null
  mime_type: string | null
  source_model: string | null
  source_model_label: string | null
  source_prompt: string | null
  source_params?: Record<string, unknown> | null
  title: string | null
  /** 展示用标题（「第 2 集 · 片段 1」），后端按片段 / 集号补出；没有时用 title */
  display_title?: string | null
  is_favorited: boolean
  task_id: string | null
  conversation_id: string | null
  project_id: string | null
  created_at: string | null
}

export type AssetStats = {
  by_type: Record<string, number>
  total: number
  favorited: number
}

/* ---------- 会话 / 消息 ---------- */
export type Conversation = {
  id: string
  scene: string
  title: string
  model_str: string | null
  params: Record<string, unknown>
  message_count: number | null
  cover_url: string | null
  last_message: string | null
  created_at: string | null
  updated_at: string | null
}

/* 一条消息的内容段：文字 + 图片/视频附件，后端按 content_json 存 */
export type MessagePart = {
  type: 'text' | 'image' | 'video' | string
  text?: string
  url?: string
  asset_id?: string | null
  title?: string | null
  width?: number | null
  height?: number | null
  duration_sec?: number | null
}

/* 发消息时带的附件（先走 /assets/upload 拿到 url 再发） */
export type Attachment = {
  type: 'image' | 'video'
  url: string
  asset_id?: string | null
  title?: string | null
  width?: number | null
  height?: number | null
  duration_sec?: number | null
}

export type Message = {
  id: string
  conversation_id: string
  role: 'user' | 'assistant' | 'system' | string
  content: string
  content_json: MessagePart[] | null
  task_id: string | null
  ref_asset_ids: string[]
  created_at: string | null
}

/* ---------- 任务 ---------- */
export type TaskStatus =
  | 'pending'
  | 'leased'
  | 'running'
  | 'awaiting_poll'
  | 'requeued'
  | 'succeeded'
  | 'failed'
  | 'canceled'

export type Task = {
  id: string
  domain: string
  task_type: string
  status: TaskStatus | string
  progress: number
  stage: string | null
  error: string | null
  result: Record<string, unknown> | null
  asset_ids: string[]
  payload: Record<string, unknown> | null
  created_at: string | null
  started_at: string | null
  finished_at: string | null
}

export type TaskEvent = {
  event: string
  message: string | null
  created_at: string | null
}

/* ---------- 画布 ---------- */
export type CanvasNodeType =
  | 'text'
  | 'asset'
  | 'image_generation'
  | 'video_generation'

export type CanvasMedia = {
  id: string
  type: string
  url: string | null
  title: string | null
}

export type CanvasNodeData = {
  text?: string
  asset_id?: string
  media_type?: string
  url?: string | null
  title?: string | null
  prompt?: string
  model_str?: string
  ratio?: string
  size?: string
  count?: number
  duration?: number
  resolution?: string
  image_role?: string
  generate_audio?: boolean
  conversation_id?: string
  task_id?: string
  task_status?: string
  task_progress?: number
  task_error?: string
  results?: CanvasMedia[]
}

export type CanvasNode = {
  id: string
  type: CanvasNodeType
  x: number
  y: number
  data: CanvasNodeData
}

export type CanvasEdge = {
  id: string
  source: string
  target: string
}

export type CanvasViewport = { x: number; y: number; zoom: number }

export type CanvasDocument = {
  id: string | null
  title: string
  nodes: CanvasNode[]
  edges: CanvasEdge[]
  viewport: CanvasViewport
  created_at: string | null
  updated_at: string | null
}

/* ---------- 模型 ---------- */
export type ModelItem = {
  name: string
  provider: string
  provider_key: string
  model_name: string
  model_str: string
  is_default: boolean
  /** 场景内实际胜出的那条（不选模型时的兜底）。多条 is_default 时只有它为真。 */
  is_winner?: boolean
  capabilities: {
    model_alias?: string
    display_name?: string
    input_formats?: string[]
    output_formats?: string[]
    [k: string]: unknown
  }
  access: {
    allowed?: boolean
    required_tier?: string | null
    locked_specs?: string[]
    [k: string]: unknown
  }
  specs: Record<string, string[] | number[]>
  price_multiplier: number
}

export type ModelsOut = {
  tier_names: Record<string, string>
  models: ModelItem[]
  plan: string
  plan_label: string
  scene: string
  scene_label: string
}

export type SceneInfo = { key: string; label: string }

export type ProviderInfo = {
  key: string
  name: string
  base_url: string
  protocol: string
  enabled: boolean
  has_key: boolean
  sort_order?: number
  /** 演示还是真打上游：auto 跟随全局 / on 演示素材 / off 真实上游 */
  mock_mode?: 'auto' | 'on' | 'off'
  /** 默认渠道（启用 + 已配密钥 + 排序最前）。多条渠道是各走各的，不是「只有这条在用」 */
  active?: boolean
}

/** 渠道连通性检测结果（真连一次上游） */
export type ProviderTestResult = {
  ok: boolean
  provider_key?: string
  base_url?: string
  has_key?: boolean
  count?: number
  error?: string
  hint?: string
  status?: number
  tried?: string[]
  suggest_base_url?: string
  items?: { id: string; owned_by?: string | null }[]
}

/** GET /models/upstream —— 当前生效的上游状态（不含密钥） */
export type ArkUpstream = {
  base_url?: string
  mock?: boolean
  has_key?: boolean
  enabled?: boolean
  source?: 'channel' | 'env'
  provider_key?: string | null
  global_mock?: boolean
  mock_source?: 'channel' | 'global' | 'explicit'
  /** 没打上游的真实原因，后端已经写成一句人话 */
  offline_reason?: string
  /** 怎么改回真实上游 */
  offline_fix?: string
}

/* ---------- 漫剧项目 ---------- */
export type ComicCard = {
  episode_count: number
  asset_total: number
  asset_ready: number
  /** 只统计缺图的素材，有旧图但待更新的不计入。 */
  asset_image_missing?: number
  voice_total: number
  voice_ready: number
  fragment_total: number
  fragment_ready: number
  /** 缺少可用提示词的片段数，包含已有稿但过期的片段。 */
  clip_prompt_missing?: number
  clip_prompt_stale?: number
  progress: number
  stage: string
}

/** 音色（后端 VOICE_LIBRARY） */
export type Voice = {
  key: string
  name: string
  gender: 'female' | 'male' | 'neutral' | string
  desc: string
  sample: string
  /** 试听样音的本地地址（内置 mp3，不走上游合成） */
  sample_url?: string
  /** 随清单提供的试听时长；缺失时播放后再从媒体元数据读取 */
  duration_sec?: number
  /** 所属分类，可多选；决定选择器里的页签 */
  tags?: string[]
  /** 卡片头像用的字形（没有真人肖像素材，用渐变底 + emoji 代替） */
  emoji?: string
  /** 头像渐变主色 */
  accent?: string
}

export type VoicesOut = { items: Voice[]; default: string; groups?: string[] }

export type Project = {
  id: string
  type: string
  /* 制作风格（3d / realistic）与分镜档位（10 / 15 秒）：决定用哪套提示词模板 */
  prod_style: string
  shot_tier: number
  title: string
  description: string | null
  status: string
  cover_url: string | null
  config: Record<string, unknown>
  comic_card: ComicCard | null
  created_at: string | null
  updated_at: string | null
}

export type ProjectCaseMedia = {
  id: string
  kind: 'image' | 'video' | 'audio' | 'file' | string
  url: string
  thumbnail_url: string | null
  title: string
  width: number | null
  height: number | null
  duration_sec: number | null
}

export type ProjectCaseSummary = {
  id: string
  title: string
  description: string
  cover_url: string
  preview_url: string
  duration_sec: number | null
  node_count: number
  edge_count: number
  asset_count: number
  image_count: number
  video_count: number
  audio_count: number
  media_count: number
  preview_media: ProjectCaseMedia[]
  source: 'local' | 'r2' | string
  manifest_url: string | null
  media_base_url: string | null
  size_bytes: number
  updated_at: string
}

export type ProjectCanvasNodeType =
  | 'asset'
  | 'episode'
  | 'clip'
  | 'fragment'
  | 'output'

export type ProjectCanvasNodeData = {
  name?: string
  kind?: string | null
  kind_label?: string
  episode_id?: string
  description?: string | null
  status?: string
  image_url?: string | null
  audio_url?: string | null
  audio_status?: string
  index?: number
  title?: string | null
  synopsis?: string | null
  clip_count?: number
  fragment_count?: number
  duration_sec?: number | null
  prompt?: string | null
  video_status?: string
  video_url?: string | null
  last_frame_url?: string | null
  asset_count?: number
  shot_no?: string | null
  body?: string | null
  video_prompt?: string | null
  frame_prompt?: string | null
  first_frame_url?: string | null
  poster_url?: string | null
}

export type ProjectCanvasNode = {
  id: string
  type: ProjectCanvasNodeType
  x: number
  y: number
  data: ProjectCanvasNodeData
}

export type ProjectCanvasEdge = {
  id: string
  source: string
  target: string
  kind: string
}

export type ProjectCanvas = {
  project: { id: string; title: string; description: string | null }
  nodes: ProjectCanvasNode[]
  edges: ProjectCanvasEdge[]
  viewport: CanvasViewport
  layout_saved: boolean
  updated_at: string | null
}

export type CanvasGraphNodeType =
  | 'prompt'
  | 'project_asset'
  | 'image_generation'
  | 'video_generation'
  | 'audio_generation'
  | 'comfyui'
  | 'output'
  | 'group'
  /** 11-24 照 SHUO：注释节点（说明、备注、待办），不连线、不生成 */
  | 'note'

export type CanvasGraphNodeData = {
  label?: string
  /** 注释节点：正文、字号、文字颜色、背景色（空 = 默认底色）、宽度 */
  note_text?: string
  note_font_size?: number
  note_color?: string
  note_bg?: string
  group_member_ids?: string[]
  /** 分组底色（空 = 默认） */
  group_color?: string
  /** 节点下方提示词框展开时的高度（拖动调整，空 = 自动） */
  composer_height?: number
  prompt?: string
  source_prompt?: string
  optimization_status?: 'original' | 'edited' | 'optimized'
  params?: Record<string, unknown>
  status?: string
  run_state?: {
    run_id?: string | null
    status?: string
    signature?: string | null
    result_version?: string | null
    task_id?: string | null
    asset_ids?: string[]
    error?: string | null
    blocking_reason?: string | null
    progress?: number
    stage?: string | null
    result_prompt?: string
    h3_execution_prompt?: string
    h3_workflow_id?: string
    started_at?: string | null
  }
  asset_id?: string
  asset_url?: string
  workflow_id?: string
  v2v_source_required?: boolean
  connection_pool?: 'local' | 'lan' | 'remote'
  scope?: 'local' | 'lan' | 'remote'
  execution_engine?: 'shotfilm' | 'comfyui'
  model_str?: string
  [key: string]: unknown
}

export type CanvasGraphNode = {
  id: string
  type: CanvasGraphNodeType
  position: { x: number; y: number }
  data: CanvasGraphNodeData
}

export type CanvasGraphEdge = {
  id: string
  source: string
  target: string
  voice_actor?: string | null
  source_handle?: string | null
  target_handle?: string | null
  role?:
    | 'reference'
    | 'first_frame'
    | 'tail_frame'
    | 'singing'
    | 'voice_reference'
    | 'source_video'
    | null
}

export type CanvasGraphDocument = {
  project: { id: string; title: string; description: string | null }
  retry_run?: CanvasRun | null
  nodes: CanvasGraphNode[]
  edges: CanvasGraphEdge[]
  viewport: CanvasViewport
  revision: number
  graph_saved: boolean
  updated_at: string | null
}

export type CanvasPreviewEntry = {
  node_id: string
  node_type: CanvasGraphNodeType
  signature: string
  action: 'reuse' | 'run' | 'pass'
  credits: number
  estimated_seconds: number
}

export type CanvasPreview = {
  target_node_id: string
  reference_warnings?: string[]
  sequential_supported?: boolean
  sequence_error?: string
  sequential?: boolean
  /** 批量生成时的全部目标（单个生成时只有一个；旧后端没有这个字段） */
  target_node_ids?: string[]
  entries: CanvasPreviewEntry[]
  reuse_count: number
  rerun_count: number
  blocked_count: number
  estimated_seconds: number
  estimated_credits: number
  local_tasks: number
  cloud_tasks: number
  signatures: Record<string, string>
}

export type CanvasRunNode = {
  id: string
  run_id: string
  node_id: string
  node_type: CanvasGraphNodeType
  status: string
  input_signature: string | null
  result_version: string | null
  task_id: string | null
  blocking_reason: string | null
  result: Record<string, unknown>
  asset_ids: string[]
  credits_estimated: number
  credits_spent: number
  error: string | null
}

export type CanvasRun = {
  id: string
  project_id: string
  canvas_revision: number
  target_node_id: string
  /** 批量生成时的全部目标（旧后端没有这个字段） */
  target_node_ids?: string[]
  mode: 'incremental' | 'all'
  status: string
  summary: CanvasPreview
  credits_estimated: number
  credits_spent: number
  error: string | null
  started_at: string | null
  finished_at: string | null
  created_at: string | null
  nodes: CanvasRunNode[]
}

export type CanvasAgentWorkflowShot = {
  label: string
  duration: number
  lyrics: string
  video_prompt: string
  audio_mode?: 'singing' | 'dialogue' | 'voiceover' | 'silent'
  scene_key?: string
  scene?: string
  scene_time?: string
  characters?: string[]
  speaker?: string
  dialogue?: string
  props?: string[]
  scene_change?: boolean
  continuity_notes?: string
  continuity_reference?: boolean
  image_prompt?: string
  reference_keys?: string[]
}

export type CanvasProductionAsset = {
  key: string
  label: string
  kind: 'character' | 'scene' | 'prop'
  image_prompt: string
}

export type CanvasAgentAction =
  | {
      type: 'write_script'
      idea: string
      episode_count?: number
      generate_assets?: boolean
    }
  | {
      type: 'create_workflow'
      name: string
        production_assets?: CanvasProductionAsset[]
      image_prompt: string
      video_prompt: string
      lyrics?: string
      music_style?: string
      shots?: CanvasAgentWorkflowShot[]
      params: {
        ratio?: string
        size?: string
        duration?: number
        resolution?: string
        model_str?: string
        generate_audio?: boolean
        [key: string]: unknown
      }
    }
  | { type: 'layout'; mode: 'compact' | 'wide' }
  | { type: 'connect_sequence'; node_ids: string[] }
  | { type: 'optimize_prompts'; node_ids: string[] }
  | {
      type: 'update_node'
      node_id: string
      data: Partial<Pick<CanvasGraphNodeData, 'prompt' | 'label' | 'model_str' | 'params'>>
    }
  | {
      type: 'replace_video_node'
      node_id: string
      name: string
      shots: CanvasAgentWorkflowShot[]
      params: {
        ratio?: string
        resolution?: string
        duration?: number
        generate_audio?: boolean
        music_style?: string
        [key: string]: unknown
      }
    }
  | { type: 'cancel_runs'; run_ids: string[] }
  | { type: 'delete_nodes'; node_ids: string[] }
  | {
      type: 'add_node'
      node_type: Exclude<CanvasGraphNodeType, 'project_asset' | 'group'>
      data?: Partial<
        Pick<
          CanvasGraphNodeData,
          | 'prompt'
          | 'label'
          | 'model_str'
          | 'params'
          | 'connection_pool'
          | 'workflow_id'
          | 'execution_engine'
        >
      >
    }
  | { type: 'generate'; target_node_id: string }
  | { type: 'select_node'; node_id: string }

export type CanvasAgentResponse = {
  reply: string
  actions: CanvasAgentAction[]
  mock: boolean
  skills_used?: string[]
  revision: number
}

/* 11-27：素材的一套形象。id 为 current 的是旧数据按 image_url 回填出来的 */
export type AssetLook = {
  id: string
  url: string
  label: string
  source: 'generate' | 'upload' | 'library' | string
  at: number | null
}

/* 11-28：形象规划的一条：剧情里的一套形象（幼年 / 成年 / 便装），从第几集开始用、绑哪张图 */
export type LookPlan = {
  id: string
  label: string
  desc: string
  from_episode: number | null
  look_id: string | null
  /** 这一套用的音色（幼年童声 / 成年男声）；空 = 跟角色本身的声音 */
  voice_key?: string | null
}

export type ProjectAsset = {
  look_plans?: LookPlan[]
  id: string
  project_id: string
  kind: 'character' | 'scene' | 'prop' | string
  name: string
  description: string | null
  status: string
  image_url: string | null
  ref_urls: string[]
  asset_id: string | null
  episode_indexes: number[]
  /* 11-25 P7-A：剧本里的其他叫法（店主、周老板） */
  aliases?: string[]
  /* 11-27：多套形象；image_url 是当前那套（老后端没有这个字段） */
  looks?: AssetLook[]
  prompt: string | null
  prompt_customized?: boolean
  sort_order: number
  /* 配音 */
  audio_text: string | null
  voice_key: string | null
  /* 音色来源：ai（AI 推荐）/ manual（自己挑的） */
  voice_source: string | null
  audio_status: string
  audio_url: string | null
  audio_seconds: number | null
  audio_asset_id: string | null
  created_at: string | null
  /* 素材图提示词里的风格段 ≠ 项目当前生效风格（只在 /projects/{id}/assets 列表里返回） */
  style_stale?: boolean
  /* 出片时用哪一个声音当参考：upload = 自己上传的声音，voice = 绑定的音色（老后端没有这个字段） */
  voice_ref_source?: 'upload' | 'voice' | null
}

export type Episode = {
  id: string
  project_id: string
  index: number
  title: string
  synopsis: string | null
  script_text: string | null
  status: string
  created_at: string | null
}

export type Fragment = {
  quality_review?: { status: 'passed' | 'failed' | 'pending_review'; reason?: string; issues?: string[]; source?: string; label?: string; video_url?: string }
  id: string
  project_id: string
  episode_id: string
  index: number
  /* 片段号：同集里 clip_index 相同的几镜属于同一个片段（默认一镜一片段） */
  clip_index: number | null
  shot_no: string | null
  /* 连续机位组号：同组才自动承接上一镜末帧 */
  continuity_key?: string | null
  /* prompt 与 video_prompt 是同一个东西（prompt 是历史字段名，后端两个都下发） */
  prompt: string | null
  video_prompt: string | null
  /* 首帧图提示词：喂给图片模型，为空时生成用视频提示词兜底 */
  frame_prompt: string | null
  duration_sec: number | null
  /* 这一镜的台词按中文 TTS 语速大约要念多久（秒，后端算好下发）。
     超过 duration_sec 就是这一镜装不下这么多台词 —— 拆镜模型会硬塞，
     成片里旁白会被切尾、还会盖住对白，所以界面上要标红。 */
  speech_seconds: number
  speech_over: boolean
  first_frame_url: string | null
  /* manual = 主动生成的新构图；auto = 自动接上一段末帧；none = 不继承。 */
  first_frame_origin: 'auto' | 'manual' | 'none' | 'first_last'
  last_frame_url: string | null
  video_url: string | null
  status: string
  /* 台本：一镜只留「类型 + 正文」（老那 7 个分开填的字段已废弃，见后端 models/project.py）。
     正文是**可以整段粘贴的剧本原文**，说话人写在里面；两条提示词与配音都从它派生。 */
  kind: string | null
  body: string | null
  /* 配音 */
  voice_key: string | null
  audio_status: string
  audio_url: string | null
  audio_seconds: number | null
  /* 出片参考素材（上游「全能参考」）：多图 / 参考视频 / 参考音频，都是项目内相对路径 */
  ref_image_urls: string[]
  ref_video_urls: string[]
  ref_audio_urls: string[]
  /* 12-24：跨镜头角色参考的显式选择（人物一致性）——本镜明确选中的角色资产 id；
     空数组 = 未选择，出片按旧逻辑自动按文字匹配（见后端 comic.py 的 override_character_ids） */
  character_asset_ids: string[]
  created_at: string | null
}

/* 片段（clip）—— 分镜 → 片段两级里的上层，视频提示词的载体（对齐参考站 aimetis）。
   若干分镜按 clip_index 归到一个片段；片段描述（prompt）是这一整段的视频提示词。 */
export type Clip = {
  /** 11-28：本片段给角色单独指定的形象 {asset_id: {look, url}}；没有的用当前形象 */
  asset_looks?: Record<string, { look: string; url: string }>
  render_failure?: { kind: string; reason?: string; video_url?: string } | null
  quality_review?: {
    status: 'passed' | 'failed' | 'pending_review'; reason?: string; issues?: string[]; source?: string; label?: string
    video_url?: string; prompt_version?: number; checks?: { burned_subtitles?: [number, number][] }
  }
  id: string
  project_id: string
  episode_id: string
  index: number
  title: string
  duration_sec: number
  /* 渲染好的提示词文档（markdown）—— 就是参考站的「片段描述」 */
  prompt: string | null
  shots: Array<Record<string, unknown>>
  base_settings: Record<string, unknown>
  atmosphere_and_image_quality: Record<string, unknown>
  referenced_asset_ids: string[]
  /* 成员分镜 id，后端按 clip_id 现算，不落库 */
  source_segment_ids: string[]
  /* 片段级成片：一个片段 = 一次生成 = 一条视频（2026-10-10）。
     video_status: pending / rendering / ready / failed；未合成时播放器退回逐镜连播 */
  video_url: string | null
  video_status: string
  /* 这一片段成片的末帧（本地 /static），下一片段出片时当接戏参考图 */
  last_frame_url: string | null
  version: number
  is_current: boolean
  status: string
  created_at: string | null
  /* 完整提示词被用户手改过（新后端下发） */
  prompt_edited?: boolean
  /* 分镜合并、拆分或增删后，原提示词与当前镜头可能不符。 */
  prompt_stale?: boolean
  /* 出过几条成片（历史 + 当前），片段列表接口顺带返回；老后端没有这个字段 */
  render_version_count?: number
}

/* 片段的历史成片版本。当前那一版由片段本身提供（id 为 null），不是表里的一行 */
export type FragmentVersion = {
  id: string | null
  is_current: boolean
  video_url: string | null
  first_frame_url: string | null
  last_frame_url: string | null
  created_at: string | null
}

/* 片段级成片的历史版本。片段没有首帧字段，所以 first_frame_url 仅用于两种历史共用列表。 */
export type ClipRenderVersion = {
  id: string | null
  is_current: boolean
  model_label?: string
  video_url: string | null
  first_frame_url?: string | null
  last_frame_url: string | null
  /* 这次成片当时的提示词（新后端才有） */
  prompt?: string | null
  referenced_asset_ids?: string[] | null
  created_at: string | null
}

export type ScriptOut = {
  raw_text: string | null
  summary: Record<string, unknown> | null
  characters: Array<Record<string, unknown>>
  episodes: Episode[]
}

/* ---------- CMS ---------- */
export type CmsContent = {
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
  is_recommended: boolean
}

export type CmsOutlet = {
  key: string
  name: string
  description: string | null
  enabled: boolean
}

export type CmsBootstrap = {
  brand: { name: string; name_cn: string; slogan: string }
  outlets: Record<string, CmsContent[]>
}
