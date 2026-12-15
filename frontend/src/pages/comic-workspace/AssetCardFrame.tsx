/* 剧本工作台 · 素材卡外壳（.sh-acard）。
   素材卡本身还写在 ComicWorkspace 的列表循环里，hook 不能在循环里调，所以只把最外层 div 抽成这个小组件：
   出图状态「刚变成」失败 / 完成时加 .sf-just-failed / .sf-just-done（约 700ms），打开页面时已经失败 / 已有图的卡不动。
   样式在 styles/motion.css。 */
import type { HTMLAttributes, ReactNode } from 'react'
import { useJustBecame } from '../../lib/useJustBecame'

/** busy：生成中 / 排队中；failed：出图失败；done：有形象图且不在生成；idle：无图、也没在生成 */
export type AssetCardPhase = 'busy' | 'failed' | 'done' | 'idle'

type AssetCardFrameProps = HTMLAttributes<HTMLDivElement> & {
  phase: AssetCardPhase
  children?: ReactNode
}

export default function AssetCardFrame({ phase, className, children, ...rest }: AssetCardFrameProps) {
  const justFailed = useJustBecame<AssetCardPhase>(phase, 'failed')
  const justDone = useJustBecame<AssetCardPhase>(phase, 'done')
  return (
    <div {...rest} className={`${className || ''}${justFailed ? ' sf-just-failed' : ''}${justDone ? ' sf-just-done' : ''}`}>
      {children}
    </div>
  )
}
