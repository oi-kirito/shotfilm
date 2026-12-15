/* 工作台「故事设定」页：导入项目自带的完整故事设定（SHUO 的 setting Markdown）。
   分区标题 + 可折叠 + 长文自动换行 + 可复制（整篇 / 单节）。我们自己分析出的项目没有这份原文，不显示。 */
import { useMemo, useState } from 'react'
import { IconCheck, IconCopy } from './Icons'
import '../styles/imported-story.css'

type Section = { title: string; body: string }

/** 「# 故事设定」大标题去掉；按「## 」切节；第一节之前的文字归到「概述」 */
export function splitStorySetting(text: string): Section[] {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n')
  const sections: Section[] = []
  let current: Section = { title: '概述', body: '' }
  for (const line of lines) {
    const h1 = /^#\s+(.+)$/.exec(line)
    const h2 = /^##\s+(.+)$/.exec(line)
    if (h1 && !sections.length && !current.body.trim()) continue
    if (h2) {
      if (current.body.trim()) sections.push({ ...current, body: current.body.trim() })
      current = { title: h2[1].trim(), body: '' }
      continue
    }
    current.body += line + '\n'
  }
  if (current.body.trim()) sections.push({ ...current, body: current.body.trim() })
  return sections
}

function Body({ text }: { text: string }) {
  /* 只认最常见的两种写法：「### 小标题」和「- 列表」，其余原样保留换行 */
  return (
    <div className="sf-story-body">
      {text.split('\n').map((line, i) => {
        const h3 = /^#{3,6}\s+(.+)$/.exec(line)
        if (h3) return <div key={i} className="sf-story-h3">{h3[1]}</div>
        if (!line.trim()) return <div key={i} className="sf-story-gap" />
        const li = /^\s*[-*•]\s+(.+)$/.exec(line)
        if (li) return <div key={i} className="sf-story-li">{li[1].replace(/\*\*(.+?)\*\*/g, '$1')}</div>
        return <p key={i}>{line.replace(/\*\*(.+?)\*\*/g, '$1')}</p>
      })}
    </div>
  )
}

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return false
  }
}

export default function ImportedStorySetting({
  summary,
  config,
}: {
  summary: Record<string, unknown> | null
  config: Record<string, unknown>
}) {
  const setting = String(summary?.story_setting ?? '').trim()
  const sections = useMemo(() => splitStorySetting(setting), [setting])
  /* 默认只展开前两节：长设定一屏看不完，先给最重要的背景 / 人物 */
  const [open, setOpen] = useState<Set<number>>(() => new Set([0, 1]))
  const [copied, setCopied] = useState<string | null>(null)
  if (!setting || !sections.length) return null

  const fromShuo = config.imported_from === 'shuo-aicpkg'
  const style = String(config.style_prompt ?? '').trim()
  /* p12：上传剧本建的项目 seed_text 是整份剧本原文（可能几万字），不是「最初想法」，不显示；
     一句话想法也只显示前 80 字，完整的放悬停提示里 */
  const seed = config.seed_kind === 'upload' ? '' : String(config.seed_text ?? '').trim()
  const idea = seed.length > 500 ? '' : seed
  const ideaShort = idea.length > 80 ? `${idea.slice(0, 80)}…` : idea
  const allOpen = sections.every((_, i) => open.has(i))

  async function copy(key: string, text: string) {
    if (await copyText(text)) {
      setCopied(key)
      window.setTimeout(() => setCopied((value) => (value === key ? null : value)), 1500)
    } else {
      /* 打磨17：浏览器不让写剪贴板时说一声（原来点了没任何反应） */
      const failKey = `fail:${key}`
      setCopied(failKey)
      window.setTimeout(() => setCopied((value) => (value === failKey ? null : value)), 2500)
    }
  }

  return (
    <div className="sf-story-setting">
      <div className="sf-story-head">
        <div className="sf-section-title" style={{ margin: 0 }}>完整故事设定</div>
        {fromShuo ? <span className="sf-story-src" title="这份设定随项目包一起导入，原文未改动">随项目包导入</span> : null}
        <span className="sf-grow" />
        <button type="button" className="sh-ws-ghost" onClick={() => setOpen(allOpen ? new Set<number>() : new Set<number>(sections.map((_, i) => i)))}>
          {allOpen ? '全部收起' : '全部展开'}
        </button>
        <button type="button" className="sh-ws-ghost" onClick={() => void copy('all', setting)} title="复制整篇故事设定（Markdown 原文）">
          {copied === 'all' ? <IconCheck size={13} /> : <IconCopy size={13} />}
          {copied === 'all' ? '已复制' : copied === 'fail:all' ? '复制失败，请手动选中复制' : '复制全文'}
        </button>
      </div>
      {style || idea ? (
        <div className="sf-script-facts sf-story-facts">
          {style ? <span className="sf-script-fact" title={style}>画面风格 · {style}</span> : null}
          {idea ? <span className="sf-script-fact" title={idea}>最初想法 · {ideaShort}</span> : null}
        </div>
      ) : null}
      <div className="sf-story-sections">
        {sections.map((section, i) => {
          const isOpen = open.has(i)
          return (
            <section key={`${i}-${section.title}`} className={`sf-story-sec${isOpen ? ' on' : ''}`}>
              <div className="sf-story-sec-head">
                <button
                  type="button"
                  className="sf-story-toggle"
                  aria-expanded={isOpen}
                  onClick={() => setOpen((prev) => {
                    const next = new Set(prev)
                    if (next.has(i)) next.delete(i)
                    else next.add(i)
                    return next
                  })}
                >
                  <span className="sf-story-caret" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
                  <span className="sf-story-title" title={section.title}>{section.title}</span>
                  {!isOpen ? <span className="sf-story-peek">{section.body.replace(/\s+/g, ' ').slice(0, 60)}</span> : null}
                </button>
                <button
                  type="button"
                  className={`sf-prompt-icon${copied === `s${i}` ? ' is-copied' : ''}`}
                  title={copied === `s${i}` ? '已复制' : copied === `fail:s${i}` ? '复制失败：浏览器不让写剪贴板，请手动选中文字复制' : `复制「${section.title}」`}
                  aria-label={`复制「${section.title}」`}
                  onClick={() => void copy(`s${i}`, `## ${section.title}\n\n${section.body}`)}
                >
                  {copied === `s${i}` ? <IconCheck size={13} /> : <IconCopy size={13} />}
                </button>
              </div>
              {isOpen ? <Body text={section.body} /> : null}
            </section>
          )
        })}
      </div>
    </div>
  )
}
