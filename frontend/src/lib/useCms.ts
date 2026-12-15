import { useEffect, useState } from 'react'
import { get } from './api'
import type { CmsBootstrap, CmsContent } from './types'

/** 一次性拉取若干内容位 + 品牌信息（前端不写死任何运营内容） */
export function useCms(outlets: string) {
  const [data, setData] = useState<Record<string, CmsContent[]>>({})
  const [brand, setBrand] = useState<CmsBootstrap['brand'] | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let stop = false
    void (async () => {
      try {
        const out = await get<CmsBootstrap>('/cms/bootstrap', { outlets })
        if (stop) return
        setData(out.outlets || {})
        setBrand(out.brand || null)
      } catch {
        /* 内容位拉不到不影响主流程 */
      } finally {
        if (!stop) setLoading(false)
      }
    })()
    return () => {
      stop = true
    }
  }, [outlets])

  return { outlets: data, brand, loading }
}
