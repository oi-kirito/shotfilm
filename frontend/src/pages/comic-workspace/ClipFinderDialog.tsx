import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight, Search } from 'lucide-react'
import Modal from '../../components/Modal'
import { finderFilters, matchClip, type FinderFilter, type FinderRow } from './clipFinder'
import type { useClipFailureHints } from './useClipFailureHints'
import './ClipFinderDialog.css'

export default function ClipFinderDialog({ rows, current, selected, episode, failures, showFailures, retryable, retryBusy,
  onRetry, onLocate, onApply, onClose }: {
  rows: FinderRow[]
  current?: string
  selected: string[]
  episode?: number
  failures: ReturnType<typeof useClipFailureHints>
  showFailures?: boolean
  retryable: ReadonlySet<string>
  retryBusy: string
  onRetry: (ids: string[]) => void
  onLocate: (id: string) => void
  onApply: (ids: string[]) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FinderFilter>(showFailures ? 'failed' : 'all')
  const [picked, setPicked] = useState(() => new Set(selected))
  const search = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const selectAll = useRef<HTMLInputElement>(null)
  const retry = useRef<HTMLButtonElement>(null)
  const wasRetrying = useRef(false)
  const needle = query.trim().toLowerCase()
  const counts = { all: 0, ready: 0, pending: 0, active: 0, failed: 0, draft: 0 }
  const available = new Set<FinderFilter>(['all', filter])
  const results = rows.flatMap(row => {
    available.add(row.state)
    if (row.draft) available.add('draft')
    const hint = row.state === 'failed' ? failures.hints.get(row.id) : undefined
    const matchedCause = !!needle && hint && [hint.reason, hint.nextStep].some(s => s.toLowerCase().includes(needle))
    const text = matchClip(row, query) ?? (matchedCause ? matchClip(row, '') : null)
    if (text == null) return []
    counts.all++
    counts[row.state]++
    if (row.draft) counts.draft++
    return filter === 'all' || filter === row.state || (filter === 'draft' && row.draft) ? [{ row, text, matchedCause }] : []
  })
  const ids = rows.filter(row => picked.has(row.id)).map(row => row.id)
  const failureRows = rows.filter(row => row.state === 'failed').length
  const visibleSelected = results.filter(({ row }) => picked.has(row.id)).length
  const hidden = ids.length - visibleSelected
  const failedView = filter === 'failed'
  const retryIds = failedView ? results.flatMap(({ row }) => picked.has(row.id) && retryable.has(row.id) ? [row.id] : []) : []
  const skipped = visibleSelected - retryIds.length
  const all = results.length > 0 && visibleSelected === results.length
  useEffect(() => {
    if (wasRetrying.current && !retryBusy) {
      if (retry.current && !retry.current.disabled) retry.current.focus({ preventScroll: true })
      else search.current?.focus({ preventScroll: true })
    }
    wasRetrying.current = !!retryBusy
  }, [retryBusy])
  useLayoutEffect(() => {
    if (selectAll.current) selectAll.current.indeterminate = visibleSelected > 0 && !all
  }, [all, visibleSelected])
  useLayoutEffect(() => {
    if (!list.current) return
    const here = list.current.querySelector<HTMLElement>('[aria-current="true"]')
    if (!query && (filter === 'all' || filter === 'failed') && here) here.scrollIntoView({ block: 'nearest' })
    else list.current.scrollTop = 0
  }, [filter, query])
  useEffect(() => {
    if (!window.matchMedia('(pointer: fine)').matches) return
    const frame = requestAnimationFrame(() => search.current?.focus({ preventScroll: true }))
    return () => cancelAnimationFrame(frame)
  }, [])

  function toggle(ids: string[], checked: boolean) {
    setPicked(previous => {
      const next = new Set(previous)
      for (const id of ids) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  function focusRow(index: number) {
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>('.sh-find-jump')
    if (!buttons?.length) return
    buttons[Math.max(0, Math.min(index, buttons.length - 1))].focus()
  }

  return (
    <Modal open width={620} title={'查找片段' + (episode ? ' · 第 ' + episode + ' 集' : '')} onClose={() => { if (!retryBusy) onClose() }}
      footer={<div className="sh-find-foot" inert={!!retryBusy}>
        <label><input type="checkbox" ref={selectAll} checked={all} disabled={!results.length}
          onChange={e => toggle(results.map(item => item.row.id), e.target.checked)} />全选结果</label>
        <button type="button" disabled={!ids.length} className="sh-find-clear" onClick={() => setPicked(new Set())}>清空选择</button>
        <button type="button" className="sf-btn primary" disabled={!ids.length && !selected.length}
          title="将全部勾选项带回时间轴，不会生成视频" onClick={() => onApply(ids)}>
          {ids.length || !selected.length ? '应用选择（' + ids.length + '）' : '取消多选'}</button>
      </div>}>
      <div className={'sh-finder' + (failedView ? ' is-failed' : '')} inert={!!retryBusy} aria-busy={!!retryBusy}
        style={{ height: 132 + Math.min(8, rows.length) * 68 + Math.min(2, failureRows) * 54 + (failedView ? 56 : 0) }}>
        <label className="sh-find-search">
          <Search size={16} aria-hidden />
          <input type="search" ref={search} aria-label="搜索本集片段"
            placeholder={failedView ? '搜失败原因、编号或台词' : '搜编号、台词、提示词或素材'} value={query}
            onChange={e => setQuery(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || !results.length) return
              if (e.key === 'Enter' && query.trim()) {
                e.preventDefault()
                onLocate(results[0].row.id)
              } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                focusRow(e.key === 'ArrowDown' ? 0 : results.length - 1)
              }
            }} />
        </label>
        <div className="sh-find-filters" role="group" aria-label="按片段状态筛选">
          {(Object.keys(finderFilters) as FinderFilter[]).map(key =>
            available.has(key) ? (
              <button key={key} type="button" aria-pressed={filter === key} onClick={() => setFilter(key)}>
                {finderFilters[key]} <span>{counts[key]}</span>
              </button>
            ) : null)}
        </div>
        <div className="sh-find-meta" role="status">
          <span>找到 {results.length} 段</span>
          {failedView && !failures.error ? <>
            <span>{failures.loading ? '读取原因中…' : !visibleSelected ? '勾选要重试的片段' :
              [hidden && hidden + ' 段已选但隐藏', skipped && skipped + ' 段暂不可重试'].filter(Boolean).join(' · ') || '仅重试可见的勾选项'}</span>
            <button type="button" ref={retry} className="sh-find-render" disabled={!!retryBusy || !retryIds.length}
              onClick={() => onRetry(retryIds)} title="仅提交当前结果中勾选的可重试片段，确认后才生成">
              {retryBusy || '仅重试 ' + retryIds.length + ' 段'}
            </button>
          </> : <span>{hidden ? '已选中其他结果中的 ' + hidden + ' 段' : '点片段定位，勾选可批量操作'}</span>}
        </div>
        {failures.error && filter === 'failed' && (
          <div className="sh-find-retry" role="alert">任务记录读取失败
            <button type="button" onClick={failures.retry}>重新读取原因</button>
          </div>
        )}
        <div className="sh-find-list" ref={list} role="group" aria-label="查找结果">
          {!results.length && <div className="sh-find-empty">
            <span>没有匹配的片段</span>
            <button type="button" onClick={() => { setFilter('all'); setQuery(''); search.current?.focus() }}>重置筛选</button>
          </div>}
          {results.map(({ row, text, matchedCause }, index) => {
            const failure = row.state === 'failed' ? failures.hints.get(row.id) : undefined
            return (
              <div className="sh-find-row" key={row.id}>
                <label><input aria-label={'选择片段 ' + row.number} type="checkbox" checked={picked.has(row.id)}
                  onChange={e => toggle([row.id], e.target.checked)} /></label>
                <button type="button" className="sh-find-jump" aria-label={'定位片段 ' + row.number}
                  aria-current={row.id === current ? 'true' : undefined} aria-describedby={'find-text-' + row.id}
                  onClick={() => onLocate(row.id)}
                  onKeyDown={e => {
                    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                      e.preventDefault()
                      if (!index && e.key === 'ArrowUp') search.current?.focus()
                      else focusRow(index + (e.key === 'ArrowDown' ? 1 : -1))
                    }
                  }}>
                  <strong>{row.number}</strong>
                  <span className="sh-find-caption" id={'find-text-' + row.id}>
                    <span className="sh-find-title">
                      <b>{row.title || '片段 ' + row.number}</b>
                      <span className={'is-' + row.state}>{row.label}</span>
                    </span>
                    <span className="sh-find-copy" data-compact={failedView && (!needle || matchedCause) && !row.draft || undefined}>
                      {row.draft && <em>{row.prompt ? '提示词过期' : '缺提示词'}</em>}{text}
                    </span>
                    {row.state === 'failed' && (failedView || query.trim()) && (
                      <span className="sh-find-failure">
                        {failure ? failure.reason : failures.loading ? '正在读取失败原因…' : '暂未找到对应的失败记录，可到任务记录查看。'}
                        {failure?.nextStep && <span>{failure.nextStep}</span>}
                        {failedView && !failures.loading && !failures.error && !retryable.has(row.id) && !failure?.pending &&
                          <span>{row.draft ? '先更新提示词再重试' : '片段正在处理或已变动，暂不可重试'}</span>}
                      </span>
                    )}
                  </span>
                  <ChevronRight size={15} aria-hidden />
                </button>
              </div>
            )
          })}
        </div>
      </div>
    </Modal>
  )
}
