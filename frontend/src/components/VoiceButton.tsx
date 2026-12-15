import { useEffect, useRef, useState } from 'react'
import { IconMic } from './Icons'

/* Web Speech API 不在 TS 的 DOM 类型里，这里只声明用得到的部分 */
type SpeechRec = {
  lang: string
  continuous: boolean
  interimResults: boolean
  start: () => void
  stop: () => void
  onresult: ((e: SpeechResultEvent) => void) | null
  onend: (() => void) | null
  onerror: ((e: { error?: string }) => void) | null
}
type SpeechResultEvent = {
  resultIndex: number
  results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }>
}

function getCtor(): (new () => SpeechRec) | null {
  if (typeof window === 'undefined') return null
  const w = window as unknown as Record<string, unknown>
  return (w.SpeechRecognition || w.webkitSpeechRecognition) as (new () => SpeechRec) | null
}

/**
 * 语音输入按钮。走浏览器自带的 Web Speech API（Chrome 背后是云端识别）。
 *
 * 只把**最终**识别结果按段追加给父组件：中间结果会不停改写，
 * 若每帧都回填，用户边说话边手动补字就会被冲掉。
 * 不支持的浏览器里按钮直接置灰并写明原因，而不是假装能用。
 */
export default function VoiceButton({
  onText,
  className = '',
  title,
}: {
  /** 每次识别出一段最终文本回调一次，父组件负责追加 */
  onText: (text: string) => void
  className?: string
  title?: string
}) {
  const [listening, setListening] = useState(false)
  const [supported] = useState(() => !!getCtor())
  const recRef = useRef<SpeechRec | null>(null)
  // 「用户还想听」的意图。引擎会自己静默掐断，要据此决定续不续
  const wantRef = useRef(false)
  const cbRef = useRef(onText)
  cbRef.current = onText

  useEffect(
    () => () => {
      wantRef.current = false
      try {
        recRef.current?.stop()
      } catch {
        /* 已经停了 */
      }
    },
    [],
  )

  function stop() {
    wantRef.current = false
    try {
      recRef.current?.stop()
    } catch {
      /* 已经停了 */
    }
    setListening(false)
  }

  function start() {
    const Ctor = getCtor()
    if (!Ctor) return
    let rec: SpeechRec
    try {
      rec = new Ctor()
    } catch {
      return
    }
    rec.lang = 'zh-CN'
    rec.continuous = true
    rec.interimResults = true
    rec.onresult = (e) => {
      let add = ''
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i]
        if (r.isFinal) add += r[0]?.transcript || ''
      }
      if (add) cbRef.current(add)
    }
    rec.onerror = (e) => {
      // 用户拒绝麦克风 / 识别服务不可用：别再自动重启，否则会反复弹权限框
      if (e?.error === 'not-allowed' || e?.error === 'service-not-allowed') wantRef.current = false
      setListening(false)
    }
    rec.onend = () => {
      if (!wantRef.current) {
        setListening(false)
        return
      }
      // continuous 也会被引擎自己掐断，想继续听就续上
      try {
        rec.start()
      } catch {
        wantRef.current = false
        setListening(false)
      }
    }
    recRef.current = rec
    wantRef.current = true
    try {
      rec.start()
      setListening(true)
    } catch {
      wantRef.current = false
      setListening(false)
    }
  }

  return (
    <button
      type="button"
      className={`sf-chip-btn sf-voice${listening ? ' on' : ''}${className ? ' ' + className : ''}`}
      onClick={() => (listening ? stop() : start())}
      disabled={!supported}
      title={supported ? title || '语音输入（点一下开始，再点结束）' : '当前浏览器不支持语音输入，请用 Chrome'}
      aria-pressed={listening}
    >
      <IconMic size={14} />
      {listening ? '聆听中' : '语音'}
    </button>
  )
}
