import { post } from './api'

type ExportResult = {
  url: string
  clips: number
  seconds?: number | null
  warning?: string | null
  requires_confirmation: boolean
}

type ExportPreflight = Omit<ExportResult, 'url'> & {
  plan_version?: string
  issues: Array<{ index: number; reason: string }>
}

export async function exportWithReview(
  url: string,
  clipIds: string[],
  confirm: (options: { title: string; body: string; okText: string; danger: boolean }) => Promise<boolean>,
) {
  const payload = { clip_ids: clipIds }
  const check = await post<ExportPreflight>(url, { ...payload, preflight: true })
  if (check.requires_confirmation) {
    const detail = check.issues.map((issue) => `片段 ${issue.index}：${issue.reason}`).join('\n')
    const accepted = await confirm({
      title: '仍要导出预览版？',
      body: `${check.warning || ''}\n${detail}`,
      okText: '导出预览版',
      danger: true,
    })
    if (!accepted) return null
  }
  return post<ExportResult>(url, { ...payload, allow_preview: check.requires_confirmation, plan_version: check.plan_version })
}
