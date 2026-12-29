import { useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { ArrowLeftRight, ChevronsLeftRight, RotateCcw } from 'lucide-react'
import Modal from './Modal'
import './CanvasImageCompare.css'

export type CompareImage = { id: string; label: string; url: string }

const center = { x: 50, y: 50 }
const clamp = (n: number) => Math.max(0, Math.min(100, n))

export default function CanvasImageCompare({ images, onClose }: { images: CompareImage[]; onClose: () => void }) {
  const [sizes, setSizes] = useState<Record<string, { width: number; height: number } | null>>({})
  const [tries, setTries] = useState<Record<string, number>>({})
  const [reference, setReference] = useState(images[0])
  const [swapped, setSwapped] = useState(false)
  const [wipe, setWipe] = useState(false)
  const [split, setSplit] = useState(50)
  const [zoom, setZoom] = useState(1)
  const [focus, setFocus] = useState(center)
  const pan = useRef({ x: 0, y: 0, width: 0, height: 0, start: center })
  const result = images[images.length - 1]
  const pair = swapped ? [result, reference] : [reference, result]
  const ready = pair.every(image => sizes[image.id])
  const sliding = ready && wipe

  function reset() {
    setZoom(1)
    setFocus(center)
    setSplit(50)
  }

  function move(event: PointerEvent<HTMLDivElement>) {
    const pane = event.currentTarget
    if (!pane.hasPointerCapture(event.pointerId)) return
    if (zoom === 1 && sliding) {
      const box = pane.getBoundingClientRect()
      setSplit(Math.round(clamp(100 * (event.clientX - box.left) / box.width)))
    } else if (zoom > 1) {
      const { start, x, y, width, height } = pan.current
      setFocus({
        x: width > 0 ? clamp(start.x + (x - event.clientX) * 100 / width) : start.x,
        y: height > 0 ? clamp(start.y + (y - event.clientY) * 100 / height) : start.y,
      })
    }
  }

  return (
    <Modal open title="图片对照" width={1220} onClose={onClose}>
      <div className="sf-image-pair">
        <div className="sf-image-pair-tools">
          <div role="group" aria-label="查看方式">
            <button type="button" aria-pressed={!sliding} onClick={() => setWipe(false)}>并排</button>
            <button type="button" disabled={!ready} aria-pressed={!!sliding} onClick={() => setWipe(true)}>滑动</button>
          </div>
          <button type="button" title="交换左右" aria-label="交换左右" onClick={() => setSwapped(!swapped)}><ArrowLeftRight size={16} /></button>
          <span>{zoom > 1 ? '拖动画面同步查看细节' : sliding ? '拖动分界线，或用左右键微调' : '双击图片放大同一位置'}</span>
          <div role="group" aria-label="同步缩放">
            {[1, 2, 4].map(scale => (
              <button type="button" key={scale} aria-label={'同步放大到 ' + scale + ' 倍'} aria-pressed={scale === zoom}
                onClick={() => scale === 1 ? reset() : setZoom(scale)}>{scale}×</button>
            ))}
          </div>
          <button type="button" aria-label="复位" title="复位" onClick={reset}><RotateCcw size={15} /></button>
        </div>
        <div className="sf-image-pair-captions">
          {pair.map(({ label, id }, i) => (
            <div key={id === result.id ? 'result' : 'reference'}><b>{i ? 'B' : 'A'}</b>
              {id === reference.id && images.length > 2 ? (
                <select aria-label="选择对照参考图" title={label} value={id}
                  onChange={e => setReference(images[e.currentTarget.selectedIndex])}>
                  {images.slice(0, -1).map((image, index) => (
                    <option key={image.id} value={image.id}>{index + 1} · {image.label}</option>
                  ))}
                </select>
              ) : <strong title={label}>{label}</strong>}
              {sizes[id] === null ? <button type="button" aria-label={'重试加载 ' + label} onClick={() => {
                setTries({ ...tries, [id]: (tries[id] || 0) + 1 })
                setSizes(old => { const next = { ...old }; delete next[id]; return next })
              }}>加载失败 · 重试</button> : <small>{sizes[id] ? sizes[id].width + ' × ' + sizes[id].height : '加载中…'}</small>}
            </div>
          ))}
        </div>
        <div className="sf-image-pair-stage" data-wipe={!!sliding} data-zoom={zoom > 1}
          style={{ '--scale': zoom, '--pan-x': 0.5 - focus.x / 100, '--pan-y': 0.5 - focus.y / 100 } as CSSProperties}>
          {pair.map(({ id, url, label }, i) => (
            <div key={id} className="sf-image-pair-pane"
              style={sliding && i === 1 ? { clipPath: 'inset(0 0 0 ' + split + '%)' } : undefined}
              onPointerDown={e => {
                if (e.button !== 0 || !e.isPrimary || (!sliding && zoom === 1)) return
                e.currentTarget.setPointerCapture(e.pointerId)
                if (zoom === 1) return move(e)
                // 同步两图的相对位置；拖动距离取实际放大后超出窗口的部分，不把黑边算进去。
                const box = e.currentTarget.getBoundingClientRect()
                const image = e.currentTarget.querySelector('img')!.getBoundingClientRect()
                pan.current = { x: e.clientX, y: e.clientY, start: focus,
                  width: image.width - box.width, height: image.height - box.height }
              }}
              onPointerMove={move}
              onDoubleClick={e => {
                if (zoom > 1) return reset()
                const box = e.currentTarget.querySelector('img')!.getBoundingClientRect()
                setFocus({ x: clamp(100 * (e.clientX - box.left) / box.width), y: clamp(100 * (e.clientY - box.top) / box.height) })
                setZoom(2)
              }}>
              <img key={tries[id] || 0} src={url} alt={label} draggable={false}
                style={sizes[id] ? { '--ratio': sizes[id].width / sizes[id].height } as CSSProperties : undefined}
                onLoad={e => {
                  const { naturalWidth: width, naturalHeight: height } = e.currentTarget
                  setSizes(old => ({ ...old, [id]: { width, height } }))
                }}
                onError={() => setSizes(old => ({ ...old, [id]: null }))} />
            </div>
          ))}
          {sliding && (
            <div className="sf-image-pair-divider" role="slider" aria-label="对照分界线" tabIndex={0}
              aria-valuemin={0} aria-valuemax={100} aria-valuenow={split} aria-valuetext={'A ' + split + '%，B ' + (100 - split) + '%'}
              style={{ left: split + '%' }}
              onPointerDown={e => { e.currentTarget.focus(); e.currentTarget.setPointerCapture(e.pointerId) }}
              onPointerMove={e => {
                if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
                const box = e.currentTarget.parentElement!.getBoundingClientRect()
                setSplit(Math.round(clamp(100 * (e.clientX - box.left) / box.width)))
              }}
              onKeyDown={e => {
                const step = e.shiftKey ? 10 : 1
                const next: Record<string, number> = { ArrowLeft: split - step, ArrowRight: split + step, Home: 0, End: 100 }
                if (!(e.key in next)) return
                e.preventDefault()
                e.stopPropagation()
                setSplit(clamp(next[e.key]))
              }}>
              <ChevronsLeftRight size={18} />
            </div>
          )}
        </div>
      </div>
    </Modal>
  )
}
