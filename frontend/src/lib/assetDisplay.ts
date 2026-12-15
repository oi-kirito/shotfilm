import type { Asset } from './types'

/*
 * 资产在库里怎么显示：
 * - 标题优先用后端补的 display_title（「第 2 集 · 片段 1」），原 title 不动；老后端没有这个字段时回落到 title。
 * - 来源标记：整集导出的成片（source_params.source === 'episode_export'）标「整集导出」。
 */

type TitleLike = Pick<Asset, 'title' | 'source_prompt'> & { display_title?: string | null }

export function assetTitle(a: TitleLike, fallback = '未命名素材'): string {
  return a.display_title || a.title || a.source_prompt || fallback
}

const SOURCE_TEXT: Record<string, string> = {
  episode_export: '整集导出',
}

export function assetSourceTag(a: Pick<Asset, 'source_params'>): string {
  const src = (a.source_params as Record<string, unknown> | null | undefined)?.source
  return typeof src === 'string' ? SOURCE_TEXT[src] || '' : ''
}
