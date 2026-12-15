/* 剧本工作台 · 底部时间轴的一张片段卡（从 ComicWorkspace 的 clips.map 里抽出来）。
   - props 只收原始值（字符串 / 数字 / 布尔）和工作台里包好的稳定回调，配合 memo：
     整页重渲染（打字、轮询进度、切别的片段）时，没变化的卡片直接跳过，不再重算 JSX。
   - 失败抖一下 / 完成闪一下只在状态「刚变成」时触发（useJustBecame），打开页面时已经失败 / 已完成的卡不动。
     样式 .sf-just-failed / .sf-just-done 在 styles/motion.css。
   - 进度条走 transform（lib/taskProgress.progressGlideStyle + .sf-m-fill，translateX(进度-100%)），和任务中心同一种写法；轨道 .sf-clip-progress 本身 overflow:hidden。 */
import { memo, type MouseEvent as ReactMouseEvent } from 'react'
import { mediaUrl, thumbUrl } from '../../lib/api'
import { useJustBecame } from '../../lib/useJustBecame'
import { progressGlideStyle } from '../../lib/taskProgress'
import ClipCharacterCheck, { type CharacterCheck } from '../../components/ClipCharacterCheck'

export type ClipCardFeedbackKind = '' | 'run' | 'state' | 'stale'

export interface ClipTimelineCardProps {
  clipIndex: number
  clipNumber: number
  /** 后端 clip id；还没建 clip 时为空 */
  clipId: string
  projectId: string
  /** clip.video_status（ready / failed / rendering / stale …），用来判断「刚失败 / 刚出完」 */
  videoStatus: string
  versionCount: number
  on: boolean
  playing: boolean
  ready: boolean
  picked: boolean
  previewVideo: string
  firstFrameUrl: string
  posterUrl: string
  posterName: string
  showUnrendered: boolean
  fragmentCount: number
  durationText: string
  stateText: string
  cardTitle: string
  feedbackKind: ClipCardFeedbackKind
  /** run 时是阶段文案；state 时是 st.text */
  feedbackText: string
  /** state 时的色调（st.tone） */
  feedbackTone: string
  feedbackTitle: string
  /** run 时显示的百分比，0 不显示 */
  feedbackPercent: number
  showProgress: boolean
  progress: number
  progressLabel: string
  progressValueText: string
  progressTitle: string
  busy: boolean
  /** 11-27：出片后本地检查发现的问题（疑似烧进字幕、镜头没切），空串不显示 */
  qaWarn: string
  /** 卡片上的短标签，如「疑似字幕」「镜头没切」 */
  qaLabel: string
  charCheck: CharacterCheck | undefined
  charChecking: boolean
  onHoverEnter: (clipId: string, clipNumber: number, rect: DOMRect) => void
  onHoverLeave: () => void
  onSelect: (clipIndex: number, mods?: { ctrl?: boolean; shift?: boolean }) => void
  onOpenMenu: (clipIndex: number, x: number, y: number) => void
  onTogglePick: (clipId: string, checked: boolean) => void
  onCharChanged: () => void
}

