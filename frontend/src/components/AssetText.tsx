import { useMemo, type ReactNode } from 'react'
import { thumbUrl } from '../lib/api'
import type { ProjectAsset } from '../lib/types'

export type RefImages = Map<string, string>

/**
 * `**加粗**` 与资产引用 `名字[creative-asset:资产id]` 一并扫；引用渲染成
 * 「小图 + @名字」胶囊 —— UUID 是给机器看的，不露给用户。
 *
 * 片段描述（ClipPrompt）与分集剧本 / 人物小传（AssetText）共用这一套语法，
 * 避免两处各写一遍解析器。`sub` 传资产 id 时从项目资产里找小图。
 */
export function inlineNodes(
  text: string,
  keyPrefix: string,
  imgs: RefImages,
  /** 资产 id → 正式名字。传了就按真名切分：「右手拿抹布[…]」只把「抹布」做成胶囊，前面的字照常显示 */
  names?: Map<string, string>,
): ReactNode[] {
  const out: ReactNode[] = []
  // 「名字」不能吞掉一整句话：拆镜/提示词模型偶尔把资产 token 接在句子后面
  // （实测「二十多岁，短黑发，…背着旧钓箱[creative-asset:…]」被当成一个引用，
  // 渲染成一条 776px 的胶囊，把整行顶出去）。所以名字里不许有句读，且限长。
  const re =
    /\*\*(.+?)\*\*|([^\s\[\]（）()：:，,；;。.、!！?？]{1,20})\[creative-asset:([0-9a-fA-F-]{6,})\]/g
  let last = 0
  let i = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index))
    if (m[1] !== undefined) {
      out.push(<strong key={`${keyPrefix}-b${i++}`}>{m[1]}</strong>)
    } else {
      const img = imgs.get(m[3])
      const real = names?.get(m[3])
      let label = m[2]
      /* 模型常把标记贴在一长串字后面（「右手拿抹布[…]」「【小镇渡口[…]」）：知道真名时只把真名做成胶囊 */
      if (real && label !== real) {
        if (label.endsWith(real)) {
          out.push(label.slice(0, label.length - real.length))
          label = real
        } else if (real.startsWith(label) || label.length > real.length + 2) {
          const at = label.lastIndexOf(real.slice(0, 1))
          if (at > 0 && real.startsWith(label.slice(at))) {
            out.push(label.slice(0, at))
            label = label.slice(at)
          }
        }
      }
      out.push(
        <span className="sf-ref" key={`${keyPrefix}-r${i++}`} title={`素材引用：${real || label}`}>
          {/* 这里只有 16px 高，别为它下整张定妆图（线上实测一张 700KB） */}
          {img ? <img src={thumbUrl(img, 64)} alt="" decoding="async" /> : null}
          @{label}
        </span>,
      )
    }
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out.length > 0 ? out : [text]
}

const refImages = (assets?: ProjectAsset[]): RefImages => {
  const m: RefImages = new Map()
  for (const a of assets || []) {
    if (a.image_url) m.set(a.id, a.image_url)
  }
  return m
}

/**
 * 一段带资产引用的纯文本：保留换行，引用渲染成胶囊。
 *
 * 分集剧本、人物小传这些地方的一句话里经常点名角色 / 场景，用这个渲染
 * 才能看到「小图 + @名字」，而不是裸名字或内部 token。
 */
export default function AssetText({
  text,
  assets,
  className,
}: {
  text: string
  /** 项目资产：用来给引用配小图；不传就只渲染 @名字 胶囊 */
  assets?: ProjectAsset[]
  className?: string
}) {
  const imgs = useMemo(() => refImages(assets), [assets])
  const names = useMemo(() => new Map((assets || []).map((a) => [a.id, a.name])), [assets])
  return (
    <div className={className} style={{ whiteSpace: 'pre-wrap' }}>
      {text ? inlineNodes(text, 'at', imgs, names) : null}
    </div>
  )
}
