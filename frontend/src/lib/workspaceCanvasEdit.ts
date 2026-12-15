import { get, patch } from './api'

type WorkspaceNode = { data: Record<string, unknown> }
export type WorkspacePromptBaseline = { prompt: string; canonical: string }

// Keep the last acknowledged draft separately from React's queued save snapshots.
export async function saveWorkspacePrompts(
  projectId: string,
  nodes: WorkspaceNode[],
  acknowledged: Map<string, WorkspacePromptBaseline>,
) {
  for (const { data } of nodes) {
    const id = String(data.workspace_id || '')
    if (!id) continue
    const prompt = String(data.prompt || '')
    const baseline = acknowledged.get(id) ?? {
      prompt: String(data.source_prompt || ''),
      canonical: String(data.workspace_prompt ?? data.source_prompt ?? ''),
    }
    if (prompt === baseline.prompt) continue
    if (data.workspace_source === 'clip') {
      const url = `/projects/${projectId}/clips/${id}`
      const { clip } = await get<{ clip: { prompt: string; version: number } }>(url)
      if (clip.prompt !== prompt) {
        if ((clip.prompt || '') !== baseline.canonical) {
          throw new Error('工作台提示词已更新，画布草稿未覆盖。请先保留草稿并刷新核对。')
        }
        await patch(url, { prompt, expected_version: clip.version })
      }
    } else {
      await patch(
        `/projects/${projectId}/episodes/${data.workspace_episode_id}/fragments/${id}`,
        { video_prompt: prompt, expected_prompt: baseline.canonical },
      )
    }
    acknowledged.set(id, { prompt, canonical: prompt })
  }
}
