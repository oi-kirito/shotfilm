import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import Modal from '../../components/Modal'
import { refsToNames } from '../../components/ClipPromptEditor'
import { get } from '../../lib/api'
import { useToast } from '../../lib/store'
import type { Clip, ProjectAsset } from '../../lib/types'

export function readPromptDraft(key: string) {
  try {
    const data = JSON.parse(sessionStorage.getItem(key) || 'null')
    if (typeof data?.text === 'string' && Number.isInteger(data.version) && data.version > 0) {
      return { text: data.text as string, version: data.version as number }
    }
  } catch { /* 无法使用标签页缓存时仍可正常编辑 */ }
  return null
}

export function storePromptDraft(key: string, text?: string, version?: number) {
  if (!key) return
  try {
    if (text === undefined) sessionStorage.removeItem(key)
    else sessionStorage.setItem(key, JSON.stringify({ text, version }))
  } catch { /* 浏览器禁用存储或空间不足 */ }
}

function DraftText({ text, firstDifference }: { text: string, firstDifference: number }) {
  const ref = useRef<HTMLPreElement>(null)
  useLayoutEffect(() => {
    const pre = ref.current
    const mark = pre?.querySelector('mark')
    if (!pre || !mark) return
    const reveal = () => { pre.scrollTop = mark.offsetTop - pre.clientHeight / 3 }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(pre)
    return () => observer.disconnect()
  }, [text, firstDifference])
  const end = text.indexOf('\n', firstDifference)
  const stop = end < 0 ? text.length : end
  return <pre ref={ref} tabIndex={0}>{!text ? '（空）' : firstDifference < 0 ? text : (
    <>{text.slice(0, firstDifference)}<mark>{text.slice(firstDifference, stop)}</mark>{text.slice(stop)}</>
  )}</pre>
}

export default function PromptDraftReview({ projectId, clipId, local, assets, onPick, onClose }: {
  projectId: string
  clipId: string
  local: string
  assets: ProjectAsset[]
  onPick: (latest: Clip, keepLocal: boolean) => void
  onClose: () => void
}) {
  const toast = useToast()
  const [latest, setLatest] = useState<Clip | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (failed) return
    let active = true
    get<{ clip: Clip }>(`/projects/${projectId}/clips/${clipId}`).then(({ clip }) => {
      if (!active) return
      if (clip?.id === clipId) setLatest(clip)
      else setFailed(true)
    }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [projectId, clipId, failed])
  const localText = refsToNames(local, assets)
  const projectText = refsToNames(latest?.prompt || '', assets)
  let firstDifference = -1
  if (latest && localText !== projectText) {
    firstDifference = 0
    while (localText[firstDifference] === projectText[firstDifference]) firstDifference++
    // 不在两个表情共用的高代理项后断开。
    if (/[\uD800-\uDBFF]/.test(localText[firstDifference - 1])) firstDifference--
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(localText)
      toast.ok('本地稿已复制')
    } catch { toast.err('请选中文字手动复制') }
  }
  return (
    <Modal open title="核对提示词" sub="保留项目稿会清除本地草稿。" onClose={onClose} width={800}
      footer={<div className="sf-prompt-review-actions">
        <button type="button" className="sf-btn" onClick={onClose}>稍后处理</button>
        <button type="button" className="sf-btn" disabled={!latest} onClick={() => latest && onPick(latest, false)}>保留项目稿</button>
        <button type="button" className="sf-btn primary" disabled={!latest} onClick={() => latest && onPick(latest, true)}>保存本地稿</button>
      </div>}>
      <div className="sf-prompt-review">
        <section>
          <header>项目最新稿{latest && <small>版本 {latest.version}</small>}</header>
          {latest ? <DraftText text={projectText} firstDifference={firstDifference} /> :
            failed ? <p role="alert">读取失败，请检查网络。<button type="button" className="sf-btn" onClick={() => setFailed(false)}>重新读取</button></p> :
              <p role="status">正在读取最新稿…</p>}
        </section>
        <section>
          <header>本地稿<button type="button" className="sf-btn" disabled={!localText} onClick={copy}>复制本地稿</button></header>
          <DraftText text={localText} firstDifference={firstDifference} />
        </section>
      </div>
    </Modal>
  )
}
