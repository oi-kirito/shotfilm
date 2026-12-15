import type { ReactNode } from 'react'

export default function Page({
  title,
  sub,
  actions,
  children,
}: {
  title: string
  sub?: string
  actions?: ReactNode
  children: ReactNode
}) {
  return (
    <>
      <header className="ad-top">
        <h1>{title}</h1>
        {sub && <span className="ad-small ad-muted">{sub}</span>}
        <div className="ad-grow" />
        {actions}
      </header>
      <div className="ad-scroll">
        <div className="ad-page">{children}</div>
      </div>
    </>
  )
}
