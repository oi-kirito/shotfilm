import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import Modal from '../../components/Modal'
import { type ClipCheck, pictureGroups, pictureMessage } from './episodeChecks'

const tabs = { all: '全部', pictures: '参考图', prompt: '提示词', timing: '台词时长' }
type Tab = keyof typeof tabs

export default function EpisodeChecksDialog({ items, episodeIndex, edited, onLocate, onSelect, onAsset, onClose }: {
  items: ClipCheck[]
  episodeIndex?: number
  edited: boolean
  onLocate: (clipId: string) => void
  onSelect: (clipIds: string[]) => void
  onAsset: (assetId: string) => void
  onClose: () => void
}) {
  const [tab, setTab] = useState<Tab>('all')
  const panel = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // 按初始清单定高，切换到较短的分类时让筛选按钮留在原位。
    const box = panel.current
    if (box) box.style.height = box.offsetHeight + 'px'
  }, [])
  const pictures = pictureGroups(items)
  const prompts = items.filter(item => item.promptIssue)
  const timing = items.filter(item => item.timing.length)
  const counts = { all: items.length, pictures: pictures.length, prompt: prompts.length, timing: timing.length }
  const visible = tab === 'prompt' ? prompts : tab === 'timing' ? timing : items
  const help = {
    all: '按片段查看提醒。实际用图和顺序请查看「图片核对」。',
    pictures: '同一问题只列一次。点片段编号定位，点「查看素材」修改。',
    prompt: '可在时间轴上检查并更新缺失或过期的提示词。',
    timing: '按常用语速估算。H3 使用完整提示词中的对白和切点，其他格式使用分镜原文。',
  }
  const assetButton = (issue: ClipCheck['pictures'][number]) => {
    const asset = issue.asset
    if (!asset || issue.kind === 'look') return null
    return <button type="button" onClick={() => onAsset(asset.id)} aria-label={`查看素材 ${asset.name}`}>查看素材</button>
  }
  return (
    <Modal open width={610} title={`出片检查${episodeIndex ? ' · 第 ' + episodeIndex + ' 集' : ''}`} onClose={onClose}>
      <div ref={panel} className="sh-episode-checks">
        <div className="check-tabs" role="group" aria-label="筛选出片提醒">
          {(Object.keys(tabs) as Tab[]).map(key => (counts[key] || key === tab || key === 'all') ? (
            <button key={key} type="button" aria-pressed={tab === key} onClick={() => setTab(key)}>
              {tabs[key]} <span>{counts[key]}{key === 'pictures' ? ' 项' : ' 段'}</span>
            </button>
          ) : null)}
        </div>
        <div className="check-results" key={tab} role="region" aria-label={tabs[tab] + '提醒'} tabIndex={0}>
          <p role="status">{counts[tab] ? help[tab] : '已没有待检查项。'}</p>
          {edited && <p className="check-unsaved">当前编辑尚未保存，素材引用以保存后的结果为准。</p>}
          {tab === 'prompt' && prompts.length > 1 && (
            <button type="button" className="check-select" onClick={() => onSelect(prompts.map(item => item.clip.id))}>
              在时间轴选中这 {prompts.length} 段
            </button>
          )}
          {tab === 'pictures' ? pictures.map(({ key, issue, clips }) => (
            <section key={key}>
              <div className="check-asset-title"><strong>{pictureMessage(issue)}</strong>{assetButton(issue)}</div>
              <div className="check-affected">
                <span>涉及 {clips.size} 段</span>
                {[...clips].map(([number, id]) => (
                  <button key={id} type="button" aria-label={'定位片段 ' + number} onClick={() => onLocate(id)}>{number}</button>
                ))}
              </div>
            </section>
          )) : visible.map(({ clip, number, promptIssue, timing, pictures }) => (
            <section key={clip.id}>
              <button type="button" className="check-locate" onClick={() => onLocate(clip.id)}>
                <strong>片段 {number}</strong>
                <span>{clip.title}</span>
                <span>查看片段 <ChevronRight size={14} aria-hidden /></span>
              </button>
              <ul>
                {tab !== 'timing' && promptIssue && <li>{promptIssue}</li>}
                {tab !== 'prompt' && timing.map(note => <li key={note}>{note}</li>)}
                {tab === 'all' && pictures.map(issue => (
                  <li key={issue.kind + (issue.asset?.id || '')}>
                    <span>{pictureMessage(issue)}</span>{assetButton(issue)}
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      </div>
    </Modal>
  )
}
