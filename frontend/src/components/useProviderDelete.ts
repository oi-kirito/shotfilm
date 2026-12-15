/* 删渠道（连带删模型，先备份）的确认流程 + 「孤儿模型」共用的类型和小工具。
   原来在 ChannelModelsSection.tsx 里；打磨 5 挪出来：组件文件只导出组件，Vite 才能局部热更新。
   后端：GET /models/providers/{key}/delete-preview、DELETE /models/providers/{key}（级联删模型，先备份）。 */
import { useCallback } from 'react'
import { del, get } from '../lib/api'
import { useAsk, useToast } from '../lib/store'

export type CleanupItem = {
  id: string
  provider_key: string
  scene: string
  scene_label: string
  name: string
  model_str: string
  is_default: boolean
  used_by: string[]
  deletable: boolean
  keep_reason: string
}

export type CleanupPlan = {
  items: CleanupItem[]
  total: number
  delete_count: number
  keep_count: number
  delete_ids: string[]
  missing_providers?: string[]
  env_fallback?: boolean
  provider_name?: string
}

export type ProviderDeleteOut = {
  ok: boolean
  deleted_models?: number
  kept_models?: { name: string; keep_reason: string }[]
  backup_file?: string | null
}

export type OrphanCleanupOut = {
  ok: boolean
  deleted: number
  backup_file?: string | null
  kept?: { id: string; name: string; keep_reason: string }[]
}

/** 后端是旧版（没有这些新接口）时 404 / 405 */
export function isOldBackend(e: unknown): boolean {
  const status = (e as { status?: number } | null)?.status
  const msg = e instanceof Error ? e.message : ''
  return status === 404 || status === 405 || /^not found$|method not allowed/i.test(msg.trim())
}

export function errText(e: unknown, fallback: string): string {
  const msg = e instanceof Error ? e.message : ''
  return msg && /[\u4e00-\u9fa5]/.test(msg) ? msg : fallback
}

export function shortBackupPath(path?: string | null): string {
  if (!path) return ''
  const parts = path.split(/[\\/]/)
  return parts.slice(-3).join('\\')
}

export function namesOf(items: { name: string }[], max = 3): string {
  const names = items.slice(0, max).map((i) => `「${i.name}」`).join('、')
  return items.length > max ? `${names} 等 ${items.length} 个` : names
}

/**
 * 删除渠道（带确认）：先拿预览，在确认框里写明「会同时删除 N 个模型」；被引用的模型说明先保留。
 * 返回 true = 已删除。调用方删完自己刷新列表。
 */
export function useProviderDelete() {
  const ask = useAsk()
  const toast = useToast()
  return useCallback(
    async (provider: { key: string; name: string }): Promise<boolean> => {
      let plan: CleanupPlan | null = null
      try {
        plan = await get<CleanupPlan>(`/models/providers/${encodeURIComponent(provider.key)}/delete-preview`)
      } catch {
        plan = null /* 旧后端没有预览接口：退回原来的说法 */
      }
      const keep = plan ? plan.items.filter((i) => !i.deletable) : []
      const body = !plan
        ? '正在用它的模型会自动回落到其他渠道。这一步不能撤销。'
        : plan.total === 0
          ? '这个渠道下没有模型。删除后用到它的地方会改用其他渠道。这一步不能撤销。'
          : `会同时删除 ${plan.delete_count} 个模型（删除前自动备份成文件）。` +
            (keep.length
              ? `另有 ${keep.length} 个正被项目或任务使用，先保留：${namesOf(keep)}；重新添加同名渠道后会自动回来。`
              : '') +
            '用到这些模型的地方会自动换成默认模型。这一步不能撤销。'
      const yes = await ask.confirm({
        title: `删除渠道「${provider.name}」？`,
        body,
        danger: true,
        okText: plan && plan.delete_count > 0 ? `删除渠道和 ${plan.delete_count} 个模型` : '删除',
      })
      if (!yes) return false
      try {
        const out = await del<ProviderDeleteOut>(`/models/providers/${encodeURIComponent(provider.key)}`)
        const n = out?.deleted_models ?? 0
        const kept = out?.kept_models || []
        const parts = ['渠道已删除']
        if (n > 0) parts.push(`同时删除了 ${n} 个模型（备份在 ${shortBackupPath(out?.backup_file)}）`)
        if (kept.length) parts.push(`${kept.length} 个正被使用的模型先留着，可在「孤儿模型」里查看`)
        toast.ok(parts.join('，'), { ms: kept.length || n ? 7000 : undefined })
        return true
      } catch (e) {
        toast.err(errText(e, '删除渠道失败，请稍后重试；如果一直失败，重启后端后再试'))
        return false
      }
    },
    [ask, toast],
  )
}
