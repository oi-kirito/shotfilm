/* 项目包（导入 / 收集 / 复制）的进度弹窗：分阶段进度 + 预计剩余 + 重复导入确认 + 导入摘要。
   逻辑（上传、轮询、落地）留在 ComicList，这里只负责显示和把按钮回调出去。 */
import { useEffect, useState } from 'react'
import type { Project } from '../lib/types'
import { copyText } from '../lib/clipboard'
import { parseServerDate } from '../lib/format'
import '../styles/package-dialog.css'

export type PackageFailure = { kind: string; name: string; reason: string }
export type PackageDuplicate = {
  id: string; title: string; updated_at?: string | null; count?: number
  // 12-24：跨设备同步时用来对照「两边差多少」的只读信息，不参与自动判断
  incoming_exported_at?: string | null; incoming_counts?: Record<string, number> | null
}
export type PackageResult = {
  project: Project | null
  counts: Record<string, number> | null
  warnings: string[]
  failures: PackageFailure[]
}
export type PackageOverlay = {
  /** import / export / copy：决定阶段条 */
  kind: 'import' | 'export' | 'copy'
  /** 弹窗标题：正在收集项目 / 正在导入项目 / 正在复制项目 */
  title: string
  message: string
  /** null = 不确定进度（来回滚动的条） */
  percent: number | null
  /** 后端 stage（upload / read / assets / images / clips / persist / collect / writing / save …） */
  stage?: string
  startedAt: number
  error?: string
  /** 失败时给用户的下一步建议 */
  hint?: string
  duplicate?: PackageDuplicate
  result?: PackageResult
}

const IMPORT_PHASES: ReadonlyArray<readonly [string, string]> = [
  ['read', '读取包'],
  ['assets', '素材'],
  ['images', '形象图'],
  ['clips', '片段'],
  ['done', '完成'],
]
const EXPORT_PHASES: ReadonlyArray<readonly [string, string]> = [
  ['collect', '整理数据'],
  ['writing', '打包素材'],
  ['save', '保存'],
  ['done', '完成'],
]
const STAGE_TO_PHASE: Record<string, string> = {
  upload: 'read', read: 'read', preparing: 'read', duplicate: 'read',
  assets: 'assets',
  images: 'images', extract: 'images',
  clips: 'clips', persist: 'clips',
  collect: 'collect', media: 'collect',
  writing: 'writing', index: 'writing',
  save: 'save',
  done: 'done',
}

function fmtSeconds(sec: number) {
  if (sec < 60) return `${Math.max(1, Math.round(sec))} 秒`
  const m = Math.floor(sec / 60)
  const s = Math.round(sec % 60)
  return s ? `${m} 分 ${s} 秒` : `${m} 分钟`
}

/** 按已用时间和进度线性估算剩余；进度太少或已接近完成时不报，避免乱跳的数字 */
function etaText(percent: number | null, startedAt: number) {
  if (percent === null || percent < 8 || percent >= 99) return ''
  const elapsed = (Date.now() - startedAt) / 1000
  if (elapsed < 2) return ''
  const remain = (elapsed * (100 - percent)) / percent
  return `预计还需约 ${fmtSeconds(remain)}`
}

const COUNT_LABELS: Array<[string, string]> = [
  ['episodes', '集'],
  ['project_assets', '个素材'],
  ['images', '张形象图'],
  ['clips', '个片段'],
]

/* q1126u：失败清单里的类别原来直接显示后端给的英文（asset / clip …） */
const FAIL_KIND: Record<string, string> = {
  asset: '素材', project_asset: '素材', image: '形象图', images: '形象图', clip: '片段', clips: '片段',
  episode: '分集', video: '视频', audio: '音频', media: '媒体文件', file: '文件', canvas: '画布',
}
const failKind = (kind: string) => FAIL_KIND[kind] || kind

export function summaryText(result: PackageResult, elapsedSec: number) {
  const c = result.counts || {}
  const lines = [`导入完成：「${result.project?.title || '项目'}」（用时 ${fmtSeconds(elapsedSec)}）`]
  lines.push(COUNT_LABELS.filter(([k]) => c[k] !== undefined).map(([k, label]) => `${c[k]} ${label}`).join('、'))
  if (c.characters !== undefined) lines.push(`素材：角色 ${c.characters}、场景 ${c.scenes ?? 0}、道具 ${c.props ?? 0}`)
  if (c.clips_with_video !== undefined) lines.push(`成片：${c.clips_with_video}/${c.clips ?? 0} 个片段带成片`)
  if (result.warnings.length) lines.push('', '提示：', ...result.warnings.map((w) => `- ${w}`))
  if (result.failures.length) {
    lines.push('', `没导进来的（${result.failures.length}）：`)
    lines.push(...result.failures.map((f) => `- [${failKind(f.kind)}] ${f.name}：${f.reason}`))
  }
  return lines.join('\n')
}

