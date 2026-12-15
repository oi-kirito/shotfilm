export type ProjectView = 'canvas' | 'workspace'

const keyOf = (projectId: string) => `sf_project_view:${projectId}`
const titleKeyOf = (projectId: string) => `sf_project_title:${projectId}`

export function rememberProjectView(projectId: string, view: ProjectView) {
  try {
    localStorage.setItem(keyOf(projectId), view)
  } catch {
    /* Storage can be unavailable in hardened browser profiles. */
  }
}

export function rememberProjectTitle(projectId: string, title: string) {
  try {
    localStorage.setItem(titleKeyOf(projectId), title)
  } catch {
    /* Storage can be unavailable in hardened browser profiles. */
  }
}

export function projectTitleOf(projectId: string): string {
  try {
    return localStorage.getItem(titleKeyOf(projectId)) || ''
  } catch {
    return ''
  }
}

export function projectViewOf(projectId: string): ProjectView {
  try {
    return localStorage.getItem(keyOf(projectId)) === 'workspace' ? 'workspace' : 'canvas'
  } catch {
    return 'canvas'
  }
}

/** 只读用户真的用过的视图；从没进过返回 null（项目列表据此决定点卡片进哪个视图） */
export function rememberedProjectView(projectId: string): ProjectView | null {
  try {
    const v = localStorage.getItem(keyOf(projectId))
    return v === 'workspace' || v === 'canvas' ? v : null
  } catch {
    return null
  }
}

export function projectViewPath(projectId: string) {
  return projectViewOf(projectId) === 'workspace'
    ? `/comic/${projectId}`
    : `/projects/${projectId}/canvas`
}
