import { useCallback, useEffect, useRef, useState } from 'react'
import { get, post } from '../lib/api'
import { useAsk, useToast } from '../lib/store'

/*
 * 一键多开云机（11-25 打磨 9）：CloudAccountBar「从晨羽智云添加」旁边的「多开云机」。
 * 新手版：默认只选台数（1–3）。镜像自动用最新的个人镜像，显卡自动和现在这台云机一样（找不到同款用第一个有货的），
 * 想改再点「更多选项」。确认框只写三句人话。每台一行进度：正在创建 → 正在开机 → ComfyUI 启动中 → 可以出片 ✓。
 * 后端每台建好自动设「空闲 30 分钟关机、不销毁」，运行后自动加进 ShotFilm（同一台不重复加）。
 * 关掉面板就不再跟踪（云机照样在建、照样计费）。
 */

const CONSOLE_URL = 'https://www.chenyu.cn'

type ImageItem = { image_id: string; title: string; size_gb: number | null; create_time: number | null; ready: boolean; status_text: string }
type GpuItem = { gpu_id: string; gpu_name: string; status: number | null; price_hour: number | null }
type CloudListItem = { gpu: string; added_instance_id: string | null }
type Quote = { per_hour: number | null; total_per_hour: number | null; count: number; gpu: GpuItem }
type CreateItem = {
  index: number
  ok: boolean
  instance_id: string
  title: string
  status_code: number | null
  idle_close: boolean
  idle_close_error: string
  error: string
}
type CreateOut = { created: number; failed: number; idle_close_failed: number; items: CreateItem[] }
type TrackOut = {
  found: boolean
  cloud: { status_code: number | null; status_text: string; running: boolean } | null
  instance: { id: string; name: string } | null
  created?: boolean
  comfy_ok: boolean
  note: string
}

/* creating = 平台还没列出来；booting = 列出来了还没跑起来；comfy = 云机在跑，等 ComfyUI */
type Phase = 'creating' | 'booting' | 'comfy' | 'ready' | 'cloud_timeout' | 'comfy_timeout' | 'failed' | 'no_url'
type Row = CreateItem & { phase: Phase; code: number | null; startedAt: number; endedAt: number; idleBusy?: boolean }

const POLL_MS = 5000
const CLOUD_WAIT_MS = 6 * 60 * 1000
const COMFY_WAIT_MS = 5 * 60 * 1000
const STEPS = ['正在创建', '正在开机', 'ComfyUI 启动中', '可以出片 ✓']
const STEP_INDEX: Record<Phase, number> = {
  creating: 0, booting: 1, cloud_timeout: 1, comfy: 2, no_url: 2, comfy_timeout: 2, ready: 3, failed: -1,
}
const ACTIVE: Phase[] = ['creating', 'booting', 'comfy']

function errText(error: unknown, fallback: string) {
  const msg = String((error as Error)?.message || '').trim()
  return msg || fallback
}

function waited(ms: number) {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rest = sec % 60
  return rest ? `${min} 分 ${rest} 秒` : `${min} 分钟`
}

function money(value: number | null | undefined) {
  return typeof value === 'number' ? `¥${value.toFixed(2)}` : '¥?'
}

/** 显卡型号比对用：去掉「× 2」张数、NVIDIA / GeForce 前缀、空格和横线，只留型号（RTX 4090 D → rtx4090d）。
   以前按全名比，平台两处写法稍有不同就对不上，默认落到列表第一个（RTX 3090）。 */
function gpuBase(name: string) {
  return name
    .replace(/\s*[×*]\s*\d+\s*$/, '')
    .replace(/\s+x\s*\d+\s*$/i, '')
    .toLowerCase()
    .replace(/nvidia|geforce/g, '')
    .replace(/[\s_\-·]+/g, '')
    .trim()
}

function sameGpu(a: string, b: string) {
  const x = gpuBase(a)
  const y = gpuBase(b)
  if (!x || !y) return false
  if (x === y) return true
  /* 一边带 rtx 一边不带（5090 / rtx5090） */
  return x.replace(/^rtx/, '') === y.replace(/^rtx/, '')
}

const outOfStock = (item: GpuItem) => item.status === 0

const sleep = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms))

