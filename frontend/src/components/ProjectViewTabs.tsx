import { Link } from 'react-router-dom'
import { IconCanvas, IconFilm } from './Icons'

export default function ProjectViewTabs({
  projectId,
  active,
  onOpenCanvas,
  onOpenWorkspace,
}: {
  projectId: string
  active: 'canvas' | 'workspace'
  onOpenCanvas?: () => void
  onOpenWorkspace: () => void
}) {
  return (
    <div className="sf-view-switch" role="tablist" aria-label="项目视图">
      <Link
        role="tab"
        className={active === 'canvas' ? 'on' : undefined}
        aria-selected={active === 'canvas'}
        to={`/projects/${projectId}/canvas`}
        onClick={(event) => {
          if (!onOpenCanvas) return
          event.preventDefault()
          onOpenCanvas()
        }}
      >
        <IconCanvas size={13} />
        画布
      </Link>
      <button
        type="button"
        role="tab"
        className={active === 'workspace' ? 'on' : undefined}
        aria-selected={active === 'workspace'}
        title="打开这个项目的剧本工作台"
        onClick={onOpenWorkspace}
      >
        <IconFilm size={13} />
        成片工作台
      </button>
    </div>
  )
}
