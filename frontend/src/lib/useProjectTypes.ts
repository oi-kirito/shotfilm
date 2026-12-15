import { useEffect, useState } from 'react'
import { get } from './api'
import { PROJECT_TYPE_OPTIONS } from './comic'

export type ProjectTypeOption = { key: string; label: string }

/**
 * 题材下拉：先用本地内置六项占位，接口回来后再换成后台配置的全量启用题材。
 * 接口还没跑过种子数据时也不至于空白。
 */
export function useProjectTypes() {
  const [options, setOptions] = useState<ProjectTypeOption[]>(
    PROJECT_TYPE_OPTIONS.map((o) => ({ key: o.key, label: o.label })),
  )

  useEffect(() => {
    let alive = true
    void get<{ items: ProjectTypeOption[] }>('/projects/types')
      .then((r) => {
        if (alive && r.items?.length) setOptions(r.items)
      })
      .catch(() => {
        /* 列表接口失败时继续用本地兜底项 */
      })
    return () => {
      alive = false
    }
  }, [])

  return options
}
