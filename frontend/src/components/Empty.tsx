import type { ReactNode } from 'react'

export default function Empty({
  icon = '◌',
  title,
  hint,
  action,
}: {
  icon?: ReactNode
  title: string
  hint?: string
  action?: ReactNode
}) {
  return (
    <div className="sf-empty">
      <div className="sf-empty-ico">{icon}</div>
      <div className="sf-empty-title">{title}</div>
      {hint && <div className="sf-small">{hint}</div>}
      {action && <div className="sf-mt">{action}</div>}
    </div>
  )
}

export function Loading({ text = '加载中' }: { text?: string }) {
  return (
    <div className="sf-empty">
      <div className="sf-spin lg" style={{ margin: '0 auto 12px' }} />
      <div className="sf-small">{text}</div>
    </div>
  )
}
