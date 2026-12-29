import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import { parseServerDate } from '../lib/format'
import { useToast } from '../lib/store'
import Modal from './Modal'
import { refsToNames } from './ClipPromptEditor'
import PromptComparison from './PromptComparison'
import type { Clip, ProjectAsset } from '../lib/types'

/* 11-26 打磨16：后端回英文（Failed to fetch 等）时换成一句人话 */
function humanMsg(e: unknown, fallback: string) {
  const msg = (e as Error)?.message || ''
  return /[\u4e00-\u9fff]/.test(msg) ? msg : fallback
}

type ClipVersion = {
  id: string | null
  title: string | null
  prompt: string | null
  referenced_asset_ids?: string[]
  refs_from_prompt?: boolean
  is_current: boolean
  created_at: string | null
}

/** 时间：本地化的短格式，列表里别占太宽 */
function fmt(iso: string | null): string {
  const d = parseServerDate(iso)
  if (!d) return ''
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

type History = { version?: number, items: ClipVersion[] }

function versionLabel(v: ClipVersion, index: number) {
  const time = fmt(v.created_at)
  const summary = v.title || v.prompt?.trim().split('\n', 1)[0]?.slice(0, 28)
  return [index ? '往前 ' + (index + 1) + ' 版' : '上一版', time, summary].filter(Boolean).join(' · ')
}

export default function ClipVersionsModal({
  open,
  projectId,
  clipId,
  assets = [],
  onClose,
  onConflict,
  onRestored,
}: {
  open: boolean
  projectId: string
  clipId: string | null
  assets?: ProjectAsset[]
  onClose: () => void
  onConflict?: () => void
  onRestored?: (c: Clip) => void
}) {
  const toast = useToast()
  const [history, setHistory] = useState<History | null>(null)
  const [selected, setSelected] = useState('')
  const [error, setError] = useState('')
  const [restoring, setRestoring] = useState<string[]>([])
  const path = `/projects/${projectId}/clips/${clipId}/versions`
  const busy = restoring.includes(path)
  const view = useRef(0)

  useLayoutEffect(() => {
    view.current++
    setSelected('')
    setHistory(null)
    setError('')
  }, [open, path])

  useEffect(() => {
    if (!open || !clipId || busy || error) return
    let current = true
    queueMicrotask(() => {
      if (!current) return
      get<History>(path)
        .then(out => {
          if (!current) return
          if (!Array.isArray(out?.items) || !out.items.some(v => v.is_current)) {
            setError('未读到当前稿，暂时无法对比。')
          } else setHistory(out)
        })
        .catch(e => {
          if (current) setError(humanMsg(e, '历史版本没读到，请检查网络后重试。'))
        })
    })
    return () => { current = false }
  }, [open, clipId, path, busy, error])

  const latest = history?.items.find(v => v.is_current)
  const versions = history?.items.filter(v => !v.is_current && v.id) || []
  const draft = selected ? versions.find(v => v.id === selected) : versions[0]
  const ready = !!latest && !!draft && !busy && !error

  async function restore() {
    if (!clipId || !draft?.id || !ready) return
    const origin = view.current
    // 另一个窗口保存后会在最前面插入新记录。刷新时仍按原来的 ID 核对。
    setSelected(draft.id)
    setRestoring(prev => [...prev, path])
    setHistory(null)
    try {
      const out = await post<{ clip: Clip }>(`${path}/${draft.id}/restore`, { expected_version: history?.version })
      onRestored?.(out.clip)
      if (origin !== view.current) return
      toast.ok('已换回这一版')
      onClose()
    } catch (e) {
      if (origin !== view.current) toast.err('之前的片段未能换回历史版本，请重新打开该片段核对')
      else {
        const conflict = (e as { status?: number })?.status === 409
        if (conflict) onConflict?.()
        setError(conflict ? '当前稿已更新，请重新读取并核对后再换回。'
          : humanMsg(e, '换回结果未确认，请重新读取历史版本。'))
      }
    } finally {
      setRestoring(prev => prev.filter(item => item !== path))
    }
  }

  const refs = (v: ClipVersion) => v.referenced_asset_ids || []
  const differentRefs = ready && (draft.refs_from_prompt || JSON.stringify(refs(latest)) !== JSON.stringify(refs(draft)))
  function detail(v: ClipVersion) {
    const names = refs(v).map(id => {
      const name = assets.find(a => a.id === id)?.name
      if (!name) return '未找到素材（' + id.slice(-6) + '）'
      return assets.some(a => a.id !== id && a.name === name) ? name + '（' + id.slice(-6) + '）' : name
    })
    return <>
      {draft?.title != null && draft.title !== latest?.title && <div className="sf-version-meta">标题 · {v.title || '未命名'}</div>}
      {differentRefs && <div className="sf-version-meta">引用 · {v.refs_from_prompt ? '换回时按正文识别' : names.join('、') || '无'}</div>}
    </>
  }

  return (
    <Modal open={open} title="视频提示词 · 历史版本"
      sub="同步标题和引用，保留原成片。" width={ready ? 880 : 540} onClose={onClose}
      footer={ready && <>
        <button type="button" className="sf-btn" onClick={onClose}>取消</button>
        <button type="button" className="sf-btn primary" onClick={() => void restore()}>换回这版</button>
      </>}>
      {busy ? (
        <div className="sf-small sf-muted" role="status">正在换回历史版本…</div>
      ) : error ? (
        <div role="alert" className="sf-version-error">
          <span>{error}</span>
          <button type="button" className="sf-btn sm" onClick={() => setError('')}>重新读取</button>
        </div>
      ) : !history ? (
        <div className="sf-small sf-muted" role="status">加载中…</div>
      ) : !versions.length ? (
        <div className="sf-small sf-muted">
          还没有历史版本。重新生成提示词、或改完保存之后，旧稿会出现在这里。
        </div>
      ) : (
        <>
          <div className="sf-version-picker">
            <label>对比版本
              <select aria-label="选择历史版本" value={draft?.id || ''} onChange={event => setSelected(event.target.value)}>
                {!draft && <option value="" disabled>请重新选择</option>}
                {versions.map((v, i) => <option key={v.id} value={v.id!}>{versionLabel(v, i)}</option>)}
              </select>
            </label>
            <span>共 {versions.length} 版</span>
          </div>
          {ready ? <PromptComparison key={draft.id}
            left={{ title: '当前稿', text: refsToNames(latest.prompt || '', assets), detail: detail(latest) }}
            right={{ title: '历史稿', text: refsToNames(draft.prompt || '', assets), detail: detail(draft) }}
            same={latest.prompt !== draft.prompt ? '显示文字一致，素材标记不同' : differentRefs ? '正文一致，请核对引用' : '正文一致'}
          /> : <p role="status">原先选择的版本已不在历史中，请重新选择。</p>}
        </>
      )}
    </Modal>
  )
}
