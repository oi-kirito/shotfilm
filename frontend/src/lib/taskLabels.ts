/*
 * 任务类型 → 中文名，全站兜底用的一份。
 * 各页面自己的表（任务记录、铃铛、任务卡、设置里的失败列表…）措辞略有不同，先查自己的表，
 * 查不到再用这里；这里也没有的内部类型名（英文）不直接露给用户，统一写「处理任务」。
 * 新增任务类型时在这里登记一次即可，完成提示 / 失败列表都不会再露出 precompile_h3 这种名字。
 */
export const TASK_TYPE_LABEL: Record<string, string> = {
  analyze_script: '剧本分析',
  extract_assets: '素材出图',
  generate_storyboard: '生成分镜',
  generate_clip_prompt: '生成片段提示词',
  split_looks: '拆形象',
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

export function taskTypeLabel(type: string | null | undefined, fallback = '处理任务'): string {
  const key = String(type || '')
  if (TASK_TYPE_LABEL[key]) return TASK_TYPE_LABEL[key]
  return key && !/^[\x00-\x7f]*$/.test(key) ? key : fallback
}
