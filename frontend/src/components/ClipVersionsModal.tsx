import { useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import { parseServerDate } from '../lib/format'
import { useToast } from '../lib/store'
import Modal from './Modal'
import type { Clip } from '../lib/types'

/* 11-26 打磨16：后端回英文（Failed to fetch 等）时换成一句人话 */
function humanMsg(e: unknown, fallback: string) {
  const msg = (e as Error)?.message || ''
  return /[\u4e00-\u9fff]/.test(msg) ? msg : fallback
}

type ClipVersion = {
  id: string | null
  title: string | null
  prompt: string | null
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

/** 摘要：取第一行有内容的文字，截断 */
function summarize(text: string | null): string {
  const line = (text || '').split('\n').map((s) => s.trim()).find((s) => s && !s.startsWith('#'))
  return line || '（空）'
}

/**
 * 片段描述（提示词文档）的版本历史。
 * 重新生成提示词、或手改保存之前，旧稿都会存一版，这里能换回来。
 * 语义照分镜那套：换回是「交换」——当前那份进历史、选中的那条出历史，总数不变。
 */
export default function ClipVersionsModal({
  open,
  projectId,
  clipId,
  onClose,
  onRestored,
}: {
  open: boolean
  projectId: string
  clipId: string | null
  onClose: () => void
  onRestored?: (c: Clip) => void
}) {
  const toast = useToast()
  const [items, setItems] = useState<ClipVersion[]>([])
  const [loading, setLoading] = useState(false)
  const [restoring, setRestoring] = useState<string[]>([])
  const path = `/projects/${projectId}/clips/${clipId}/versions`
  const busy = restoring.includes(path)
  const view = useRef(0)
  /* 打磨17：历史读取失败时写在列表位置，别再显示「还没有历史版本」（会让人以为真没有） */
  const [loadErr, setLoadErr] = useState('')

  useEffect(() => {
    view.current++
  }, [open, path])

  useEffect(() => {
    if (!open || !clipId || busy) return
    let current = true
    setLoading(true)
    setLoadErr('')
    get<{ items: ClipVersion[] }>(path)
      .then((out) => { if (current) setItems(out.items || []) })
      .catch((e) => {
        if (!current) return
        setItems([])
        setLoadErr(humanMsg(e, '历史版本没读到：确认后端在运行后，关掉弹窗再打开'))
      })
      .finally(() => { if (current) setLoading(false) })
    return () => { current = false }
  }, [open, clipId, path, busy])

  async function restore(v: ClipVersion) {
    if (!clipId || !v.id || busy) return
    const origin = view.current
    setRestoring(prev => [...prev, path])
    try {
      const out = await post<{ clip: Clip }>(
        `${path}/${v.id}/restore`,
        {},
      )
      onRestored?.(out.clip)
      if (origin !== view.current) return
      toast.ok('已换回这一版')
      onClose()
    } catch (e) {
      toast.err(origin === view.current ? humanMsg(e, '没换成：连不上后端，请稍后重试') : '之前的片段未能换回历史版本，请重新打开该片段重试')
    } finally {
      setRestoring(prev => prev.filter(item => item !== path))
    }
  }

  return (
    <Modal
      open={open}
      title="视频提示词 · 历史版本"
      sub="重新生成或修改提示词前，旧稿都会保存一版，可以换回来。"
      width={560}
      onClose={onClose}
    >
      {busy ? (
        <div className="sf-small sf-muted" role="status">正在换回历史版本…</div>
      ) : loading ? (
        <div className="sf-small sf-muted">加载中…</div>
      ) : loadErr ? (
        <div className="sf-hint sf-err">{loadErr}</div>
      ) : items.length <= 1 ? (
        <div className="sf-small sf-muted">
          还没有历史版本。重新生成提示词、或改完保存之后，旧稿会出现在这里。
        </div>
      ) : (
        <div className="sf-ver-list">
          {items.map((v) => (
            <div key={v.id || 'current'} className="sf-ver-row">
              <div className="sf-ver-main">
                <div className="sf-ver-head">
                  {v.is_current ? <span className="sf-tag ok">当前</span> : null}
                  <span className="sf-small sf-muted">{fmt(v.created_at)}</span>
                </div>
                <div className="sf-ver-body">{summarize(v.prompt)}</div>
              </div>
              {v.is_current ? null : (
                <button className="sf-btn sm" onClick={() => void restore(v)}>
                  换回这版
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </Modal>
  )
}
