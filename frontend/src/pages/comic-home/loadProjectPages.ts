import { get } from '../../lib/api'
import type { ListOut, Project } from '../../lib/types'

const PAGE_SIZE = 100

function validTotal(total: number | undefined): total is number {
  return typeof total === 'number' && Number.isSafeInteger(total) && total >= 0
}

export async function loadProjectPages(
  cached: Project[],
  keepGoing: () => boolean,
): Promise<ListOut<Project>> {
  const projects = new Map<string, Project>()
  function append(rows: Project[]) {
    for (const row of rows) {
      if (typeof row?.id === 'string' && row.id.trim() && !projects.has(row.id)) {
        projects.set(row.id, row)
      }
    }
  }

  const first = await get<ListOut<Project>>('/projects', { limit: PAGE_SIZE })
  const rows = Array.isArray(first?.items) ? first.items : []
  append(rows)
  // 旧接口没有 total，不能根据本页 count 推断是否支持 offset。
  const initialTotal = validTotal(first?.total) ? first.total : projects.size
  // 任务进度会改变首页顺序。仅当首页成员没跨页变动且上次列表确实完整，才沿用后续页。
  if (initialTotal > PAGE_SIZE && initialTotal === cached.length &&
      rows.length === PAGE_SIZE && projects.size === PAGE_SIZE &&
      cached.slice(0, PAGE_SIZE).every(row => projects.has(row.id)) &&
      new Set(cached.map(row => row.id)).size === initialTotal) {
    return { items: [...projects.values(), ...cached.slice(PAGE_SIZE)], total: initialTotal }
  }

  let total = initialTotal
  let offset = rows.length
  // 翻页时项目可能被更新、删除或插入。按服务端实际占用的行数推进，并以首屏总数限制本轮范围。
  while (projects.size > 0 && offset < Math.min(initialTotal, total) && keepGoing()) {
    let page: ListOut<Project>
    try {
      page = await get<ListOut<Project>>('/projects', { limit: PAGE_SIZE, offset })
    } catch {
      break
    }
    if (validTotal(page?.total)) total = page.total
    const next = Array.isArray(page?.items) ? page.items : []
    const before = projects.size
    append(next)
    if (projects.size === before) break
    offset += next.length
  }
  return { items: [...projects.values()], total: Math.max(total, projects.size) }
}
