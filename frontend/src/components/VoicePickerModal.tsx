import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { mediaUrl } from '../lib/api'
import { registerExternalPlayer, stopVoice } from '../lib/voicePlayer'
import { useToast } from '../lib/store'
import type { Voice } from '../lib/types'
import Modal from './Modal'
import { IconCheck, IconPlay } from './Icons'

const PAGE_SIZE = 120

/** mm:ss */
function clock(sec: number) {
  const s = Math.max(0, Math.round(Number(sec) || 0))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

/**
 * 系统音色选择器。
 *
 * 原来这里是个原生 `<select>`：选项只有「名字 · 一句描述」，
 * 看不到音色形象、也没法逐条试听 —— 挑音色等于盲选。
 * 这里换成分类页签 + 卡片网格：每张卡有头像、名称、适用场景、试听条，
 * 选中后点「确认绑定」才写回资产。
 */
export default function VoicePickerModal({
  open,
  voices,
  groups,
  value,
  onClose,
  onConfirm,
  title = '选择系统音色',
  sub = '预览音色形象与试听，确认后绑定到当前角色',
  confirmText = '确认绑定',
  busy = false,
  top,
}: {
  open: boolean
  voices: Voice[]
  /** 页签顺序；缺省时按 voices 里 tags 出现的先后推 */
  groups?: string[]
  /** 当前已绑定的音色 key */
  value: string
  onClose: () => void
  onConfirm: (key: string) => void | Promise<boolean | void>
  busy?: boolean
  /** 11-24：项目设置里选旁白音色也用这个弹窗，文案可换 */
  title?: string
  sub?: string
  confirmText?: string
  /** 11-25 打磨13：弹窗最上面的额外一块（角色侧栏放「用自己的声音」）；不传就和原来一样 */
  top?: ReactNode
}) {
  const toast = useToast()
  const [tab, setTab] = useState('全部')
  const [picked, setPicked] = useState(value)
  const [playing, setPlaying] = useState('')
  const [q, setQ] = useState('')
  const [cur, setCur] = useState(0)
  const [limit, setLimit] = useState(PAGE_SIZE)

  const audio = useRef<HTMLAudioElement | null>(null)
  const auditionRequest = useRef(0)
  /* 听过的音色记住时长，卡片上就不用一直显示 0:00 */
  const durs = useRef<Record<string, number>>({})
  const [, bumpDurs] = useState(0)
  /* loadedmetadata 回调里要读「现在播的是谁」，读 state 会拿到旧闭包 */
  const playingRef = useRef('')
  playingRef.current = playing

  /* 每次打开都从当前值重新开始，别把上一次的临时选择带进来 */
  useLayoutEffect(() => {
    if (!open) return
    setPicked(value)
    setTab('全部')
    setQ('')
    setPlaying('')
    setCur(0)
  }, [open, value])

  useEffect(() => {
    setLimit(PAGE_SIZE)
  }, [open, value, tab, q])

  /* 和素材卡 / 侧栏 / 预览浮层的试听按钮共用「同一时间只响一个」：那边开始播，这边就停 */
  useEffect(() => {
    if (!open) return
    const player = audio.current
    const unregister = registerExternalPlayer(() => {
      auditionRequest.current++
      player?.pause()
      setPlaying('')
      setCur(0)
    })
    return () => {
      auditionRequest.current++
      player?.pause()
      unregister()
    }
  }, [open])

  /* 关掉时停声、清记下的时长 */
  useEffect(() => {
    if (open) return
    audio.current?.pause()
    setPlaying('')
    setCur(0)
    durs.current = {}
  }, [open])


  const tabs = useMemo(() => {
    if (groups && groups.length) return ['全部', ...groups]
    const seen: string[] = []
    for (const v of voices) for (const t of v.tags || []) if (!seen.includes(t)) seen.push(t)
    return ['全部', ...seen]
  }, [groups, voices])

  const shown = useMemo(
    () => {
      const inTab = tab === '全部' ? voices : voices.filter((v) => (v.tags || []).includes(tab))
      const key = q.trim().toLowerCase()
      if (!key) return inTab
      return inTab.filter((v) =>
        `${v.name} ${v.desc} ${(v.tags || []).join(' ')}`.toLowerCase().includes(key),
      )
    },
    [voices, tab, q],
  )

  const tabCounts = useMemo(() => {
    const counts: Record<string, number> = { 全部: voices.length }
    for (const name of tabs.slice(1)) {
      counts[name] = voices.filter((voice) => (voice.tags || []).includes(name)).length
    }
    return counts
  }, [tabs, voices])

  /* 上千条不能一次塞进 DOM；每次多放 120 张，仍然能完整浏览。 */
  const cards = shown.slice(0, limit)
  const durationProbeKey = cards
    .slice(0, 12)
    .map((voice) => voice.key)
    .join('|')

  /* 服务端还没带 duration_sec 的旧音色清单，只给首屏 12 条补读媒体时长。
     不上千条一起请求，也不要求先点一次播放才显示总时长。 */
  useEffect(() => {
    if (!open) return
    let canceled = false
    const pending = cards.slice(0, 12).filter(
      (voice) =>
        voice.sample_url &&
        !voice.duration_sec &&
        !durs.current[voice.key],
    )
    const probes = pending.map((voice) => {
      const el = new Audio()
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        const duration = el.duration
        if (!canceled && Number.isFinite(duration) && duration > 0) {
          durs.current[voice.key] = duration
          bumpDurs((n) => n + 1)
        }
        el.removeAttribute('src')
        el.load()
      }
      el.preload = 'metadata'
      el.addEventListener('loadedmetadata', finish, { once: true })
      el.addEventListener('error', finish, { once: true })
      el.src = mediaUrl(voice.sample_url)
      return el
    })
    return () => {
      canceled = true
      for (const el of probes) {
        el.removeAttribute('src')
        el.load()
      }
    }
    // cards 是按当前筛选重新切片的；用首屏 key 串控制探测范围。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, durationProbeKey])

  if (!open) return null

  /**
   * 试听。播的是**本地音色样音**（随应用内置的 mp3），不调上游合成 ——
   * 这一版的声音都选本地文件，不生成。播放状态一律显式维护：不用 onPause
   * 回调去清，因为切歌时我们自己也调 pause()，那个事件会把刚设好的状态又抹掉。
   */
  async function audition(v: Voice) {
    const el = audio.current
    if (!el || !v.sample_url) return
    const request = ++auditionRequest.current
    if (playing === v.key) {
      el.pause()
      setPlaying('')
      return
    }
    el.pause()
    stopVoice()
    setPlaying(v.key)
    setCur(0)
    try {
      el.src = mediaUrl(v.sample_url)
      el.currentTime = 0
      await el.play()
    } catch (e) {
      if (request !== auditionRequest.current) return
      setPlaying('')
      toast.err(/[\u4e00-\u9fff]/.test((e as Error)?.message || '') ? (e as Error).message : '这个音色的样音放不出来（文件可能缺了），换一个试试')
    }
  }

  return (
    <Modal
      open={open}
      title={title}
      sub={sub}
      onClose={() => { if (!busy) onClose() }}
      width={760}
      footer={
        <>
          {/* 11-26 打磨16：还没选音色时「确认」是灰的，原因直接写出来 */}
          {!picked ? <span className="sf-small sf-muted" style={{ marginRight: 'auto' }}>先点选一张音色卡片，再点「{confirmText}」</span> : null}
          <button className="sf-btn" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            className="sf-btn primary"
            disabled={!picked || busy}
            onClick={async () => {
              if (await onConfirm(picked) !== false) onClose()
            }}
          >
            {busy ? '处理中…' : confirmText}
          </button>
        </>
      }
    >
      <div inert={busy} aria-busy={busy}>
      {top}
      <div className="sf-voice-tabs">
        {tabs.map((t) => (
          <div key={t} className={`sf-voice-tab${tab === t ? ' on' : ''}`} onClick={() => setTab(t)}
            role="button" tabIndex={0} aria-pressed={tab === t}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setTab(t) } }}>
            <span>{t}</span>
            <b className="sf-voice-tab-count">{tabCounts[t] || 0}</b>
          </div>
        ))}
      </div>

      {/* 试听播的是内置的本地样音，不调上游合成 —— 声音都是选本地的，不生成。 */}
      <div className="sf-small sf-muted" style={{ margin: '0 0 10px' }}>
        本地共 {voices.length} 条音色，当前分类 {shown.length} 条；试听播的是内置样音，不花钱。
      </div>

      <input
        className="sf-input"
        style={{ marginBottom: 10 }}
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="搜音色名 / 适合的角色…"
        aria-label="搜索音色"
      />

      <div className="sf-voice-grid">
        {cards.map((v) => {
          const isPicked = picked === v.key
          const isPlaying = playing === v.key
          const total = durs.current[v.key] || Number(v.duration_sec) || 0
          return (
            <div
              key={v.key}
              className={`sf-voice-card${isPicked ? ' on' : ''}`}
              onClick={() => setPicked(v.key)}
              role="button" tabIndex={0} aria-pressed={isPicked}
              onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); setPicked(v.key) } }}
            >
              <div
                className="sf-voice-avatar"
                style={{
                  background: `linear-gradient(140deg, ${v.accent || '#7c5cff'} 0%, rgba(10,12,18,0.92) 130%)`,
                }}
              >
                <span>{v.emoji || '🎵'}</span>
                {isPicked ? (
                  <i className="sf-voice-check">
                    <IconCheck size={11} />
                  </i>
                ) : null}
              </div>

              <div className="sf-voice-main">
                <div className="sf-voice-name">{v.name}</div>
                <div className="sf-voice-desc">{v.desc}</div>
                <div className="sf-voice-tags">
                  {(v.tags || []).slice(0, 3).map((tag) => (
                    <span className="sf-voice-tag" key={tag}>
                      {tag}
                    </span>
                  ))}
                </div>

                <div className="sf-voice-bar">
                  <button
                    type="button"
                    className="sf-voice-play"
                    disabled={!v.sample_url}
                    aria-label={`${!v.sample_url ? '没有试听样本' : isPlaying ? '暂停' : '试听'}：${v.name}`}
                    title={!v.sample_url ? '这个音色没有试听样本' : isPlaying ? '暂停' : '试听'}
                    onClick={(e) => {
                      e.stopPropagation()
                      void audition(v)
                    }}
                  >
                    <span className="sf-voice-play-ico">
                      {isPlaying ? '❚❚' : <IconPlay size={11} />}
                    </span>
                    <span>{isPlaying ? clock(cur) : '试听'}</span>
                  </button>
                  <div className="sf-voice-track">
                    <div
                      className="sf-voice-fill"
                      style={{
                        width: `${isPlaying && total ? Math.min(100, (cur / total) * 100) : 0}%`,
                      }}
                    />
                  </div>
                  <span className="sf-voice-time">
                    {total ? clock(total) : v.sample_url ? '待加载' : '无样音'}
                  </span>
                </div>
              </div>
            </div>
          )
        })}
      </div>

      {shown.length === 0 ? <div className="sf-small sf-muted">{q.trim() ? `没有匹配「${q.trim()}」的音色，换个词试试` : '这个分类下还没有音色'}</div> : null}

      {shown.length > cards.length ? (
        <div className="sf-voice-more">
          <span className="sf-small sf-muted">
            已显示 {cards.length} / {shown.length} 条
          </span>
          <button
            className="sf-btn"
            onClick={() => setLimit((value) => value + PAGE_SIZE)}
          >
            加载更多
          </button>
        </div>
      ) : null}

      </div>
      <audio
        ref={audio}
        className="sf-voice-audio"
        preload="none"
        onEnded={() => {
          setPlaying('')
          setCur(0)
        }}
        onTimeUpdate={(e) => setCur((e.target as HTMLAudioElement).currentTime)}
        onLoadedMetadata={(e) => {
          const d = (e.target as HTMLAudioElement).duration
          const key = playingRef.current
          if (Number.isFinite(d) && d > 0 && key) {
            durs.current[key] = d
            bumpDurs((n) => n + 1)
          }
        }}
      />
    </Modal>
  )
}
