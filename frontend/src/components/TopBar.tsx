import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { SidebarToggle } from './SidebarControl'
import { IconChevron } from './Icons'

export default function TopBar({
  title,
  sub,
  backTo,
  titleAccessory,
  children,
}: {
  title: string
  sub?: string
  backTo?: string
  titleAccessory?: ReactNode
  children?: ReactNode
}) {
  return (
    <header className="sf-top">
      {backTo ? (
        <Link className="sf-iconbtn sf-top-back" to={backTo} title="返回项目" aria-label="返回项目">
          <IconChevron size={15} />
        </Link>
      ) : (
        <SidebarToggle />
      )}
      <h1>{title}</h1>
      {sub && <span className="sf-top-sub">{sub}</span>}
      {titleAccessory ? (
        <div className="sf-top-title-actions">{titleAccessory}</div>
      ) : null}
      <div className="sf-top-spacer" />
      {children}
    </header>
  )
}
