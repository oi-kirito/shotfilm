import { NavLink, useNavigate } from 'react-router-dom'
import { useAuth } from '../lib/store'
import { initials, planLabel } from '../lib/format'
import {
  IconCanvas,
  IconFolder,
  IconGear,
  IconList,
} from './Icons'

const NAV = [
  { to: '/projects', label: '项目', icon: IconCanvas, group: '工作台' },
  { to: '/assets', label: '素材库', icon: IconFolder, group: '工作台' },
  { to: '/tasks', label: '任务记录', icon: IconList, group: '工作台' },
  { to: '/settings', label: '设置', icon: IconGear, group: '工作台' },
]

export default function Sidebar({
  activeCount,
  collapsed = false,
}: {
  activeCount: number
  collapsed?: boolean
}) {
  const { user } = useAuth()
  const nav = useNavigate()
  const displayName = user?.nickname?.trim() || user?.email || '未命名'
  const roleLabel = user?.is_admin ? '管理员' : planLabel(user)
  const accountLabel = displayName === roleLabel ? user?.email || '账号设置' : roleLabel

  const groups = NAV.reduce<Record<string, typeof NAV>>((acc, item) => {
    ;(acc[item.group] ||= []).push(item)
    return acc
  }, {})

  return (
    <aside className={`sf-side${collapsed ? ' collapsed' : ''}`}>
      <div className="sf-brand">
        <div className="sf-brand-copy">
          <div className="sf-brand-name">ShotFilm</div>
          <div className="sf-brand-sub">AI 影视画布</div>
        </div>
      </div>

      <nav className="sf-nav">
        {Object.entries(groups).map(([group, items]) => (
          <div key={group}>
            <div className="sf-nav-group">{group}</div>
            {items.map(({ to, label, icon: Icon }) => (
              <NavLink
                key={to}
                to={to}
                aria-label={label}
                title={label}
                className={({ isActive }) => `sf-nav-item${isActive ? ' on' : ''}`}
              >
                <span className="sf-nav-ico">
                  <Icon size={17} />
                </span>
                <span>{label}</span>
                {to === '/tasks' && activeCount > 0 && (
                  <span className="sf-nav-badge">{activeCount}</span>
                )}
              </NavLink>
            ))}
          </div>
        ))}
      </nav>

      <div className="sf-side-foot">
        <div className="sf-userchip" onClick={() => nav('/settings')}>
          <div className="sf-avatar">{initials(user?.nickname, user?.email)}</div>
          <div className="sf-grow" style={{ minWidth: 0 }}>
            <div className="sf-userchip-name">{displayName}</div>
            <div className="sf-userchip-sub">{accountLabel}</div>
          </div>
        </div>
      </div>
    </aside>
  )
}