export default function PackageProgressDialog({
  pkg,
  onClose,
  onDecide,
  onEnter,
  onCanvas,
}: {
  pkg: PackageOverlay
  onClose: () => void
  onDecide: (action: 'new' | 'cancel' | 'open') => void
  onEnter: (project: Project) => void
  onCanvas: (project: Project) => void
}) {
  /* 打磨17（q1126z）：复制失败时原来按钮上没有任何反馈；改成三种状态（没点 / 已复制 / 复制失败），不是新 hook */
  const [copied, setCopied] = useState<'' | 'ok' | 'fail'>('')
  const phases = pkg.kind === 'export' ? EXPORT_PHASES : pkg.kind === 'import' ? IMPORT_PHASES : null
  const phase = pkg.result ? 'done' : STAGE_TO_PHASE[pkg.stage || ''] || (pkg.kind === 'export' ? 'collect' : 'read')
  const phaseIndex = phases ? Math.max(0, phases.findIndex(([key]) => key === phase)) : -1
  const elapsed = Math.max(0, Math.floor((Date.now() - pkg.startedAt) / 1000))
  const busy = !pkg.error && !pkg.result && !pkg.duplicate
  /* 「已用 N 秒」每秒刷新：计时放在弹窗里，不再让整个首页跟着每半秒重渲染；页面在后台时不走 */
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!busy) return
    const tick = () => { if (!document.hidden) setTick((n) => n + 1) }
    const timer = window.setInterval(tick, 1000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [busy])

  async function copySummary() {
    if (!pkg.result) return
    /* copyText 在非 https 页面（桌面版 / 局域网）也能复制 */
    const ok = await copyText(summaryText(pkg.result, elapsed))
    setCopied(ok ? 'ok' : 'fail')
    window.setTimeout(() => setCopied(''), ok ? 1600 : 3000)
  }

  const head = pkg.error
    ? pkg.title.replace('正在', '') + '失败'
    : pkg.result
      ? '导入完成'
      : pkg.duplicate
        ? '已找到同一项目'
        : pkg.title
  const counts = pkg.result?.counts || {}
  const localTime = parseServerDate(pkg.duplicate?.updated_at)
  const exportTime = parseServerDate(pkg.duplicate?.incoming_exported_at)
  const incoming = pkg.duplicate?.incoming_counts
  const packageSummary = incoming && COUNT_LABELS
    .filter(([key]) => Number.isSafeInteger(incoming[key]) && incoming[key] > 0)
    .map(([key, label]) => `${incoming[key]} ${label}`).join(' · ')

  return (
    <div
      className="sh-pkg-mask"
      role="dialog"
      aria-modal="true"
      aria-label={head}
      onKeyDown={(e) => {
        /* 打磨17（q1126z）：Tab / Shift+Tab 只在弹窗里的按钮之间转，不跑到被遮住的首页上 */
        if (e.key === 'Tab') {
          const items = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('button:not([disabled]), summary'))
          if (!items.length) return
          const first = items[0]
          const last = items[items.length - 1]
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault()
            last.focus()
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault()
            first.focus()
          }
          return
        }
        /* q1126u：出结果 / 出错时按 Esc 等于点「关闭 / 留在首页」，问重复时等于「取消导入」；进行中不响应 */
        if (e.key !== 'Escape') return
        if (pkg.error || pkg.result) {
          e.preventDefault()
          onClose()
        } else if (pkg.duplicate) {
          e.preventDefault()
          onDecide('cancel')
        }
      }}
    >
      <div className={`sh-pkg-card sh-pkg-card-wide${pkg.error ? ' is-error' : ''}`}>
        {pkg.error ? (
          <span className="sh-pkg-ico err">!</span>
        ) : pkg.result ? (
          <span className="sh-pkg-ico ok">✓</span>
        ) : pkg.duplicate ? (
          <span className="sh-pkg-ico warn">?</span>
        ) : (
          <span className="sh-pkg-spin" />
        )}
        <div className="sh-pkg-main">
          <b>{head}</b>

          {phases && !pkg.error && !pkg.duplicate ? (
            <ol className="sh-pkg-phases" aria-label={pkg.kind === 'export' ? '收集阶段' : '导入阶段'}>
              {phases.map(([key, label], i) => (
                <li key={key} className={i < phaseIndex || pkg.result ? 'done' : i === phaseIndex ? 'on' : ''}>
                  <i aria-hidden="true">{i < phaseIndex || pkg.result ? '✓' : i + 1}</i>
                  {label}
                </li>
              ))}
            </ol>
          ) : null}

          {pkg.error ? (
            <>
              <span className="msg err">{pkg.error}</span>
              {pkg.hint ? <span className="sh-pkg-hint">下一步：{pkg.hint}</span> : null}
              <div className="acts">
                <button className="sf-btn sm" onClick={onClose} autoFocus>关闭</button>
              </div>
            </>
          ) : pkg.duplicate ? (
            <>
              <span className="msg wrap">
                本机已有「{pkg.duplicate.title}」
                {(pkg.duplicate.count ?? 0) > 1 ? `（共 ${pkg.duplicate.count} 个同源项目）` : ''}。
                打开已有项目会取消本次导入，另存为新项目会保留两份。
              </span>
              {localTime && <span className="msg wrap">本机最后修改　<time dateTime={localTime.toISOString()}>{localTime.toLocaleString('zh-CN')}</time></span>}
              {exportTime && <span className="msg wrap">项目包导出于　<time dateTime={exportTime.toISOString()}>{exportTime.toLocaleString('zh-CN')}</time></span>}
              {packageSummary && <span className="sh-pkg-sub">包内　{packageSummary}</span>}
              {pkg.hint && <span className="msg err" role="alert">{pkg.hint}</span>}
              <div className="acts">
                <button className="sf-btn sm" onClick={() => onDecide('cancel')}>取消导入</button>
                <button className="sf-btn sm" onClick={() => onDecide('open')} autoFocus>打开已有项目</button>
                <button className="sf-btn sm primary" onClick={() => onDecide('new')}>另存为新项目</button>
              </div>
            </>
          ) : pkg.result ? (
            <>
              <span className="msg wrap">「{pkg.result.project?.title || '项目'}」用时 {fmtSeconds(elapsed)}</span>
              <div className="sh-pkg-stats">
                {COUNT_LABELS.filter(([k]) => counts[k] !== undefined).map(([k, label]) => (
                  <span key={k}><b>{counts[k]}</b>{label}</span>
                ))}
              </div>
              {counts.characters !== undefined ? (
                <span className="sh-pkg-sub">
                  角色 {counts.characters} · 场景 {counts.scenes ?? 0} · 道具 {counts.props ?? 0}
                  {counts.clips_with_video !== undefined ? ` · ${counts.clips_with_video}/${counts.clips ?? 0} 个片段带成片` : ''}
                </span>
              ) : null}
              {pkg.result.warnings.length ? (
                <ul className="sh-pkg-warns">
                  {pkg.result.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              ) : null}
              {pkg.result.failures.length ? (
                <details className="sh-pkg-fails">
                  <summary>没导进来的 {pkg.result.failures.length} 项（点开查看）</summary>
                  <ul>
                    {pkg.result.failures.map((f, i) => (
                      <li key={i}>
                        <span className="k">{failKind(f.kind)}</span>
                        <span className="n" title={f.name}>{f.name}</span>
                        <span className="r">{f.reason}</span>
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
              <div className="acts">
                <button className="sf-btn sm" onClick={() => void copySummary()} title="复制导入摘要（含失败清单）">
                  {copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败（浏览器不允许）' : '复制摘要'}
                </button>
                <button className="sf-btn sm" onClick={onClose} autoFocus>留在首页</button>
                {pkg.result.project ? (
                  <>
                    <button className="sf-btn sm" onClick={() => onCanvas(pkg.result!.project!)}>打开画布</button>
                    <button className="sf-btn sm primary" onClick={() => onEnter(pkg.result!.project!)}>进入工作台</button>
                  </>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <span className="msg">
                {pkg.message}
                {pkg.percent !== null && !/%$/.test(pkg.message) ? ` · ${Math.floor(pkg.percent)}%` : ''}
              </span>
              <span className="time">
                已用 {elapsed < 60 ? `${elapsed} 秒` : fmtSeconds(elapsed)}
                {busy && etaText(pkg.percent, pkg.startedAt) ? ` · ${etaText(pkg.percent, pkg.startedAt)}` : ''}
              </span>
              <span className={`bar${pkg.percent === null ? ' indeterminate' : ''}`}
                role="progressbar" aria-label={pkg.title} aria-valuenow={pkg.percent ?? undefined}>
                {/* transform 进度（和任务中心一致）：<i> 宽 100%，translateX(进度-100%)；样式见 q-canvas.css */}
                <i
                  className={pkg.percent === null ? undefined : 'sf-m-fill'}
                  style={pkg.percent === null ? undefined : { width: '100%', transform: `translateX(${Math.max(2, Math.min(100, pkg.percent)) - 100}%)` }}
                />
              </span>
              {/* 打磨17（q1126z）：进行中没有「取消」也关不掉，原来什么都不说 */}
              <span className="sh-pkg-sub">处理完会自动出结果，这期间窗口关不掉；请不要刷新或关闭页面。</span>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
