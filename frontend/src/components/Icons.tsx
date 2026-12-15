/* 极简线性图标集，统一 1.7 描边、currentColor 取色 */
import { Sparkles } from 'lucide-react'

type P = { size?: number; className?: string }
const base = (size: number) => ({
  width: size,
  height: size,
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.7,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
})

export const IconChat = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M21 12a8 8 0 0 1-8 8H7l-4 3v-6.5A8 8 0 0 1 11 4h2a8 8 0 0 1 8 8Z" />
  </svg>
)

export const IconImage = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <circle cx="8.5" cy="9.5" r="1.6" />
    <path d="m3 16 4.5-4.5L12 16l3-3 6 6" />
  </svg>
)

export const IconVideo = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="2.5" y="5.5" width="13" height="13" rx="2.5" />
    <path d="m15.5 11 6-3.5v9l-6-3.5Z" />
  </svg>
)

export const IconFilm = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="2.5" y="4" width="19" height="16" rx="2.5" />
    <path d="M7 4v16M17 4v16M2.5 12h19M2.5 8h4.5M2.5 16h4.5M17 8h4.5M17 16h4.5" />
  </svg>
)

export const IconCanvas = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="7" height="6" rx="1.5" />
    <rect x="14" y="14" width="7" height="6" rx="1.5" />
    <rect x="14" y="4" width="7" height="6" rx="1.5" />
    <path d="M10 7h4M17.5 10v4M14 17h-4a3 3 0 0 1-3-3v-3" />
  </svg>
)

export const IconSave = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M5 3h11l3 3v15H5Z" />
    <path d="M8 3v6h8V3M8 21v-7h8v7" />
  </svg>
)

export const IconFolder = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.2a2 2 0 0 1 1.5.7l1.1 1.3h7.2A2.5 2.5 0 0 1 21 9.5v7A2.5 2.5 0 0 1 18.5 19h-13A2.5 2.5 0 0 1 3 16.5Z" />
  </svg>
)

export const IconGear = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="3" />
    <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.9.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0-1.2-2.9H3a2 2 0 1 1 0-4h.1A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.3-1.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.9.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.9V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
  </svg>
)

export const IconPlus = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M12 5v14M5 12h14" />
  </svg>
)

export const IconSend = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M4 11.5 20 4l-7.5 16-2-6.5Z" />
  </svg>
)

export const IconArrowUp = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M12 19V5m0 0-6 6m6-6 6 6" />
  </svg>
)

export const IconTrash = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13" />
  </svg>
)

export const IconEdit = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="m4 20 4.2-1 10.6-10.6a2.3 2.3 0 0 0-3.2-3.2L5 15.8Z" />
    <path d="m13.8 7 3.2 3.2" />
  </svg>
)

export const IconStar = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="m12 3.5 2.6 5.4 5.9.8-4.3 4.1 1.1 5.9L12 17l-5.3 2.7 1.1-5.9-4.3-4.1 5.9-.8Z" />
  </svg>
)

export const IconDownload = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M12 4v11m0 0 4-4m-4 4-4-4M4 19h16" />
  </svg>
)

export const IconRefresh = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M20 12a8 8 0 1 1-2.3-5.7M20 4v4h-4" />
  </svg>
)

export const IconClose = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M6 6l12 12M18 6 6 18" />
  </svg>
)

export const IconPlay = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M7 5.5v13l11-6.5Z" />
  </svg>
)

export const IconPause = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className} strokeWidth={0} fill="currentColor">
    <rect x="7" y="5" width="3.6" height="14" rx="1.4" />
    <rect x="13.4" y="5" width="3.6" height="14" rx="1.4" />
  </svg>
)

export const IconVolume = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M4 9h4l5-4v14l-5-4H4Z" />
    <path d="M16 9.2a4 4 0 0 1 0 5.6M18.5 6.8a7.5 7.5 0 0 1 0 10.4" />
  </svg>
)

export const IconVolumeOff = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M4 9h4l5-4v14l-5-4H4Z" />
    <path d="m16 9.5 5 5M21 9.5l-5 5" />
  </svg>
)

export const IconAlert = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M12 3.5 21.5 20h-19Z" />
    <path d="M12 10v4.5M12 17.6h.01" />
  </svg>
)

export const IconHelp = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <circle cx="12" cy="12" r="9" />
    <path d="M9.4 9.3a2.7 2.7 0 1 1 3.7 2.5c-.7.3-1.1.9-1.1 1.6v.4M12 17.2h.01" />
  </svg>
)

export const IconSpark = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M6.3 6.3l2.8 2.8M14.9 14.9l2.8 2.8M17.7 6.3l-2.8 2.8M9.1 14.9l-2.8 2.8" />
  </svg>
)

export const IconWand = ({ size = 18, className }: P) => (
  <Sparkles size={size} strokeWidth={1.7} className={className} aria-hidden="true" />
)

export const IconCopy = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="9" y="9" width="12" height="12" rx="2" />
    <path d="M5 15V5a2 2 0 0 1 2-2h8" />
  </svg>
)

export const IconPaste = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M9 5H6.5A2.5 2.5 0 0 0 4 7.5v11A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5v-11A2.5 2.5 0 0 0 17.5 5H15" />
    <rect x="9" y="3" width="6" height="4" rx="1.5" />
    <path d="M8 12h8M8 16h6" />
  </svg>
)

export const IconUpload = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M12 20V9m0 0 4 4m-4-4-4 4M4 5h16" />
  </svg>
)

export const IconList = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01" />
  </svg>
)

export const IconSidebar = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="18" height="16" rx="2.5" />
    <path d="M9 4v16" />
  </svg>
)

export const IconCheck = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className} strokeWidth={2.6}>
    <path d="M4 12.5 9.5 18 20 6.5" />
  </svg>
)

export const IconChevron = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="m6 9.5 6 6 6-6" />
  </svg>
)

export const IconMic = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="9" y="2.5" width="6" height="11" rx="3" />
    <path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3.5M8.5 21.5h7" />
  </svg>
)

export const IconKey = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <circle cx="7.5" cy="15.5" r="4" />
    <path d="m10.4 12.6 8-8M16 7l2.5 2.5M18.5 4.5 21 7" />
  </svg>
)

export const IconExpand = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M10 20H4v-6M14 4h6v6" />
  </svg>
)

export const IconCollapse = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M4 14h6v6M20 10h-6V4" />
  </svg>
)

export const IconMinus = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="M5 12h14" />
  </svg>
)

export const IconUndo = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="m9 7-5 5 5 5" />
    <path d="M5 12h8a6 6 0 0 1 6 6" />
  </svg>
)

export const IconRedo = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="m15 7 5 5-5 5" />
    <path d="M19 12h-8a6 6 0 0 0-6 6" />
  </svg>
)

export const IconMap = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <path d="m3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3Z" />
    <path d="M9 3v15M15 6v15" />
  </svg>
)

export const IconImmersive = ({ size = 18, className }: P) => (
  <svg {...base(size)} className={className}>
    <rect x="3" y="4" width="18" height="14" rx="2" />
    <path d="M8 21h8M12 18v3" />
  </svg>
)
