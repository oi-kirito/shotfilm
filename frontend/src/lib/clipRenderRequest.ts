export function clipRenderRequest(
  projectId: string | undefined,
  episodeId: string,
  fragmentIds: string[],
  forceReadyRerender: boolean,
  /* follow_chain：「连续生成」开关；allow_independent_start：上一段没出好时这一段不等它、单独起步（p11 单分镜接口也带） */
  settings: { model_str?: string; resolution: string; follow_chain?: boolean; allow_independent_start?: boolean;
    failed_clip_versions?: Record<string, number> },
) {
  if (!fragmentIds.length) throw new Error('当前分镜没有可生成的镜头，请刷新后重试')
  const base = `/projects/${projectId}/episodes/${episodeId}`
  // 即使只剩一个镜头，也要走会校验失败清单和稿件版本的分集接口。
  return forceReadyRerender && fragmentIds.length === 1 && !settings.failed_clip_versions
    ? { path: `${base}/fragments/${fragmentIds[0]}/render`, body: settings }
    : {
      path: `${base}/render`,
      body: { fragment_ids: fragmentIds, reset: forceReadyRerender, mode: 'video', allow_independent_start: true, ...settings },
    }
}
