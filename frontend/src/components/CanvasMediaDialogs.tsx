import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { mediaUrl } from '../lib/api'
import Modal from './Modal'

/* ---------- 画布节点工具条用到的图片处理（全部在浏览器里做，不花额度） ---------- */

export type NormRect = { x: number; y: number; w: number; h: number }

export async function loadBitmap(url: string): Promise<ImageBitmap> {
  const response = await fetch(mediaUrl(url))
  if (!response.ok) throw new Error(`读取图片失败（${response.status}）`)
  return createImageBitmap(await response.blob())
}

function canvasToBlob(canvas: HTMLCanvasElement, type = 'image/png', quality = 0.92): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('图片导出失败'))), type, quality)
  })
}

function makeCanvas(width: number, height: number) {
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(width))
  canvas.height = Math.max(1, Math.round(height))
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('浏览器不支持图片处理')
  return { canvas, ctx }
}

export async function cropBitmap(bitmap: ImageBitmap, rect: NormRect): Promise<Blob> {
  const sx = Math.round(rect.x * bitmap.width)
  const sy = Math.round(rect.y * bitmap.height)
  const sw = Math.max(1, Math.round(rect.w * bitmap.width))
  const sh = Math.max(1, Math.round(rect.h * bitmap.height))
  const { canvas, ctx } = makeCanvas(sw, sh)
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh)
  return canvasToBlob(canvas)
}

/**
 * 按 rows×cols 切图：每格取整数宽高，除不尽的余数全部给最后一列 / 最后一行，
 * 保证格子首尾相接、没有缝隙也不重叠，拼回去就是原图。
 */
export async function splitBitmap(bitmap: ImageBitmap, rows: number, cols: number): Promise<Blob[]> {
  const cellW = Math.floor(bitmap.width / cols)
  const cellH = Math.floor(bitmap.height / rows)
  if (cellW < 1 || cellH < 1) throw new Error(`图片太小（${bitmap.width}×${bitmap.height}），切不成 ${rows}×${cols}`)
  const out: Blob[] = []
  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const x0 = c * cellW
      const x1 = c === cols - 1 ? bitmap.width : x0 + cellW
      const y0 = r * cellH
      const y1 = r === rows - 1 ? bitmap.height : y0 + cellH
      const { canvas, ctx } = makeCanvas(x1 - x0, y1 - y0)
      ctx.drawImage(bitmap, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0)
      out.push(await canvasToBlob(canvas))
    }
  }
  return out
}

export async function transformBitmap(bitmap: ImageBitmap, mode: 'rotate' | 'flip'): Promise<Blob> {
  const rotate = mode === 'rotate'
  const { canvas, ctx } = makeCanvas(rotate ? bitmap.height : bitmap.width, rotate ? bitmap.width : bitmap.height)
  if (rotate) {
    ctx.translate(canvas.width, 0)
    ctx.rotate(Math.PI / 2)
  } else {
    ctx.translate(canvas.width, 0)
    ctx.scale(-1, 1)
  }
  ctx.drawImage(bitmap, 0, 0)
  return canvasToBlob(canvas)
}

/** 抽帧宫格：把若干帧按 cols 列拼成一张联系表，左上角标序号和时间 */
export async function contactSheet(frames: Array<{ bitmap: ImageBitmap; time: number }>, cols: number): Promise<Blob> {
  if (!frames.length) throw new Error('没有抽到画面')
  const cellW = Math.min(640, frames[0].bitmap.width)
  const cellH = Math.round((cellW * frames[0].bitmap.height) / frames[0].bitmap.width)
  const gap = 6
  const rows = Math.ceil(frames.length / cols)
  const { canvas, ctx } = makeCanvas(cols * cellW + (cols + 1) * gap, rows * cellH + (rows + 1) * gap)
  ctx.fillStyle = '#0b0b0e'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  frames.forEach((frame, index) => {
    const x = gap + (index % cols) * (cellW + gap)
    const y = gap + Math.floor(index / cols) * (cellH + gap)
    ctx.drawImage(frame.bitmap, x, y, cellW, cellH)
    const label = `${String(index + 1).padStart(2, '0')}  ${frame.time.toFixed(1)}s`
    ctx.font = `600 ${Math.max(14, Math.round(cellW / 26))}px sans-serif`
    const tw = ctx.measureText(label).width
    ctx.fillStyle = 'rgba(0, 0, 0, 0.6)'
    ctx.fillRect(x + 8, y + 8, tw + 16, Math.max(24, Math.round(cellW / 18)))
    ctx.fillStyle = '#fff'
    ctx.textBaseline = 'middle'
    ctx.fillText(label, x + 16, y + 8 + Math.max(24, Math.round(cellW / 18)) / 2)
  })
  return canvasToBlob(canvas, 'image/jpeg', 0.9)
}

