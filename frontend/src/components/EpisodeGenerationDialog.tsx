import { useEffect, useRef, useState } from 'react'
import Modal from './Modal'

export type EpisodeGenerationTarget = {
  episodeId: string
  mode: 'continue' | 'range' | 'all' | 'revised'
  start: number
  end: number
  count: number
  selection?: boolean
  revised?: { index: number; title: string; reason: string }[]
  fragmentIds?: string[]
  indexes?: number[]
}

export type EpisodeGenerationOptions = {
  fresh: false
  reuse_prompts: boolean
  start_clip_index?: number
  fragment_ids?: string[]
  follow_chain?: false
}

export default function EpisodeGenerationDialog({ target, onClose, onSubmit }: {
  target: EpisodeGenerationTarget
  onClose: () => void
  onSubmit: (options: EpisodeGenerationOptions) => Promise<boolean>
}) {
  const [rewrite, setRewrite] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const resume = target.mode === 'continue'
  const revised = target.mode === 'revised'
  const scopedResume = resume && target.fragmentIds !== undefined
  const selected = target.selection === true
  const explicitScope = selected || revised || scopedResume
  const title = selected ? `生成所选 ${target.count} 个分镜`
    : revised ? '重生成已修订分镜' : resume ? '继续生成未完成分镜' : target.mode === 'all'
      ? '重新生成整集' : `从第 ${target.start} 镜重新生成`

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !pending.current) onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  async function submit() {
    if (pending.current) return
    if (explicitScope && !target.fragmentIds?.length) {
      setError(`${selected ? '所选' : revised ? '修订' : '待补齐'}分镜列表为空，请关闭后刷新重试。`)
      return
    }
    pending.current = true
    setSubmitting(true)
    setError('')
    try {
      const accepted = await onSubmit({
        fresh: false,
        reuse_prompts: revised || resume || !rewrite,
        ...(explicitScope ? { fragment_ids: target.fragmentIds, follow_chain: false as const }
          : resume ? {} : { start_clip_index: target.start }),
      })
      if (accepted) onClose()
      else setError('未能提交，请检查任务状态后重试。')
    } catch (cause) {
      setError(cause instanceof Error && /[\u4e00-\u9fff]/.test(cause.message) ? cause.message : '提交失败：连不上后端或后端出错了，请稍后重试。')
    } finally {
      pending.current = false
      setSubmitting(false)
    }
  }

  /* 11-26 打磨16：确认框里写清楚花不花钱（原来只说处理哪几镜，新手不知道点了要花钱）。不是 hook，每次渲染现算 */
  const costNote = revised
    ? '会花钱：出片要用视频模型或 ComfyUI 云机。'
    : !target.count && !selected && !scopedResume
      ? '会花钱：先调用文本模型拆分镜、写提示词，再用视频模型或 ComfyUI 云机出片。'
      : rewrite && !resume && !selected
        ? '会花钱：出片要用视频模型或 ComfyUI 云机；范围内的提示词会全部重新调用文本模型编写。'
        : '会花钱：出片要用视频模型或 ComfyUI 云机；缺提示词的分镜会先调用文本模型补写。'

  return (
    <Modal open title={title} width={520} onClose={() => { if (!pending.current) onClose() }}
      footer={<>
        <button className="sf-btn" disabled={submitting} onClick={onClose}>取消</button>
        <button className="sf-btn primary" disabled={submitting} onClick={() => void submit()}>
          {submitting ? '正在提交…' : selected ? `生成所选 ${target.count} 个分镜`
            : revised ? `重生成 ${target.count} 个分镜` : resume ? '开始补齐' : '确认重新生成'}
        </button>
      </>}>
      <div className="sf-generation-confirm" aria-busy={submitting}>
        {selected ? <>
          <p>本次只处理所选 {target.count} 个分镜：第 {target.indexes?.join('、')} 镜。</p>
          <p>已有提示词和已完成视频保持不变；只补齐所选分镜缺失的提示词和视频。旧视频保留到新视频成功。</p>
        </> : revised ? <>
          <p>本次处理 {target.count} 个已修订分镜，其余分镜保持不变。</p>
          <ul style={{ maxHeight: 240, overflowY: 'auto', paddingLeft: 22 }}>
            {target.revised?.map((clip) => <li key={clip.index}>
              第 {clip.index} 镜 · {clip.title}{clip.reason ? `：${clip.reason}` : ''}
            </li>)}
          </ul>
          <p>使用当前修订稿和参考图生成视频，不重新编写提示词。旧视频保留到新视频成功。</p>
        </> : <><p>{scopedResume
          ? `本次补齐：第 ${target.indexes?.join('、')} 镜，共 ${target.count} 个分镜。已在队列中的分镜保持不变。`
          : target.count
          ? `处理范围：第 ${target.start}–${target.end} 镜，共 ${target.count} 个分镜。`
          : '这一集还没有分镜，将先按剧本拆分镜，再生成视频。'}</p>
        {resume ? <p>仅补齐缺失的提示词和未完成视频；已有提示词和已完成视频保持不变。</p> : <>
          {target.start > 1 && <p>第 1–{target.start - 1} 镜的提示词和视频保持不变。</p>}
          <fieldset disabled={submitting}>
            <legend>提示词</legend>
            <label><input type="radio" name="generation-prompts" checked={!rewrite}
              onChange={() => setRewrite(false)} />沿用已有提示词，只补缺失项</label>
            <label><input type="radio" name="generation-prompts" checked={rewrite}
              onChange={() => setRewrite(true)} />重新编写范围内的提示词</label>
          </fieldset>
          <p>范围内的视频会重新生成；旧视频保留到对应的新视频生成成功，不提前清空。</p>
        </>}</>}
        <p style={{ color: 'var(--warn, #f5b041)' }}>{costNote}点「取消」什么都不做。</p>
        {error && <p role="alert" style={{ color: 'var(--err, #ff6b6b)' }}>{error}</p>}
      </div>
    </Modal>
  )
}
