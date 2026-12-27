import { Video } from 'lucide-react'
import { videoDraftSummary } from '../lib/canvasShot'
import type { CanvasGraphNodeData } from '../lib/types'

export default function CanvasVideoDraft({ data }: { data: CanvasGraphNodeData }) {
  const { heading, body } = videoDraftSummary(data)
  return (
    <div className="sf-video-draft" role="group" aria-label="视频草稿">
      <div className="sf-video-draft-meta"><Video size="1.15em" />待生成<span>{Number(data.params?.duration || 5)} 秒</span></div>
      {heading && <strong>{heading}</strong>}
      <div className="sf-video-draft-body">{body}</div>
    </div>
  )
}