/** 读视频时长：先看画布里正在显示的 video，没有就临时加载一次元数据 */
export function videoDuration(url: string, existing?: HTMLVideoElement | null): Promise<number> {
  if (existing && Number.isFinite(existing.duration) && existing.duration > 0) {
    return Promise.resolve(existing.duration)
  }
  return new Promise((resolve, reject) => {
    const video = document.createElement('video')
    const timer = window.setTimeout(() => {
      cleanup()
      reject(new Error('读取视频时长超时'))
    }, 10000)
    function cleanup() {
      window.clearTimeout(timer)
      video.removeAttribute('src')
      video.load()
    }
    video.preload = 'metadata'
    video.muted = true
    video.onloadedmetadata = () => {
      const duration = video.duration
      cleanup()
      if (Number.isFinite(duration) && duration > 0) resolve(duration)
      else reject(new Error('读不到视频时长'))
    }
    video.onerror = () => {
      cleanup()
      reject(new Error('视频加载失败'))
    }
    video.src = mediaUrl(url)
  })
}

/* ---------- 宫格裁切 ---------- */

const GRID_LAYOUTS: Array<{ key: string; label: string; rows: number; cols: number; hint: string }> = [
  { key: '1x3', label: '横向三联', rows: 1, cols: 3, hint: '三视图、左右并排的设定图' },
  { key: '1x2', label: '左右两张', rows: 1, cols: 2, hint: '对比图、正反面' },
  { key: '2x1', label: '上下两张', rows: 2, cols: 1, hint: '上下拼接的分镜' },
  { key: '2x2', label: '四宫格', rows: 2, cols: 2, hint: '四角度空镜、表情包' },
  { key: '3x3', label: '九宫格', rows: 3, cols: 3, hint: '九宫格分镜、抽帧宫格' },
  { key: '1x4', label: '横向四联', rows: 1, cols: 4, hint: '脸部特写 + 三视图' },
]

export function GridSplitDialog({
  src, busy, onClose, onConfirm,
}: {
  src: string
  busy: boolean
  onClose: () => void
  onConfirm: (rows: number, cols: number) => void
}) {
  const [layout, setLayout] = useState(GRID_LAYOUTS[0])
  return (
    <Modal open title="宫格裁切" sub="按网格把一张图切成多张，每张生成一个新素材节点" width={720} onClose={onClose}
      footer={
        <>
          <button className="sf-btn" onClick={onClose} disabled={busy}>取消</button>
          <button className="sf-btn primary" onClick={() => onConfirm(layout.rows, layout.cols)} disabled={busy}>
            {busy ? <span className="sf-spin" /> : null}
            切成 {layout.rows * layout.cols} 张
          </button>
        </>
      }>
      <div className="sh-md-grid-opts">
        {GRID_LAYOUTS.map((item) => (
          <button key={item.key} type="button" className={item.key === layout.key ? 'on' : ''} onClick={() => setLayout(item)} title={item.hint}>
            <span className="fig" style={{ gridTemplateColumns: `repeat(${item.cols}, 1fr)`, gridTemplateRows: `repeat(${item.rows}, 1fr)` }}>
              {Array.from({ length: item.rows * item.cols }, (_, i) => <i key={i} />)}
            </span>
            <span>{item.label}</span>
          </button>
        ))}
      </div>
      <div className="sh-md-stage">
        <div className="sh-md-imgwrap">
          <img src={mediaUrl(src)} alt="" draggable={false} />
          <div className="sh-md-gridlines" style={{ gridTemplateColumns: `repeat(${layout.cols}, 1fr)`, gridTemplateRows: `repeat(${layout.rows}, 1fr)` }}>
            {Array.from({ length: layout.rows * layout.cols }, (_, i) => <i key={i}><b>{i + 1}</b></i>)}
          </div>
        </div>
      </div>
    </Modal>
  )
}

/* ---------- 裁切 ---------- */

const CROP_RATIOS: Array<{ key: string; label: string; value: number | null }> = [
  { key: 'free', label: '自由', value: null },
  { key: '1:1', label: '1:1', value: 1 },
  { key: '16:9', label: '16:9', value: 16 / 9 },
  { key: '9:16', label: '9:16', value: 9 / 16 },
  { key: '4:3', label: '4:3', value: 4 / 3 },
  { key: '3:4', label: '3:4', value: 3 / 4 },
]

