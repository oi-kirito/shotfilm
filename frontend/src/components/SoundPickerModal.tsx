import { useEffect, useMemo, useRef, useState } from 'react'
import { get, mediaUrl } from '../lib/api'
import Modal from './Modal'
import { IconCheck, IconPlay } from './Icons'

export type SoundEffect = {
  category: string
  name: string
  url: string
  bytes?: number
}

/** 音效清单是随应用分发的固定素材，拉一次就够了，别每开一次弹窗都打接口 */
let cache: SoundEffect[] | null = null

/**
 * 系统音效选择器。
 *
 * 与 `VoicePickerModal` 同一套外观（分类页签 + 卡片网格 + 试听），
 * 区别是音效是**现成的 mp3 文件**，直接 `<audio src>` 播，不用合成。
 * 419 条一屏放不下，所以多了个搜索框。
 */
export default function SoundPickerModal({
  open,
  sub,
  value,
  onClose,
  onConfirm,
}: {
  open: boolean
  /** 副标题；缺省是分镜那套「写进声音设计」的说法，资产音频页会换一句 */
  sub?: string
  /** 当前已选（用于高亮） */
  value?: string
  onClose: () => void
  onConfirm: (item: SoundEffect) => void
}) {
  const [items, setItems] = useState<SoundEffect[]>(cache || [])
  const [loading, setLoading] = useState(false)
  const [tab, setTab] = useState('全部')
  const [q, setQ] = useState('')
  const [playing, setPlaying] = useState('')
  const [err, setErr] = useState('')

  const audio = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    if (!open) return
    setTab('全部')
    setQ('')
    setPlaying('')
    setErr('')
    if (cache) return
    setLoading(true)
    get<{ items: SoundEffect[] }>('/sounds')
      .then((r) => {
        cache = r.items || []
        setItems(cache)
      })
      .catch((e) => {
        const msg = (e as Error)?.message || ''
        setErr(`音效清单没读到：${/[\u4e00-\u9fff]/.test(msg) ? msg : '连不上后端'}。确认后端在运行后，关掉弹窗再打开`)
      })
      .finally(() => setLoading(false))
  }, [open])

  /* 关掉就停声，别让弹窗关了还在响 */
  useEffect(() => {
    if (open) return
    audio.current?.pause()
    setPlaying('')
  }, [open])

  const tabs = useMemo(
    () => ['全部', ...Array.from(new Set(items.map((i) => i.category)))],
    [items],
  )

  const shown = useMemo(() => {
    const kw = q.trim().toLowerCase()
    return items.filter(
      (i) =>
        (tab === '全部' || i.category === tab) &&
        (!kw || i.name.toLowerCase().includes(kw) || i.category.toLowerCase().includes(kw)),
    )
  }, [items, tab, q])

  if (!open) return null

  function audition(item: SoundEffect) {
    const el = audio.current
    if (!el) return
    if (playing === item.url) {
      el.pause()
      setPlaying('')
      return
    }
    el.pause()
    el.src = mediaUrl(item.url)
    el.currentTime = 0
    setPlaying(item.url)
    setErr('')
    /* 打磨17：放不出来时说一声（原来按钮跳回去、什么提示都没有） */
    void el.play().catch(() => {
      setPlaying('')
      setErr(`「${item.name}」放不出来：音效文件可能缺了，换一个试试`)
    })
  }

  return (
    <Modal
      open={open}
      title="选择系统音效"
      sub={sub ?? '试听后确认，会把音效名写进「声音设计」'}
      onClose={onClose}
      width={760}
      footer={
        <button className="sf-btn" onClick={onClose}>
          关闭
        </button>
      }
    >
      <div className="sf-row sf-between sf-mb" style={{ gap: 10 }}>
        <div className="sf-voice-tabs" style={{ margin: 0, flex: 1 }}>
          {tabs.map((t) => (
            <div key={t} className={`sf-voice-tab${tab === t ? ' on' : ''}`} onClick={() => setTab(t)}
              role="button" tabIndex={0} aria-pressed={tab === t}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTab(t) } }}>
              {t}
            </div>
          ))}
        </div>
        <input
          className="sf-input sm"
          style={{ maxWidth: 200 }}
          placeholder="搜索音效名…"
          aria-label="搜索音效"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </div>

      {loading ? <div className="sf-hint sf-mb">正在读取音效清单…</div> : null}
      {err ? <div className="sf-hint sf-err sf-mb">{err}</div> : null}

      <div className="sf-voice-grid">
        {shown.map((item) => {
          const isPicked = !!value && item.name === value
          const isPlaying = playing === item.url
          return (
            <div
              key={item.url}
              className={`sf-voice-card${isPicked ? ' on' : ''}`}
              onClick={() => onConfirm(item)}
              title={isPicked ? '已使用' : '点击使用'}
              role="button" tabIndex={0} aria-pressed={isPicked}
              onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); onConfirm(item) } }}
            >
              <div className="sf-voice-avatar" style={{ background: 'linear-gradient(140deg, #4a7cff 0%, rgba(10,12,18,0.92) 130%)' }}>
                <span>🔊</span>
                {isPicked ? (
                  <i className="sf-voice-check">
                    <IconCheck size={11} />
                  </i>
                ) : null}
              </div>

              <div className="sf-voice-main">
                <div className="sf-voice-name">{item.name}</div>
                <div className="sf-voice-desc">{item.category}</div>

                <div className="sf-voice-bar">
                  <button
                    type="button"
                    className="sf-voice-play"
                    title={isPlaying ? '暂停' : '试听'}
                    aria-label={`${isPlaying ? '暂停' : '试听'}：${item.name}`}
                    onClick={(e) => {
                      e.stopPropagation()
                      audition(item)
                    }}
                  >
                    <span className="sf-voice-play-ico">{isPlaying ? '❚❚' : <IconPlay size={11} />}</span>
                  </button>
                  <div className="sf-voice-track">
                    <div className="sf-voice-fill" style={{ width: isPlaying ? '100%' : 0 }} />
                  </div>
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {!loading && !err && shown.length === 0 ? (
        <div className="sf-small sf-muted">
          {q.trim() ? `没有匹配「${q.trim()}」的音效` : '这个分类下还没有音效'}
        </div>
      ) : null}

      <audio ref={audio} className="sf-voice-audio" preload="none" onEnded={() => setPlaying('')} />
    </Modal>
  )
}