function ClipTimelineCard({
  clipIndex,
  clipNumber,
  clipId,
  projectId,
  videoStatus,
  versionCount,
  on,
  playing,
  ready,
  picked,
  previewVideo,
  firstFrameUrl,
  posterUrl,
  posterName,
  showUnrendered,
  fragmentCount,
  durationText,
  stateText,
  cardTitle,
  feedbackKind,
  feedbackText,
  feedbackTone,
  feedbackTitle,
  feedbackPercent,
  showProgress,
  progress,
  progressLabel,
  progressValueText,
  progressTitle,
  busy,
  qaWarn,
  qaLabel,
  charCheck,
  charChecking,
  onHoverEnter,
  onHoverLeave,
  onSelect,
  onOpenMenu,
  onTogglePick,
  onCharChanged,
}: ClipTimelineCardProps) {
  const justFailed = useJustBecame<string>(videoStatus, 'failed')
  const justReady = useJustBecame<string>(videoStatus, 'ready')
  const no = String(clipNumber).padStart(2, '0')
  const enter = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!clipId || versionCount < 2) return
    onHoverEnter(clipId, clipNumber, event.currentTarget.getBoundingClientRect())
  }
  return (
    <div className="sf-clip-slot" data-clip-id={clipId || undefined} onMouseEnter={enter} onMouseLeave={onHoverLeave}>
      <button
        className={`sf-clip${on ? ' on' : ''}${playing ? ' playing' : ''}${ready ? ' ready' : ''}${previewVideo ? '' : ' blank'}${picked ? ' picked' : ''}${justFailed ? ' sf-just-failed' : ''}${justReady ? ' sf-just-done' : ''}`}
        onClick={(e) => onSelect(clipIndex, { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey })}
        aria-current={on ? 'true' : undefined}
        aria-label={`片段 ${clipNumber}，${stateText}`}
        onContextMenu={(e) => {
          e.preventDefault()
          onOpenMenu(clipIndex, e.clientX, e.clientY)
        }}
        title={cardTitle}
      >
        {previewVideo ? (
          <video
            key={previewVideo}
            className="sf-clip-img"
            src={`${mediaUrl(previewVideo).split('#')[0]}#t=0.001`}
            preload="metadata"
            muted
            playsInline
            aria-hidden="true"
          />
        ) : null}
        {!previewVideo && firstFrameUrl ? (
          <img
            className="sf-clip-img"
            src={thumbUrl(firstFrameUrl, 240)}
            alt=""
            loading="lazy"
            decoding="async"
            aria-hidden="true"
          />
        ) : null}
        {posterUrl ? (
          <img
            className="sf-clip-img sf-clip-poster"
            src={thumbUrl(posterUrl, 240)}
            alt=""
            loading="lazy"
            decoding="async"
            aria-hidden="true"
          />
        ) : null}
        {showUnrendered ? (
          <span className="sf-clip-unrendered" title={posterUrl ? `缩略图是素材「${posterName}」，这一段还没出片` : '这一段还没出片'}>未出片</span>
        ) : null}
        <span className="sf-clip-n">{no}</span>
        {fragmentCount > 1 ? (
          <span className="sf-clip-badge">{fragmentCount} 镜</span>
        ) : null}
        <span className="sf-clip-t">{durationText}</span>
        {versionCount > 1 || qaWarn ? (
          <span className="sf-clip-marks">
            {qaWarn ? (
              <span className="sf-clip-mark warn" title={`${qaWarn}。只是提醒，没有挡出片；要改就重出这一段`}>
                {qaLabel || '待复核'}
              </span>
            ) : null}
            {versionCount > 1 ? (
              <span className="sf-clip-mark" title={`这一段出过 ${versionCount} 版成片，鼠标停在卡片上可以选版本，也可在预览区左右切换`}>
                {versionCount} 版
              </span>
            ) : null}
          </span>
        ) : null}
        {feedbackKind === 'run' ? (
          <span className="sf-clip-feedback run">
            {feedbackText}
            {feedbackPercent > 0 ? <b>{feedbackPercent}%</b> : null}
          </span>
        ) : feedbackKind === 'state' ? (
          <span className={`sf-clip-feedback ${feedbackTone}`} title={feedbackTitle || undefined}>{feedbackText}</span>
        ) : feedbackKind === 'stale' ? (
          <span className="sf-clip-feedback warn" title="提示词已过期，请重新生成">提示词过期</span>
        ) : null}
        {showProgress ? (
          <span
            className={`sf-clip-progress${progress === 0 ? ' pending' : ''}`}
            role="progressbar"
            aria-label={`片段 ${clipNumber} · ${progressLabel}`}
            aria-valuemin={0}
            aria-valuemax={100}
            {...(progress > 0 ? { 'aria-valuenow': progress } : {})}
            aria-valuetext={progressValueText}
            title={progressTitle || undefined}
          >
            {progress > 0 ? <i className="sf-m-fill is-striped" style={progressGlideStyle(progress, true)} /> : <i style={{ width: '28%' }} />}
          </span>
        ) : null}
        {busy ? <span className="sf-clip-busy" title="优化中…" /> : null}
      </button>
      {clipId ? (
        <input
          type="checkbox"
          className="sf-clip-pickmark"
          aria-label={`勾选片段 ${clipNumber}`}
          checked={picked}
          onPointerDown={(event) => event.stopPropagation()}
          onChange={(event) => onTogglePick(clipId, event.currentTarget.checked)}
        />
      ) : null}
      {clipId && charCheck ? (
        <ClipCharacterCheck
          check={charCheck}
          projectId={projectId}
          clipId={clipId}
          clipLabel={`片段 ${no} `}
          checking={charChecking}
          onChanged={onCharChanged}
        />
      ) : null}
    </div>
  )
}

export default memo(ClipTimelineCard)