export default function CloudCreatePanel({
  provider = 'chenyu',
  label = '晨羽智云',
  onClose,
  reload,
}: {
  provider?: string
  label?: string
  onClose: () => void
  /** 有云机加进 ShotFilm 后刷新机器列表 */
  reload: () => Promise<void>
}) {
  const ask = useAsk()
  const toast = useToast()
  const [images, setImages] = useState<ImageItem[] | null>(null)
  const [gpus, setGpus] = useState<GpuItem[] | null>(null)
  const [loadErr, setLoadErr] = useState('')
  const [imageId, setImageId] = useState('')
  const [gpuId, setGpuId] = useState('')
  /** 现在这台（已加进 ShotFilm 的那台优先）的显卡名；没认出来就是空 */
  const [currentGpu, setCurrentGpu] = useState('')
  const [count, setCount] = useState(1)
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [createErr, setCreateErr] = useState('')
  const [rows, setRows] = useState<Row[]>([])
  const [now, setNow] = useState(() => Date.now())
  const alive = useRef(true)
  const tokens = useRef<Record<string, number>>({})

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      tokens.current = {}
    }
  }, [])

  const anyActive = rows.some((row) => ACTIVE.includes(row.phase))
  useEffect(() => {
    if (!anyActive) return
    const t = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(t)
  }, [anyActive])

  /* 读镜像、显卡（都不花钱），自动选好：最新的个人镜像 + 和现在这台一样的显卡 */
  const load = useCallback(async () => {
    setLoadErr('')
    try {
      const [img, gpu, mine] = await Promise.all([
        get<{ items: ImageItem[] }>(`/comfy/cloud/${provider}/images`),
        get<{ items: GpuItem[] }>(`/comfy/cloud/${provider}/gpus`),
        get<{ items: CloudListItem[] }>(`/comfy/cloud/${provider}/instances`).catch(() => ({ items: [] as CloudListItem[] })),
      ])
      if (!alive.current) return
      const readyImages = (img.items || []).filter((item) => item.ready)
      readyImages.sort((a, b) => (b.create_time || 0) - (a.create_time || 0))
      const gpuItems = gpu.items || []
      setImages(readyImages)
      setGpus(gpuItems)
      setImageId((current) => current || readyImages[0]?.image_id || '')
      const current = (mine.items || []).find((item) => item.added_instance_id && item.gpu) || (mine.items || []).find((item) => item.gpu)
      const same = current ? gpuItems.find((item) => sameGpu(item.gpu_name, current.gpu)) : undefined
      setCurrentGpu(same ? same.gpu_name : current?.gpu || '')
      /* 同款没货也默认选同款（界面上标「没货」，让用户自己决定换不换），不悄悄换成别的卡 */
      const inStock = gpuItems.find((item) => !outOfStock(item)) || gpuItems[0]
      setGpuId((value) => value || same?.gpu_id || inStock?.gpu_id || '')
    } catch (error) {
      if (alive.current) setLoadErr(errText(error, '读取失败，检查网络后点「重试」'))
    }
  }, [provider])

  useEffect(() => {
    void load()
  }, [load])

  const patch = useCallback((id: string, change: Partial<Row>) => {
    if (!alive.current) return
    setRows((current) => current.map((row) => (row.instance_id === id ? { ...row, ...change } : row)))
  }, [])

  /* 跟踪一台：等平台建好跑起来，再等 ComfyUI 能连上（后端 track 每次顺手测一下 ComfyUI） */
  const follow = useCallback(async (id: string, stage: 'cloud' | 'comfy') => {
    const token = (tokens.current[id] || 0) + 1
    tokens.current[id] = token
    let inComfy = stage === 'comfy'
    let deadline = Date.now() + (inComfy ? COMFY_WAIT_MS : CLOUD_WAIT_MS)
    let reloaded = false
    while (alive.current && tokens.current[id] === token) {
      await sleep(POLL_MS)
      if (!alive.current || tokens.current[id] !== token) return
      try {
        const out = await post<TrackOut>(`/comfy/cloud/${provider}/instances/${id}/track`, {})
        if (!alive.current || tokens.current[id] !== token) return
        if (out.instance && (out.created || !reloaded)) {
          reloaded = true
          void reload()
        }
        if (out.cloud?.running) {
          if (!out.instance && out.note) {
            patch(id, { phase: 'no_url', code: out.cloud.status_code, endedAt: Date.now() })
            return
          }
          if (out.comfy_ok) {
            patch(id, { phase: 'ready', endedAt: Date.now() })
            toast.ok('有一台新云机可以出片了')
            return
          }
          if (!inComfy) {
            inComfy = true
            deadline = Date.now() + COMFY_WAIT_MS
          }
          patch(id, { phase: 'comfy', code: out.cloud.status_code })
        } else if (out.found && out.cloud) {
          patch(id, { phase: 'booting', code: out.cloud.status_code })
        }
      } catch {
        /* 查询偶尔失败不打断，下一轮再查 */
      }
      if (Date.now() >= deadline) {
        patch(id, { phase: inComfy ? 'comfy_timeout' : 'cloud_timeout', endedAt: Date.now() })
        return
      }
    }
  }, [patch, provider, reload, toast])

  function keepWaiting(row: Row) {
    const comfy = row.phase === 'comfy_timeout'
    patch(row.instance_id, { phase: comfy ? 'comfy' : 'booting', endedAt: 0 })
    setNow(Date.now())
    void follow(row.instance_id, comfy ? 'comfy' : 'cloud')
  }

  async function retryIdle(row: Row) {
    patch(row.instance_id, { idleBusy: true })
    try {
      await post(`/comfy/cloud/${provider}/instances/${row.instance_id}/idle-close`, {})
      patch(row.instance_id, { idle_close: true, idle_close_error: '', idleBusy: false })
      toast.ok('已设好：空闲 30 分钟自动关机')
    } catch {
      patch(row.instance_id, { idle_close_error: '还是没设上，用完记得手动关机', idleBusy: false })
    }
  }

  const gpu = (gpus || []).find((item) => item.gpu_id === gpuId)
  const image = (images || []).find((item) => item.image_id === imageId)

  async function create() {
    if (!imageId || !gpuId || busy) return
    setCreateErr('')
    setBusy(true)
    try {
      const quote = await get<Quote>(`/comfy/cloud/${provider}/quote?gpu_id=${encodeURIComponent(gpuId)}&count=${count}`)
      const gpuName = quote.gpu?.gpu_name || gpu?.gpu_name || ''
      const yes = await ask.confirm({
        title: `新建 ${count} 台云机？`,
        body: [
          `新建 ${count} 台 ${gpuName} 显卡云机，每台约 ${money(quote.per_hour)}/小时，合计约 ${money(quote.total_per_hour)}/小时。`,
          '建好就开始计费，空闲 30 分钟会自动关机。',
          '多开只是出片更快，不会更省钱。',
        ].join('\n'),
        okText: `新建 ${count} 台（开始计费）`,
        danger: true,
      })
      if (!yes) return
      const out = await post<CreateOut>(`/comfy/cloud/${provider}/create`, { image_id: imageId, gpu_id: gpuId, count })
      const start = Date.now()
      const next: Row[] = out.items.map((item) => ({
        ...item,
        instance_id: item.instance_id || `failed-${item.index}-${start}`,
        phase: item.ok ? 'creating' : 'failed',
        code: item.status_code,
        startedAt: start,
        endedAt: item.ok ? 0 : start,
      }))
      setRows((current) => [...next, ...current])
      setNow(Date.now())
      if (out.created) toast.ok(`已开始新建 ${out.created} 台`)
      if (out.failed) toast.err(`${out.failed} 台没建成，看下面的说明`)
      next.filter((row) => row.ok).forEach((row) => void follow(row.instance_id, 'cloud'))
    } catch (error) {
      setCreateErr(errText(error, '新建没成功，稍后再试'))
    } finally {
      setBusy(false)
    }
  }

  const loaded = images !== null && gpus !== null
  const noImage = images !== null && images.length === 0

  const isCurrent = (item: GpuItem) => !!currentGpu && sameGpu(item.gpu_name, currentGpu)
  const total = typeof gpu?.price_hour === 'number' ? gpu.price_hour * count : null

  return (
    <div className="sh-set-cloud-create sh-cc" role="dialog" aria-label="多开云机">
      <div className="sh-cc-head">
        <b>多开云机</b>
        <small className="sh-set-muted">用你的个人镜像新建，模型和工作流都在</small>
        <span style={{ flex: 1 }} />
        <button type="button" className="sh-set-btn xs" onClick={onClose}>关闭</button>
      </div>

      {loadErr ? (
        <div className="sh-set-note bad">{loadErr} <button type="button" className="sh-set-btn xs" onClick={() => void load()}>重试</button></div>
      ) : null}
      {!loadErr && !loaded ? <small className="sh-set-muted">正在读取镜像和显卡…</small> : null}

      {noImage ? (
        <div className="sh-set-note warn">
          <div>
            多开要先有一个「个人镜像」：在{label}控制台，把你现在这台云机「存储为镜像」（可能另收一点存储费）。
            不然新机器是空的，没有你的模型和工作流。存好后回来再点「多开云机」。
          </div>
          <div><a className="sh-set-btn xs primary" href={CONSOLE_URL} target="_blank" rel="noreferrer">去{label}控制台</a></div>
        </div>
      ) : null}

      {images && gpus && !noImage ? (
        <>
          <div className="sh-cc-row">
            <span className="sh-cc-label">新建几台</span>
            <div className="sh-cc-seg" role="radiogroup" aria-label="新建几台">
              {[1, 2, 3].map((n) => (
                <button key={n} type="button" role="radio" aria-checked={count === n}
                  className={count === n ? 'on' : undefined} onClick={() => setCount(n)}>{n} 台</button>
              ))}
            </div>
          </div>

          <div className="sh-cc-row top">
            <span className="sh-cc-label">显卡</span>
            {gpus.length ? (
              <div className="sh-cc-pick">
                {gpu && !more ? (
                  <div className="sh-cc-current">
                    <span className="gpu">{gpu.gpu_name}</span>
                    <span className="price">约 {money(gpu.price_hour)}/小时</span>
                    {isCurrent(gpu) ? <span className="sh-cc-tag">和现在这台一样</span> : null}
                    {outOfStock(gpu) ? <span className="sh-cc-tag warn">暂时没货</span> : null}
                    <button type="button" className="sh-set-btn xs" onClick={() => setMore(true)}>换一款</button>
                  </div>
                ) : null}
                {more ? (
                  <div className="sh-cc-gpus" role="radiogroup" aria-label="选显卡">
                    {gpus.map((item) => (
                      <button key={item.gpu_id} type="button" role="radio" aria-checked={item.gpu_id === gpuId}
                        className={`sh-cc-gpu${item.gpu_id === gpuId ? ' on' : ''}${outOfStock(item) ? ' out' : ''}`}
                        title={outOfStock(item) ? '平台显示这款暂时没货，选了可能建不成（没建成不扣钱）' : undefined}
                        onClick={() => setGpuId(item.gpu_id)}>
                        <span className="n">{item.gpu_name}</span>
                        <span className="p">约 {money(item.price_hour)}/小时</span>
                        <span className="tags">
                          {isCurrent(item) ? <span className="sh-cc-tag">现在这台</span> : null}
                          {outOfStock(item) ? <span className="sh-cc-tag warn">没货</span> : null}
                        </span>
                      </button>
                    ))}
                  </div>
                ) : null}
                {gpu && outOfStock(gpu) ? (
                  <small className="sh-set-tone warn">{gpu.gpu_name} 平台显示暂时没货，可以等几分钟，或者点「换一款」。没建成不扣钱。</small>
                ) : null}
                {!currentGpu ? <small className="sh-set-muted">没认出现在这台云机的显卡，先选了第一款有货的。</small> : null}
                {more ? (
                  <div><button type="button" className="sh-set-btn xs" onClick={() => setMore(false)}>收起</button></div>
                ) : null}
              </div>
            ) : (
              <small className="sh-set-tone warn">平台暂时没有可选的显卡，稍后再试</small>
            )}
          </div>

          <div className="sh-cc-row">
            <span className="sh-cc-label">镜像</span>
            {images.length > 1 ? (
              <select className="sh-cc-select" aria-label="选镜像" value={imageId} onChange={(event) => setImageId(event.target.value)}>
                {images.map((item, i) => (
                  <option key={item.image_id} value={item.image_id}>{item.title || '未命名镜像'}{i === 0 ? '（最新）' : ''}</option>
                ))}
              </select>
            ) : (
              <span className="sh-cc-value">{image?.title || '未命名镜像'}</span>
            )}
          </div>

          <div className="sh-cc-foot">
            <span className="sh-cc-total">
              {gpu ? <>合计约 <b>{money(total)}</b>/小时<small className="sh-set-muted">（{count} 台 × {money(gpu.price_hour)}，按秒计费）</small></> : null}
            </span>
            <button type="button" className="sh-set-btn sm primary" disabled={!imageId || !gpuId || busy}
              title={busy ? '正在新建，稍等' : !gpuId ? '平台暂时没有可选的显卡' : !imageId ? '还没有可用的个人镜像' : '会开始计费，点了先确认'} onClick={() => void create()}>
              {busy ? '请稍等…' : `新建 ${count} 台`}
            </button>
          </div>
        </>
      ) : null}

      {createErr ? (
        <div className="sh-set-note bad">
          <div>{createErr}</div>
          {/* 打磨 12：余额不够 / 没货时说清怎么办（没建成不扣钱） */}
          {/余额|充值|欠费/.test(createErr) ? (
            <div className="fix">怎么办：去{label}充值，到账后回来再点「新建」。没建成不扣钱。 <a className="sh-set-btn xs" href={CONSOLE_URL} target="_blank" rel="noreferrer">去{label}控制台</a></div>
          ) : /没货|库存|不足/.test(createErr) ? (
            <div className="fix">怎么办：等几分钟再点「新建」，或者点「换一款」选别的显卡。没建成不扣钱。</div>
          ) : null}
        </div>
      ) : null}

      {rows.length ? (
        <div className="sh-cc-jobs">
          {rows.map((row) => {
            const step = STEP_INDEX[row.phase]
            const spent = (row.endedAt || now) - row.startedAt
            const tip = row.ok
              ? `实例 ${row.instance_id}${row.code != null ? ` · 平台状态码 ${row.code}` : ''}${row.title ? ` · ${row.title}` : ''}`
              : undefined
            return (
              <div key={row.instance_id} title={tip} className="sh-cc-job">
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <b>第 {row.index} 台</b>
                  {row.phase === 'failed' ? <span className="sh-set-tone bad">{row.error || '没建成，稍后再试（没建成不扣钱）'}</span> : (
                    <span>
                      {STEPS.map((name, i) => (
                        <span key={name} className={i < step || row.phase === 'ready' ? 'sh-set-tone ok' : i === step ? 'sh-set-tone accent' : 'sh-set-muted'}
                          style={{ fontWeight: i === step ? 600 : 400 }}>
                          {i ? ' → ' : ''}{name}
                        </span>
                      ))}
                    </span>
                  )}
                  {row.ok ? <small className="sh-set-muted">已等 {waited(spent)}</small> : null}
                </div>
                {row.ok && !row.idle_close ? (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                    <small className="sh-set-tone warn">{row.idle_close_error || '空闲自动关机没设上，用完记得手动关机'}</small>
                    <button type="button" className="sh-set-btn xs" disabled={row.idleBusy} onClick={() => void retryIdle(row)}>{row.idleBusy ? '设置中…' : '再试一次'}</button>
                  </div>
                ) : null}
                {row.phase === 'cloud_timeout' ? (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <small className="sh-set-tone warn">平台还没开好，可能在排队，可以再等等。</small>
                    <button type="button" className="sh-set-btn xs" onClick={() => keepWaiting(row)}>继续等</button>
                  </div>
                ) : null}
                {row.phase === 'comfy_timeout' ? (
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <small className="sh-set-tone warn">ComfyUI 一直没起来，可能镜像里没设开机自启；可以再等等，或在下面机器卡片上改地址。</small>
                    <button type="button" className="sh-set-btn xs" onClick={() => keepWaiting(row)}>继续等</button>
                  </div>
                ) : null}
                {row.phase === 'no_url' ? (
                  <small className="sh-set-tone warn">云机开好了，但没找到 ComfyUI 地址，点上面「从{label}添加」手动选一个。</small>
                ) : null}
              </div>
            )
          })}
          {anyActive ? <small className="sh-set-muted">关掉这里也没关系，云机会照常开好（照常计费），之后在「从{label}添加」里能看到。</small> : null}
        </div>
      ) : null}
    </div>
  )
}
