import { ApiError, get } from './api'
import type { ListOut, Project } from './types'
import type { LibraryProject } from '../components/LibraryAssetDetail'

/**
 * 项目 id → 名称 / 素材数量。素材库的「来源项目」筛选和任务记录的「所属项目」都用它。
 * 新后端有轻量的 /assets/projects；后端还没重启到新版本时（路由会落到 /assets/{id} 报 404）
 * 退回项目列表接口，只是拿不到每个项目的素材数量。
 */
export async function loadLibraryProjects(trashed = false): Promise<LibraryProject[]> {
  try {
    const out = await get<{ items: LibraryProject[] }>('/assets/projects', { trashed })
    return out.items || []
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error
  }
  const out = await get<ListOut<Project>>('/projects', { limit: 100 })
  return (out.items || []).map((p) => ({ id: p.id, title: p.title || '未命名项目', type: p.type }))
}
