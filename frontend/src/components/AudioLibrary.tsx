import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { del, get, mediaUrl, patch, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'
import type { Asset, ProjectAsset } from '../lib/types'
import VoicePlayButton from './VoicePlayButton'
import { uploadedVoiceUrl } from '../lib/voicePlayer'
import { IconTrash, IconUpload } from './Icons'
import './audio-library.css'

/* 11-27：素材设定里单独的「音频」页（对标 SHUO）。
   音频库存在 project.config.audio_library；角色自己上传过的声音自动列出来（标「来自角色」）。
   「设为角色声音参考」走原来的 PATCH audio_url，和角色详情「⋯ → 上传音频」是同一条路。
   列表画在左侧网格的位置；右侧详情用 portal 画进页面右栏的 .sh-audio-slot。 */

type LibItem = {
  id: string
  url: string
  name: string
  seconds: number | null
  at: number | null
  from_character: boolean
  /* 11-27：tts = 角色的配音样音（前端从角色列表补进来，后端只列上传的声音） */
  source?: 'upload' | 'tts' | 'voice'
  /* source=voice 时的音色名；name 是用它的角色名 */
  voice_name?: string
  bound: { id: string; name: string }[]
}

const AUDIO_EXT = ['mp3', 'wav', 'm4a', 'aac', 'ogg']
const AUDIO_MAX_MB = 20

function secText(sec: number | null | undefined) {
  const s = Math.round(Number(sec) || 0)
  return s > 0 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : ''
}

function errText(action: string, e: unknown) {
  const msg = (e as Error)?.message || ''
  return `${action}失败：${/[\u4e00-\u9fff]/.test(msg) ? msg : '请检查网络后重试'}`
}

export default function AudioLibrary({
  projectId,
  characters,
  onAssetSaved,
  onCount,
}: {
  projectId: string
  characters: ProjectAsset[]
  onAssetSaved: (asset: ProjectAsset) => void
  onCount?: (n: number) => void
}) {
  const toast = useToast()
  const ask = useAsk()
  const [items, setItems] = useState<LibItem[] | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [selId, setSelId] = useState<string | null>(null)
  const [bindTo, setBindTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [slot, setSlot] = useState<HTMLElement | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  /* 音色库（只读）：角色没上传声音时，出片用的是所选音色的试听样本 */
  const [voices, setVoices] = useState<{ key: string; name: string; sample_url?: string | null; duration_sec?: number | null }[]>([])
  /* 角色的声音变了（别处上传 / 替换）就重新拉一次，绑定数跟着对 */
  const audioSig = characters.map((c) => `${c.id}:${c.audio_url || ''}`).join('|')

  useEffect(() => {
    setSlot(document.querySelector<HTMLElement>('.sh-audio-slot'))
  }, [])

  useEffect(() => {
    let alive = true
    get<{ items: { key: string; name: string; sample_url?: string | null; duration_sec?: number | null }[] }>(
      `/projects/${projectId}/voices`,
    )
      .then((out) => {
        if (alive) setVoices(out.items || [])
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [projectId])

  useEffect(() => {
    let alive = true
    get<{ items: LibItem[] }>(`/projects/${projectId}/audio-library`)
      .then((out) => {
        if (!alive) return
        setItems(out.items)
        setLoadErr('')
      })
      .catch((e) => {
        if (!alive) return
        const msg = (e as Error)?.message || ''
        setLoadErr(
          /404|Not Found|不存在/.test(msg)
            ? '音频库要等后端重启后才能用：双击 _check_and_run.cmd 重启后端，再刷新这一页'
            : errText('读取音频库', e),
        )
      })
    return () => {
      alive = false
    }
  }, [projectId, audioSig])

  /* 11-27（用户截图：「音频 10」点进来是空的）：角色已经配好的配音样音也列出来，和 SHUO 一样每个角色一条。
     这条只读：样音文件出片时不会被当成别的角色的声音参考（见 voice_ref.py 的 _looks_like_tts），
     所以不给「绑定到别的角色」，要同一个声音就给那个角色选同一个音色。 */
  const libUrls = new Set((items || []).map((x) => x.url))
  const ttsItems: LibItem[] = characters
    .filter((c) => !!c.audio_url && !uploadedVoiceUrl(c) && !libUrls.has(c.audio_url))
    .map((c) => ({
      id: `tts:${c.id}`,
      url: c.audio_url as string,
      name: c.name,
      seconds: c.audio_seconds ?? null,
      at: null,
      from_character: true,
      source: 'tts' as const,
      bound: [{ id: c.id, name: c.name }],
    }))
  /* 11-27：没上传声音的角色，出片用的是所选音色的试听样本（voice_ref.py：upload 优先，其次 voice_key）。
     同一个音色几个角色共用时只列一条、绑定数算几个。只读：换音色到角色详情里选。 */
  const shownUrls = new Set([...libUrls, ...ttsItems.map((x) => x.url)])
  const byVoice = new Map<string, ProjectAsset[]>()
  for (const c of characters) {
    if (uploadedVoiceUrl(c) || !c.voice_key) continue
    byVoice.set(c.voice_key, [...(byVoice.get(c.voice_key) || []), c])
  }
  const voiceItems: LibItem[] = []
  for (const [key, who] of byVoice) {
    const v = voices.find((x) => x.key === key)
    if (!v?.sample_url || shownUrls.has(v.sample_url)) continue
    voiceItems.push({
      id: `voice:${key}`,
      url: v.sample_url,
      name: who.map((c) => c.name).join('、'),
      voice_name: v.name || key,
      seconds: v.duration_sec ?? null,
      at: null,
      from_character: true,
      source: 'voice',
      bound: who.map((c) => ({ id: c.id, name: c.name })),
    })
  }
  const list = [...(items || []), ...ttsItems, ...voiceItems]
  const sel = list.find((x) => x.id === selId) || list[0] || null
  const listCount = list.length

  useEffect(() => {
    onCount?.(listCount)
  }, [listCount, onCount])

  async function upload(file: File) {
    const ext = (file.name.split('.').pop() || '').toLowerCase()
    if (!AUDIO_EXT.includes(ext)) {
      toast.err(`这个文件格式用不了：请换成 ${AUDIO_EXT.join(' / ')} 格式的音频`)
      return
    }
    if (file.size > AUDIO_MAX_MB * 1024 * 1024) {
      toast.err(`文件太大了（超过 ${AUDIO_MAX_MB}MB）：剪成 10–30 秒再传就够用`)
      return
    }
    setBusy(true)
    try {
      const form = new FormData()
      form.append('file', file)
      const up = await post<{ asset: Asset }>('/assets/upload', form)
      const out = await post<{ items: LibItem[]; item: LibItem }>(`/projects/${projectId}/audio-library`, {
        url: up.asset.cdn_url || up.asset.url,
        name: file.name.replace(/\.[^.]+$/, '').slice(0, 40),
        seconds: up.asset.duration_sec ?? null,
      })
      setItems(out.items)
      if (out.item?.id) setSelId(out.item.id)
      toast.ok('已加入项目音频库，可以在右侧绑定到角色')
    } catch (e) {
      toast.err(errText('上传音频', e))
    } finally {
      setBusy(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  async function bind(item: LibItem) {
    const who = characters.find((c) => c.id === bindTo)
    if (!who) return
    if (uploadedVoiceUrl(who) && who.audio_url !== item.url) {
      const yes = await ask.confirm({
        title: `替换「${who.name}」的声音参考？`,
        body: `「${who.name}」已经有一段声音参考，换成「${item.name}」后，之后出片按新的声音来。原来那段如果在音频库里，还能再换回去。`,
        okText: '替换',
      })
      if (!yes) return
    }
    setBusy(true)
    try {
      const out = await patch<{ asset: ProjectAsset }>(`/projects/${projectId}/assets/${who.id}`, {
        audio_url: item.url,
        audio_seconds: item.seconds,
      })
      onAssetSaved(out.asset)
      setBindTo('')
      toast.ok(`已把「${item.name}」设为「${who.name}」的声音参考`)
    } catch (e) {
      toast.err(errText('绑定声音', e))
    } finally {
      setBusy(false)
    }
  }

  async function remove(item: LibItem) {
    const yes = await ask.confirm({
      title: `从音频库移除「${item.name}」？`,
      body: item.bound.length
        ? `只是从音频库里拿掉。已经用它做声音参考的角色（${item.bound.map((b) => b.name).join('、')}）不受影响，出片照旧用这段声音。`
        : '只是从音频库里拿掉，不影响任何角色。',
      okText: '移除',
      danger: true,
    })
    if (!yes) return
    setBusy(true)
    try {
      const out = await del<{ items: LibItem[] }>(`/projects/${projectId}/audio-library/${item.id}`)
      setItems(out.items)
      setSelId(null)
      toast.ok('已从音频库移除')
    } catch (e) {
      toast.err(errText('移除音频', e))
    } finally {
      setBusy(false)
    }
  }

  const detail = sel ? (
    <div className="sh-audio-detail">
      <audio key={sel.url} className="sh-audio-player" controls preload="metadata" src={mediaUrl(sel.url)} />
      <div className="sh-audio-detail-name">
        <b>{sel.name}</b>
        {sel.from_character ? <span className="tag">{sel.source === 'tts' ? '角色配音' : sel.source === 'voice' ? '音色' : '来自角色'}</span> : <span className="tag lib">音频素材</span>}
        {secText(sel.seconds) ? <span className="sec">{secText(sel.seconds)}</span> : null}
      </div>
      <div className="sh-audio-detail-row">
        <span className="k">已绑定</span>
        <span>{sel.bound.length ? sel.bound.map((b) => b.name).join('、') : '还没有角色用这段声音'}</span>
      </div>
      {sel.source === 'voice' ? (
        <div className="sh-audio-note">
          这是音色库里的「{sel.voice_name || sel.name}」试听样本，{sel.bound.map((b) => b.name).join('、')}出片时用它当声音参考。想让别的角色也用这个声音，在那个角色详情里选同一个音色；想换成自己的声音，点左上「上传音频」再绑定。
        </div>
      ) : sel.source === 'tts' ? (
        <div className="sh-audio-note">
          这是给「{sel.bound[0]?.name || sel.name}」配的样音。想让别的角色也用这个声音，在那个角色详情里选同一个音色就行。
        </div>
      ) : (
        <>
        <label className="sh-audio-detail-k" htmlFor="sh-audio-bind">绑定人物</label>
        <select
          id="sh-audio-bind"
          className="sh-audio-select"
          value={bindTo}
          disabled={busy || characters.length === 0}
          onChange={(e) => setBindTo(e.target.value)}
        >
          <option value="">{characters.length ? '请选择人物' : '还没有角色'}</option>
          {characters.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
              {c.audio_url === sel.url ? '（已绑定）' : c.audio_url ? '（已有别的声音）' : ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="sh-audio-btn pri"
          disabled={busy || !bindTo || characters.find((c) => c.id === bindTo)?.audio_url === sel.url}
          title="出片时用这段声音当这个角色的声音参考"
          onClick={() => void bind(sel)}
        >
          设为角色声音参考
        </button>
        </>
      )}
      {sel.source === 'tts' || sel.source === 'voice' ? (
        <div className="sh-audio-note">换音色或重新配音请到角色详情里操作。</div>
      ) : sel.from_character ? (
        <div className="sh-audio-note">这是角色自己上传的声音，要替换或去掉请在角色详情的「⋯」里操作。</div>
      ) : (
        <button type="button" className="sh-audio-btn danger" disabled={busy} onClick={() => void remove(sel)}>
          <IconTrash size={13} />
          移除项目
        </button>
      )}
    </div>
  ) : (
    <div className="sh-side-empty">
      {items === null ? '正在读取音频库…' : '还没有音频。点左上「上传音频」加一段，再绑定到角色当声音参考'}
    </div>
  )

  return (
    <div className="sh-audio-lib">
      <div className="sh-audio-lib-bar">
        <span className="tip">项目音频素材：绑定到角色后，出片时当这个角色的声音参考</span>
        <span className="sf-grow" />
        <button type="button" className="sh-ws-ghost" disabled={busy} onClick={() => fileRef.current?.click()}>
          <IconUpload size={12} />
          {busy ? '处理中…' : '上传音频'}
        </button>
        <input
          ref={fileRef}
          type="file"
          hidden
          accept=".mp3,.wav,.m4a,.aac,.ogg,audio/mpeg,audio/wav,audio/x-wav,audio/mp4,audio/aac,audio/ogg"
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void upload(f)
          }}
        />
      </div>
      {loadErr ? <div className="sh-audio-err">{loadErr}</div> : null}
      <div className="sh-audio-grid">
        {list.map((item) => (
          <div
            key={item.id}
            role="button"
            tabIndex={0}
            className={`sh-audio-card${sel?.id === item.id ? ' on' : ''}`}
            onClick={() => setSelId(item.id)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                setSelId(item.id)
              }
            }}
          >
            <div className="sh-audio-card-ic">
              <VoicePlayButton url={item.url} label={item.name} size="md" />
            </div>
            <div className="sh-audio-card-body">
              <div className="n">
                <b>{item.name}</b>
                {item.from_character ? <span className="tag">{item.source === 'tts' ? '角色配音' : item.source === 'voice' ? '音色' : '来自角色'}</span> : <span className="tag lib">音频素材</span>}
              </div>
              <div className="s">
                {item.source === 'voice'
                  ? `音色：${item.voice_name || ''}`
                  : item.bound.length ? `已绑定 ${item.bound.length} 个角色` : '还没绑定角色'}
                {secText(item.seconds) ? ` · ${secText(item.seconds)}` : ''}
              </div>
            </div>
          </div>
        ))}
      </div>
      {slot ? createPortal(detail, slot) : null}
    </div>
  )
}
