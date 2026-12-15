import { NavLink, Outlet, useNavigate } from 'react-router-dom'
import { useAuth } from '../lib/store'
import { initials } from '../lib/format'

const NAV = [
  { to: '/', label: '总览', icon: '◈', group: '运营' },
  { to: '/users', label: '用户管理', icon: '☺', group: '运营' },
  { to: '/tasks', label: '任务中心', icon: '⚙', group: '运营' },
  { to: '/models', label: '模型路由', icon: '◆', group: '配置' },
  { to: '/cms', label: '内容位', icon: '▤', group: '配置' },
  { to: '/prompts', label: '提示词模板', icon: '✦', group: '配置' },
  { to: '/settings', label: '站点设置', icon: '⚒', group: '配置' },
]

export default function Shell() {
  const { user, logout } = useAuth()
  const nav = useNavigate()

  const groups = NAV.reduce<Record<string, typeof NAV>>((acc, i) => {
    ;(acc[i.group] ||= []).push(i)
    return acc
  }, {})

  return (
    <div className="ad-app">
      <aside className="ad-side">
        <div className="ad-brand">
          <div className="ad-logo">镜</div>
          <div>
            <div className="ad-brand-name">镜造 · 管理后台</div>
            <div className="ad-brand-sub">ShotFilm Admin</div>
          </div>
        </div>

        <nav className="ad-nav">
          {Object.entries(groups).map(([g, items]) => (
            <div key={g}>
              <div className="ad-nav-group">{g}</div>
              {items.map((i) => (
                <NavLink
                  key={i.to}
                  to={i.to}
                  end={i.to === '/'}
                  className={({ isActive }) => `ad-nav-item${isActive ? ' on' : ''}`}
                >
                  <span className="ad-nav-ico">{i.icon}</span>
                  {i.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>

        <div className="ad-side-foot">
          <div className="ad-row" style={{ gap: 8 }}>
            <div
              style={{
                width: 26,
                height: 26,
                borderRadius: '50%',
                background: 'var(--panel-3)',
                display: 'grid',
                placeItems: 'center',
                fontSize: 11.5,
                color: '#8ee9f8',
                flex: '0 0 auto',
              }}
            >
              {initials(user?.nickname, user?.email)}
            </div>
            <div className="ad-grow" style={{ minWidth: 0 }}>
              <div className="ad-truncate" style={{ fontSize: 12.5 }}>
                {user?.nickname || user?.email}
              </div>
              <div className="ad-small ad-muted">管理员</div>
            </div>
            <button
              className="ad-btn ghost sm"
              title="退出登录"
              aria-label="退出登录"
              onClick={() => void logout()}
            >
              ⏻
            </button>
          </div>
        </div>
      </aside>

      <div className="ad-main">
        <Outlet context={{ nav }} />
      </div>
    </div>
  )
}
