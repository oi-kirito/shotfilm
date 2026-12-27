import { useEffect, useState } from 'react'
import { mediaUrl } from './api'
import type { ProjectAsset, Voice } from './types'

/*
 * 素材卡 / 详情大图 / 画布节点上的「试听声音」共用一个播放器：
 * 同一时间只播一个，播新的就停掉旧的；只播已有的音频文件（角色自己的配音 / 音色库内置样音），
 * 绝不为了试听去调 TTS。
 */

type Listener = (url: string) => void

let el: HTMLAudioElement | null = null
let current = ''
const listeners = new Set<Listener>()
/* 自带 <audio> 的组件（选音色弹窗要显示播放进度，不能直接用这里的播放器）登记一个「停下」回调：
   这里开始播时叫它们停；它们开始播之前调 stopVoice()。这样全站同一时间只响一个声音。 */
const externals = new Set<() => void>()

export function registerExternalPlayer(stop: () => void): () => void {
  externals.add(stop)
  return () => {
    externals.delete(stop)
  }
}

function emit(url: string) {
  current = url
  for (const fn of listeners) fn(url)
}

function audio(): HTMLAudioElement {
  if (!el) {
    el = new Audio()
    el.preload = 'none'
    el.onended = () => emit('')
    el.onerror = () => emit('')
  }
  return el
}

export function stopVoice(url?: string) {
  if (url && url !== current) return
  if (el) el.pause()
  if (current) emit('')
}

/** 播放 / 暂停 url；返回 play() 的 Promise，失败时状态复原并把错误抛给调用方 */
export async function toggleVoice(url: string): Promise<void> {
  if (!url) return
  const a = audio()
  if (current === url) {
    a.pause()
    emit('')
    return
  }
  a.pause()
  for (const stop of externals) stop()
  emit(url)
  try {
    a.src = mediaUrl(url)
    a.currentTime = 0
    await a.play()
  } catch (e) {
    if (current !== url && (e as Error)?.name === 'AbortError') return
    if (current === url) emit('')
    throw e
  }
}

/** 当前这个 url 是否正在播 */
export function useVoicePlaying(url: string | null | undefined): boolean {
  const [playing, setPlaying] = useState(() => !!url && current === url)
  useEffect(() => {
    const fn: Listener = (u) => setPlaying(!!url && u === url)
    listeners.add(fn)
    fn(current)
    return () => {
      listeners.delete(fn)
    }
  }, [url])
  return playing
}

export function uploadedVoiceUrl(asset: Pick<ProjectAsset, 'audio_url' | 'voice_ref_source'> & { audio_asset_id?: string | null }) {
  const url = asset.audio_url
  if (!url) return null
  if (asset.voice_ref_source !== undefined) return asset.voice_ref_source === 'upload' ? url : null
  // 老项目接口没有来源标记，与后端 uploaded_voice_url 使用同一判定。
  return asset.audio_asset_id || /\/generated\/(?:[^/]+\/)*voice_[^/]*$/.test(url.split(/[?#]/, 1)[0]) ? null : url
}

export function assetVoiceSource(
  asset: ProjectAsset,
  voices: Voice[],
  stageVoice?: string | null,
): { url: string; label: string } | null {
  if (asset.kind !== 'character') return null
  const upload = !stageVoice && uploadedVoiceUrl(asset)
  if (upload) return { url: upload, label: '上传的声音' }
  const key = stageVoice || asset.voice_key
  if (!key) return null
  const voice = voices.find(v => v.key === key)
  return { url: voice?.sample_url || '', label: voice?.name || key }
}
