import type { MouseEvent } from 'react'
import { useState } from 'react'
import { del, downloadFile, mediaUrl, patch, thumbUrl, videoUrl } from '../lib/api'
import { assetTitle } from '../lib/assetDisplay'
import { useToast } from '../lib/store'
import { formatSec, formatTime } from '../lib/format'
import type { Asset } from '../lib/types'
import Lightbox from './Lightbox'
import { IconDownload, IconExpand, IconStar, IconTrash } from './Icons'

/* 11-26 打磨16：后端回英文（Failed to fetch 等）时换成一句人话 */
function humanMsg(e: unknown, fallback: string) {
  const msg = (e as Error)?.message || ''
  return /[\u4e00-\u9fff]/.test(msg) ? msg : fallback
}

export default function AssetCard({
  asset,
  onChanged,
  onClick,
  selectable,
  selected,
}: {
  asset: Asset
  onChanged?: () => void
  onClick?: (a: Asset) => void
  selectable?: boolean
  selected?: boolean
}) {
  const toast = useToast()
  const url = mediaUrl(asset.cdn_url || asset.url)
  // 卡片只显示几百像素：走按需缩略图，别为一张缩略图下 800KB 的原图
  const thumb = thumbUrl(asset.thumbnail_url || asset.cdn_url || asset.url, 400)
  const isVideo = asset.type === 'video'
  const isAudio = asset.type === 'audio'
  const playUrl = isVideo ? videoUrl(asset.cdn_url || asset.url) : url
  /* 放大查看：图片看原图、视频带控件放大播 */
  const [zoom, setZoom] = useState(false)

  async function toggleFav(e: MouseEvent) {
    e.stopPropagation()
    try {
      await patch(`/assets/${asset.id}`, { is_favorited: !asset.is_favorited })
      onChanged?.()
    } catch (err) {
      toast.err(humanMsg(err, '收藏没改成：连不上后端，请稍后重试'))
    }
  }

  async function trash(e: MouseEvent) {
    e.stopPropagation()
    try {
      await del(`/assets/${asset.id}`)
      toast.ok('已移入回收站')
      onChanged?.()
    } catch (err) {
      toast.err(humanMsg(err, '没删成：连不上后端，请稍后重试'))
    }
  }

  async function download(e: MouseEvent) {
    e.stopPropagation()
    if (!url) return
    try {
      if (await downloadFile(url, asset.title || asset.id)) toast.ok('素材已保存')
    } catch (error) {
      toast.err(humanMsg(error, '下载没成功：连不上后端，请稍后重试'))
    }
  }

  const meta = [
    asset.source_model_label || asset.source_model,
    asset.width && asset.height ? `${asset.width}×${asset.height}` : null,
    isAudio && asset.duration_sec ? formatSec(asset.duration_sec) : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <>
      <div
        className="sf-asset sf-clickable"
        onClick={() => onClick?.(asset)}
        style={selected ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 2px var(--accent-soft)' } : undefined}
      >
        <div className={`sf-asset-media${isAudio ? ' audio' : ''}`}>
          {isVideo ? (
            <video src={playUrl} muted loop playsInline preload="metadata" />
          ) : isAudio && url ? (
            <div className="sf-asset-audio" onClick={(e) => e.stopPropagation()}>
              <div className="sf-asset-audio-label">
                <span>音频</span>
                <span>{asset.duration_sec ? formatSec(asset.duration_sec) : ''}</span>
              </div>
              <audio src={playUrl} controls preload="metadata" />
            </div>
          ) : thumb ? (
            <img src={thumb} alt={asset.title || ''} loading="lazy" decoding="async" />
          ) : (
            <span className="ph">◫</span>
          )}

          {selectable && (
            <div
              className="sf-tag accent"
              style={{ position: 'absolute', left: 7, top: 7, opacity: selected ? 1 : 0.75 }}
            >
              {selected ? '已选' : '选择'}
            </div>
          )}

          <div className="sf-asset-acts">
            {url && !isAudio ? (
              <button
                className="sf-iconbtn"
                title={isVideo ? '放大播放' : '放大查看'}
                onClick={(e) => {
                  e.stopPropagation()
                  setZoom(true)
                }}
              >
                <IconExpand size={13} />
              </button>
            ) : null}
            <button
              className={`sf-iconbtn${asset.is_favorited ? ' on' : ''}`}
              title={asset.is_favorited ? '取消收藏' : '收藏'}
              onClick={toggleFav}
            >
              <IconStar size={13} />
            </button>
            <button className="sf-iconbtn" title="下载" onClick={download}>
              <IconDownload size={13} />
            </button>
            <button className="sf-iconbtn" title="删除" onClick={trash}>
              <IconTrash size={13} />
            </button>
          </div>
        </div>

        <div className="sf-asset-body">
          <div className="sf-asset-title">{assetTitle(asset)}</div>
          <div className="sf-asset-meta">
            <span>{meta || asset.type}</span>
            <span style={{ marginLeft: 'auto' }}>{formatTime(asset.created_at)}</span>
          </div>
        </div>
      </div>

      <Lightbox
        open={zoom}
        src={playUrl}
        kind={isVideo ? 'video' : 'image'}
        title={asset.title || ''}
        onClose={() => setZoom(false)}
      />
    </>
  )
}
