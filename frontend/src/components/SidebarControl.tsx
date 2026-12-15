import { createContext, useContext, type ReactNode } from 'react'
import { IconSidebar } from './Icons'

type SidebarControlValue = {
  collapsed: boolean
  toggle: () => void
}

const SidebarControlContext = createContext<SidebarControlValue | null>(null)

export function SidebarControlProvider({
  collapsed,
  onToggle,
  children,
}: {
  collapsed: boolean
  onToggle: () => void
  children: ReactNode
}) {
  return (
    <SidebarControlContext.Provider value={{ collapsed, toggle: onToggle }}>
      {children}
    </SidebarControlContext.Provider>
  )
}

export function SidebarToggle() {
  const control = useContext(SidebarControlContext)
  if (!control) return null

  return (
    <button
      type="button"
      className="sf-top-side-toggle"
      onClick={control.toggle}
      aria-label={control.collapsed ? '展开菜单' : '隐藏菜单'}
      aria-expanded={!control.collapsed}
      title={control.collapsed ? '展开菜单' : '隐藏菜单'}
    >
      <IconSidebar size={17} />
    </button>
  )
}
