/*
 * 画布节点的显示名。
 * 片段视频节点和剧本工作台统一叫「片段 01」。旧版画布自动起的名字是「分镜视频1」，
 * 数据里的 label 不改，只在显示时换成新叫法；用户自己改过的名字原样显示。
 */

/** 片段的默认名：片段 01、片段 02 …… */
export function clipDisplayName(index: number): string {
  return `片段 ${String(Math.max(1, Math.floor(index) || 1)).padStart(2, '0')}`
}

/** 工作台的「片段 1」和旧自动名「分镜视频1」统一显示为「片段 01」。 */
export function displayNodeLabel(label: unknown): string {
  const raw = typeof label === 'string' ? label : label == null ? '' : String(label)
  const match = /^\s*(?:分镜视频\s*|片段\s+)(\d+)\s*$/.exec(raw)
  return match ? clipDisplayName(Number(match[1])) : raw
}