export function CropDialog({
  src, busy, onClose, onConfirm,
}: {
  src: string
  busy: boolean
  onClose: () => void
  onConfirm: (rect: NormRect) => void
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null)
  const [ratioKey, setRatioKey] = useState('free')
  const [rect, setRect] = useState<NormRect>({ x: 0.1, y: 0.1, w: 0.8, h: 0.8 })
  const drag = useRef<{ mode: 'move' | 'resize'; startX: number; startY: number; start: NormRect } | null>(null)
  const ratio = CROP_RATIOS.find((item) => item.key === ratioKey)?.value ?? null

  /* 选了固定比例：在原图上换算成归一化宽高，居中放一个最大的框 */
  function applyRatio(key: string) {
    setRatioKey(key)
    const value = CROP_RATIOS.find((item) => item.key === key)?.value ?? null
    if (!value || !natural || !natural.w || !natural.h) return
    const imgRatio = natural.w / natural.h
    let w = 0.9
    let h = (w * imgRatio) / value
    if (h > 0.9) {
      h = 0.9
      w = (h * value) / imgRatio
    }
    setRect({ x: (1 - w) / 2, y: (1 - h) / 2, w, h })
  }

  useEffect(() => {
    if (natural && ratio) applyRatio(ratioKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [natural])

  function onPointerDown(event: ReactPointerEvent, mode: 'move' | 'resize') {
    event.preventDefault()
    event.stopPropagation()
    ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    /* 按下时 preventDefault 会让框拿不到焦点；手动给它焦点，松手后就能接着用方向键微调 */
    wrapRef.current?.querySelector<HTMLElement>('.sh-md-crop')?.focus({ preventScroll: true })
    drag.current = { mode, startX: event.clientX, startY: event.clientY, start: rect }
  }

  /** 从 s 出发移动（move）或改大小（resize）dx / dy（按图片宽高的比例算）；图片还没读出来时返回 null */
  function movedRect(s: NormRect, mode: 'move' | 'resize', dx: number, dy: number): NormRect | null {
    if (!natural || !natural.w || !natural.h) return null
    if (mode === 'move') {
      return {
        ...s,
        x: Math.max(0, Math.min(1 - s.w, s.x + dx)),
        y: Math.max(0, Math.min(1 - s.h, s.y + dy)),
      }
    }
    let w = Math.max(0.05, Math.min(1 - s.x, s.w + dx))
    let h = Math.max(0.05, Math.min(1 - s.y, s.h + dy))
    if (ratio) {
      const imgRatio = natural.w / natural.h
      h = (w * imgRatio) / ratio
      if (s.y + h > 1) {
        h = 1 - s.y
        w = (h * ratio) / imgRatio
      }
    }
    return { ...s, w, h }
  }

  function onPointerMove(event: ReactPointerEvent) {
    const state = drag.current
    const box = wrapRef.current?.getBoundingClientRect()
    if (!state || !box) return
    const next = movedRect(state.start, state.mode, (event.clientX - state.startX) / box.width, (event.clientY - state.startY) / box.height)
    if (next) setRect(next)
  }

  /* 打磨17：裁切框以前只能用鼠标拖；现在点一下框（或 Tab 到框上）后，方向键移动，Shift+方向键改大小，每次 1% */
  function onCropKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const step = 0.01
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
    if (!dx && !dy) return
    event.preventDefault()
    event.stopPropagation()
    const next = movedRect(rect, event.shiftKey ? 'resize' : 'move', dx, dy)
    if (next) setRect(next)
  }

  /* 图片读不出来时 onError 把 natural 记成 0×0（不另加状态） */
  const imageFailed = natural !== null && (!natural.w || !natural.h)
  const px = natural ? (imageFailed ? '图片没读出来' : `${Math.round(rect.w * natural.w)} × ${Math.round(rect.h * natural.h)}`) : '正在读取图片…'
  return (
    <Modal open title="裁切" sub="拖动框体移动，拖右下角调整大小（点一下框后也能用方向键移动、Shift+方向键调大小）；裁好的图会生成一个新素材节点" width={760} onClose={onClose}
      footer={
        <>
          <span className="sf-small sf-muted">{px}</span>
          <span className="sf-grow" />
          <button className="sf-btn" onClick={onClose} disabled={busy}>取消</button>
          <button className="sf-btn primary" onClick={() => onConfirm(rect)} disabled={busy || !natural || imageFailed}>
            {busy ? <span className="sf-spin" /> : null}
            裁切
          </button>
        </>
      }>
      <div className="sh-md-ratios">
        {CROP_RATIOS.map((item) => (
          <button key={item.key} type="button" className={item.key === ratioKey ? 'on' : ''} onClick={() => applyRatio(item.key)}>
            {item.label}
          </button>
        ))}
      </div>
      <div className="sh-md-stage">
        <div className="sh-md-imgwrap" ref={wrapRef} onPointerMove={onPointerMove} onPointerUp={() => { drag.current = null }}
          onPointerCancel={() => { drag.current = null }}>
          <img src={mediaUrl(src)} alt="" draggable={false}
            onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
            onError={() => setNatural({ w: 0, h: 0 })} />
          {imageFailed ? <div className="sf-hint sh-md-error">图片读不出来（文件可能已被删除，或后端没开），关掉后再试</div> : null}
          {natural && !imageFailed ? (
            <div className="sh-md-crop" style={{ left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.w * 100}%`, height: `${rect.h * 100}%` }}
              tabIndex={0}
              role="group"
              aria-label="裁切框：方向键移动，Shift+方向键调整大小"
              onKeyDown={onCropKeyDown}
              onPointerDown={(event) => onPointerDown(event, 'move')}>
              <span className="handle" onPointerDown={(event) => onPointerDown(event, 'resize')} />
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
  )
}

/* ---------- 剪辑（视频截取片段） ---------- */

export function TrimDialog({
  src, initialTime, busy, onClose, onConfirm,
}: {
  src: string
  initialTime: number
  busy: boolean
  onClose: () => void
  onConfirm: (start: number, end: number) => void
}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [duration, setDuration] = useState(0)
  const [start, setStart] = useState(0)
  const [end, setEnd] = useState(0)
  const [now, setNow] = useState(0)
  const fmt = (value: number) => `${value.toFixed(2)}s`

  return (
    <Modal open title="剪辑" sub="截取视频的一段，生成一个新的视频素材节点（原视频不变）" width={720} onClose={onClose}
      footer={
        <>
          <span className="sf-small sf-muted">截取 {fmt(Math.max(0, end - start))}</span>
          <span className="sf-grow" />
          <button className="sf-btn" onClick={onClose} disabled={busy}>取消</button>
          <button className="sf-btn primary" onClick={() => onConfirm(start, end)} disabled={busy || duration <= 0 || end - start < 0.2}>
            {busy ? <span className="sf-spin" /> : null}
            截取这一段
          </button>
        </>
      }>
      <div className="sh-md-stage">
        <video ref={videoRef} className="sh-md-video" src={mediaUrl(src)} controls playsInline
          onLoadedMetadata={(event) => {
            const d = event.currentTarget.duration
            if (!Number.isFinite(d) || d <= 0) return
            setDuration(d)
            const t = Math.min(Math.max(0, initialTime), d)
            setStart(t > 0.2 && t < d - 0.2 ? t : 0)
            setEnd(d)
            event.currentTarget.currentTime = t
          }}
          onTimeUpdate={(event) => setNow(event.currentTarget.currentTime)}
          onError={() => setDuration(-1)} />
      </div>
      {/* 打磨17：视频读不出来时以前一直写「正在读取视频…」；onError 把时长记成 -1 */}
      {duration > 0 ? (
        <div className="sh-md-trim">
          <label>
            <span>起点</span>
            <input type="range" min={0} max={duration} step={0.05} value={start}
              onChange={(event) => {
                const value = Math.min(Number(event.target.value), end - 0.2)
                setStart(Math.max(0, value))
                if (videoRef.current) videoRef.current.currentTime = Math.max(0, value)
              }} />
            <b>{fmt(start)}</b>
            <button type="button" className="sf-btn sm" onClick={() => setStart(Math.min(now, end - 0.2))}>设为当前</button>
          </label>
          <label>
            <span>终点</span>
            <input type="range" min={0} max={duration} step={0.05} value={end}
              onChange={(event) => {
                const value = Math.max(Number(event.target.value), start + 0.2)
                setEnd(Math.min(duration, value))
                if (videoRef.current) videoRef.current.currentTime = Math.min(duration, value)
              }} />
            <b>{fmt(end)}</b>
            <button type="button" className="sf-btn sm" onClick={() => setEnd(Math.max(now, start + 0.2))}>设为当前</button>
          </label>
        </div>
      ) : (
        <div className="sf-hint">{duration < 0 ? '视频读不出来（文件可能已被删除，或后端没开），关掉后再试' : '正在读取视频…'}</div>
      )}
    </Modal>
  )
}
