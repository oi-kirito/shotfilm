/**
 * C3（11-25）：同一张画布在两个窗口 / 标签页同时打开时的检测与「只读 / 接管」。
 *
 * - 编辑权：localStorage `sf_canvas_lock:<画布 id>` 里记着谁在编辑（每个页面实例一个随机 id）和心跳时间，
 *   拿到编辑权的窗口每 1.5 秒写一次心跳。
 * - 互相打招呼：BroadcastChannel（ping / pong / takeover / released / saved）。浏览器没有 BroadcastChannel 时
 *   退回只看心跳（5 秒没更新就当那边已经没了）。
 * - 不误判：关窗口 / 刷新时主动删锁；浏览器崩溃留下的锁没人回 ping（或心跳停了），新窗口直接拿到编辑权；
 *   只读窗口每 2 秒确认一次，连续两次确认对方不在了，就自动恢复可编辑（几秒内）。
 * - 「在这里接管」：先写锁再广播，原来的窗口把没存的改动存掉后变只读；这边按服务器最新内容重新读一遍再开始编辑。
 */
import { useEffect, useMemo, useRef, useState } from 'react'

export type CanvasPresenceMode = 'checking' | 'owner' | 'conflict' | 'readonly'

export const PRESENCE_LOCK_PREFIX = 'sf_canvas_lock:'
export const PRESENCE_CHANNEL = 'shotfilm-canvas-presence'
export const PRESENCE_HEARTBEAT_MS = 1500
export const PRESENCE_STALE_MS = 5000
const PING_WAIT_MS = 700
const RECOVER_TICK_MS = 2000
const RECOVER_MISSES = 2
const TAKEOVER_WAIT_MS = 3000

export type PresenceLock = { owner: string; ts: number }

export const PRESENCE_TEXT = {
  conflict: '这张画布在另一个窗口（或标签页）里打开着。两边同时改，后保存的会把先保存的覆盖掉。',
  readonly:
    '只读查看：这张画布正在另一个窗口里编辑，这里不能编辑、保存或生成。那边保存后这里会自动刷新；关掉那个窗口后，这里几秒内会自动恢复可编辑。',
  takenOver:
    '另一个窗口已接管编辑。这里可以查看画布，改动会随对方保存而更新。',
  lostSilently:
    '这张画布已经在另一个窗口里接着编辑了（这个窗口刚才可能有一阵没响应），这里改为只读。这里还没存的改动没有存，免得把那边的新内容覆盖掉。',
  takingOver: '正在接管：等另一个窗口把没存的改动存好，再按最新内容打开…',
  recovered: '另一个窗口已经关了，这张画布在这里恢复可编辑',
  blocked: '这个窗口现在是只读的（这张画布正在另一个窗口编辑），编辑、保存和生成都停用了。要在这里改，请先点顶部的「在这里接管」',
}

export function parsePresenceLock(raw: string | null | undefined): PresenceLock | null {
  if (!raw) return null
  try {
    const value = JSON.parse(raw) as Partial<PresenceLock> | null
    if (!value || typeof value.owner !== 'string' || !value.owner) return null
    if (typeof value.ts !== 'number' || !Number.isFinite(value.ts)) return null
    return { owner: value.owner, ts: value.ts }
  } catch {
    return null
  }
}

/** 心跳还新鲜吗（时钟被往回调了很多也当不新鲜，免得永远卡在只读） */
export function presenceLockFresh(lock: PresenceLock | null, now: number, staleMs = PRESENCE_STALE_MS): boolean {
  if (!lock) return false
  const age = now - lock.ts
  return age < staleMs && age > -staleMs
}

type PresenceMessage = {
  canvasId: string
  from: string
  type: 'ping' | 'pong' | 'takeover' | 'released' | 'saved' | 'bye'
  to?: string
  revision?: number
}

export type CanvasPresenceHandlers = {
  /** 接管或自动恢复编辑前：按服务器最新内容重新读一遍画布 */
  beforeOwn?: (how: 'takeover' | 'auto') => Promise<void> | void
  /** 意外丢锁时只能保留本页草稿，正常交接时再尝试提交。 */
  beforeRelease?: (flush: boolean) => Promise<void> | void
  /** 另一个窗口关了，这里自动恢复可编辑 */
  onRecovered?: () => void
  /** 另一个窗口存了一版新画布 */
  onPeerSaved?: (revision: number) => void
}

export type CanvasPresence = {
  mode: CanvasPresenceMode
  reason: string
  /** 编辑、保存、生成要不要停用（只读 / 冲突待选）；检查中不算，不打扰用户 */
  readOnly: boolean
  takeOver: () => void
  viewOnly: () => void
  announceSaved: (revision: number) => void
  /** 现在能不能往服务器存：拿着编辑权，并且锁还在自己手里（防止被冻结的旧窗口醒来后覆盖） */
  canSave: () => boolean
}

function newInstanceId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

function settleWithin(work: Promise<void> | void, ms: number): Promise<void> {
  return Promise.race([
    Promise.resolve(work).catch(() => undefined),
    new Promise<void>((resolve) => window.setTimeout(resolve, ms)),
  ])
}

export function useCanvasPresence(canvasId: string, handlersRef: { current: CanvasPresenceHandlers }): CanvasPresence {
  const instanceRef = useRef('')
  if (!instanceRef.current) instanceRef.current = newInstanceId()
  const [state, setState] = useState<{ mode: CanvasPresenceMode; reason: string }>({ mode: 'checking', reason: '' })
  const apiRef = useRef<{
    takeOver: () => void
    viewOnly: () => void
    announceSaved: (revision: number) => void
    canSave: () => boolean
  }>({
    takeOver: () => undefined,
    viewOnly: () => undefined,
    announceSaved: () => undefined,
    canSave: () => false,
  })

  useEffect(() => {
    if (!canvasId) return
    const me = instanceRef.current
    const key = PRESENCE_LOCK_PREFIX + canvasId
    let disposed = false
    let mode: CanvasPresenceMode = 'checking'
    let losing = false
    let takingOver = false
    let ticking = false
    let misses = 0
    let heartbeat: number | null = null
    let recoverTimer: number | null = null
    let releaseWaiter: (() => void) | null = null
    const timers = new Set<number>()
    const pongWaiters = new Set<(owner: string) => void>()
    let channel: BroadcastChannel | null = null
    try {
      channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(PRESENCE_CHANNEL)
    } catch {
      channel = null
    }

    const later = (fn: () => void, ms: number) => {
      const timer = window.setTimeout(() => {
        timers.delete(timer)
        if (!disposed) fn()
      }, ms)
      timers.add(timer)
    }
    const sleep = (ms: number) => new Promise<void>((resolve) => later(resolve, ms))
    const set = (next: CanvasPresenceMode, reason = '') => {
      mode = next
      if (!disposed) setState({ mode: next, reason })
    }
    const readLock = () => {
      try {
        return parsePresenceLock(window.localStorage.getItem(key))
      } catch {
        return null
      }
    }
    const writeLock = () => {
      try {
        window.localStorage.setItem(key, JSON.stringify({ owner: me, ts: Date.now() }))
      } catch {
        /* 存不了 localStorage（隐私模式等）：检测失效，照常可编辑 */
      }
    }
    const releaseLock = () => {
      try {
        if (readLock()?.owner === me) window.localStorage.removeItem(key)
      } catch {
        /* ignore */
      }
    }
    const post = (message: Omit<PresenceMessage, 'canvasId' | 'from'>) => {
      try {
        channel?.postMessage({ ...message, canvasId, from: me })
      } catch {
        /* ignore */
      }
    }
    const stopHeartbeat = () => {
      if (heartbeat !== null) window.clearInterval(heartbeat)
      heartbeat = null
    }
    const stopRecover = () => {
      if (recoverTimer !== null) window.clearInterval(recoverTimer)
      recoverTimer = null
      misses = 0
    }

    /** 锁的主人还在吗：有 BroadcastChannel 就问一声等回话；没有就看心跳有没有往前走 */
    const ownerAlive = (lock: PresenceLock): Promise<boolean> =>
      new Promise((resolve) => {
        if (!channel) {
          if (!presenceLockFresh(lock, Date.now())) {
            resolve(false)
            return
          }
          later(() => {
            const now = readLock()
            resolve(Boolean(now && now.owner === lock.owner && now.ts > lock.ts && presenceLockFresh(now, Date.now())))
          }, PRESENCE_HEARTBEAT_MS + 800)
          return
        }
        let done = false
        const waiter = (owner: string) => {
          if (done || owner !== lock.owner) return
          done = true
          pongWaiters.delete(waiter)
          resolve(true)
        }
        pongWaiters.add(waiter)
        post({ type: 'ping', to: lock.owner })
        later(() => {
          if (done) return
          done = true
          pongWaiters.delete(waiter)
          resolve(false)
        }, PING_WAIT_MS)
      })

    const startHeartbeat = () => {
      stopHeartbeat()
      heartbeat = window.setInterval(() => {
        if (mode !== 'owner' || losing) return
        const lock = readLock()
        if (lock && lock.owner !== me && presenceLockFresh(lock, Date.now())) {
          /* 不是对方正常接管（没收到 takeover），多半是这边卡住被当成已关闭：不再补存，免得盖掉那边的新内容 */
          void lose(PRESENCE_TEXT.lostSilently, false)
          return
        }
        writeLock()
      }, PRESENCE_HEARTBEAT_MS)
    }

    const enterReadonly = (reason: string) => {
      stopHeartbeat()
      set('readonly', reason)
      startRecover()
    }

    const becomeOwner = async (how: 'initial' | 'takeover' | 'auto') => {
      stopRecover()
      writeLock()
      if (how !== 'initial') {
        await settleWithin(handlersRef.current.beforeOwn?.(how), 10000)
        if (disposed) return
        const lock = readLock()
        if (lock && lock.owner !== me && presenceLockFresh(lock, Date.now())) {
          /* 重新读画布的这几秒里又被别的窗口拿走了 */
          enterReadonly(PRESENCE_TEXT.readonly)
          return
        }
        writeLock()
      }
      set('owner')
      startHeartbeat()
      if (how === 'auto') handlersRef.current.onRecovered?.()
    }

    const lose = async (reason: string, flush = true) => {
      if (mode !== 'owner' || losing) return
      losing = true
      stopHeartbeat()
      await settleWithin(handlersRef.current.beforeRelease?.(flush), 2500)
      losing = false
      if (disposed) return
      enterReadonly(reason)
      post({ type: 'released' })
    }

    const recoverTick = async () => {
      if (ticking || takingOver || (mode !== 'readonly' && mode !== 'conflict')) return
      ticking = true
      try {
        const lock = readLock()
        let alive = false
        if (lock && lock.owner !== me) alive = await ownerAlive(lock)
        if (disposed || takingOver || (mode !== 'readonly' && mode !== 'conflict')) return
        misses = alive ? 0 : misses + 1
        if (misses < RECOVER_MISSES) return
        /* 先写锁再确认：几个只读窗口同时抢，只有最后写进去的那个算 */
        writeLock()
        await sleep(300)
        if (disposed || readLock()?.owner !== me) {
          misses = 0
          return
        }
        await becomeOwner('auto')
      } finally {
        ticking = false
      }
    }

    function startRecover() {
      stopRecover()
      recoverTimer = window.setInterval(() => {
        void recoverTick()
      }, RECOVER_TICK_MS)
    }

    const start = async () => {
      set('checking')
      const lock = readLock()
      if (!lock || lock.owner === me) {
        void becomeOwner('initial')
        return
      }
      const alive = await ownerAlive(lock)
      if (disposed) return
      if (!alive) {
        void becomeOwner('initial')
        return
      }
      set('conflict', PRESENCE_TEXT.conflict)
      startRecover()
    }

    const onMessage = (event: MessageEvent<PresenceMessage>) => {
      const message = event.data
      if (!message || message.canvasId !== canvasId || message.from === me) return
      if (message.type === 'ping') {
        if (mode === 'owner' && (!message.to || message.to === me)) post({ type: 'pong', to: message.from })
      } else if (message.type === 'pong') {
        if (message.to === me) pongWaiters.forEach((waiter) => waiter(message.from))
      } else if (message.type === 'takeover') {
        if (mode === 'owner') void lose(PRESENCE_TEXT.takenOver)
        else if (mode === 'conflict' || mode === 'checking') enterReadonly(PRESENCE_TEXT.readonly)
        else if (takingOver) {
          /* 两边几乎同时点了接管：后写锁的算数，先点的这边退回只读 */
          takingOver = false
          releaseWaiter = null
          enterReadonly(PRESENCE_TEXT.readonly)
        }
      } else if (message.type === 'released') {
        releaseWaiter?.()
      } else if (message.type === 'bye') {
        /* 打磨 12：编辑中的窗口关了 / 刷新了：马上确认一次，不用再等两轮（约 4–6 秒）才恢复可编辑 */
        const lock = readLock()
        if ((mode === 'readonly' || mode === 'conflict') && !takingOver && (!lock || lock.owner === message.from)) {
          misses = Math.max(misses, RECOVER_MISSES - 1)
          void recoverTick()
        }
      } else if (message.type === 'saved') {
        if (typeof message.revision === 'number') handlersRef.current.onPeerSaved?.(message.revision)
      }
    }

    const onPageHide = () => {
      if (mode === 'owner') {
        releaseLock()
        post({ type: 'bye' })
      }
    }
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) void start()
    }

    channel?.addEventListener('message', onMessage as EventListener)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)

    apiRef.current = {
      takeOver: () => {
        if (mode === 'owner' || takingOver) return
        takingOver = true
        stopRecover()
        writeLock()
        post({ type: 'takeover' })
        set('readonly', PRESENCE_TEXT.takingOver)
        void new Promise<void>((resolve) => {
          releaseWaiter = () => {
            releaseWaiter = null
            resolve()
          }
          later(() => {
            releaseWaiter = null
            resolve()
          }, TAKEOVER_WAIT_MS)
        }).then(async () => {
          if (disposed || !takingOver) return
          takingOver = false
          await becomeOwner('takeover')
        })
      },
      viewOnly: () => {
        if (mode === 'conflict') enterReadonly(PRESENCE_TEXT.readonly)
      },
      announceSaved: (revision: number) => {
        if (mode === 'owner') post({ type: 'saved', revision })
      },
      canSave: () => {
        if (mode !== 'owner') return false
        if (losing) return true
        const lock = readLock()
        return !lock || lock.owner === me
      },
    }

    void start()

    return () => {
      disposed = true
      timers.forEach((timer) => window.clearTimeout(timer))
      timers.clear()
      stopHeartbeat()
      stopRecover()
      if (mode === 'owner') {
        releaseLock()
        post({ type: 'bye' })
      }
      channel?.removeEventListener('message', onMessage as EventListener)
      try {
        channel?.close()
      } catch {
        /* ignore */
      }
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      apiRef.current = {
        takeOver: () => undefined,
        viewOnly: () => undefined,
        announceSaved: () => undefined,
        canSave: () => false,
      }
    }
  }, [canvasId, handlersRef])

  const actions = useMemo(
    () => ({
      takeOver: () => apiRef.current.takeOver(),
      viewOnly: () => apiRef.current.viewOnly(),
      announceSaved: (revision: number) => apiRef.current.announceSaved(revision),
      canSave: () => apiRef.current.canSave(),
    }),
    [],
  )

  return {
    mode: state.mode,
    reason: state.reason,
    readOnly: state.mode === 'readonly' || state.mode === 'conflict',
    ...actions,
  }
}

/** 冲突时的选择框（只读查看 / 在这里接管），只读时顶部的说明条 */
export function CanvasPresenceNotice({
  mode,
  reason,
  onTakeOver,
  onViewOnly,
  onReviewDraft,
}: {
  mode: CanvasPresenceMode
  reason: string
  onTakeOver: () => void
  onViewOnly: () => void
  onReviewDraft?: () => void
}) {
  const viewOnlyRef = useRef<HTMLButtonElement | null>(null)
  useEffect(() => {
    if (mode !== 'conflict') return
    viewOnlyRef.current?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      onViewOnly()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [mode, onViewOnly])

  if (mode === 'conflict') {
    return (
      <div className="sf-presence-mask" data-ro-ok>
        <div className="sf-presence-dialog" role="dialog" aria-modal="true" aria-labelledby="sf-presence-title">
          <h3 id="sf-presence-title">这张画布在另一个窗口打开着</h3>
          <p>{reason || PRESENCE_TEXT.conflict}</p>
          <ul>
            <li>
              <b>只读查看</b>：这里只能看，不能编辑、保存或生成；另一个窗口关掉后，这里几秒内自动恢复可编辑。
            </li>
            <li>
              <b>在这里接管</b>：另一个窗口会尝试保存后转为只读。接管后请检查最新内容。
            </li>
          </ul>
          <div className="sf-presence-actions">
            <button ref={viewOnlyRef} type="button" className="sf-btn" onClick={onViewOnly}>
              只读查看
            </button>
            <button type="button" className="sf-btn primary" onClick={onTakeOver}>
              在这里接管
            </button>
          </div>
        </div>
      </div>
    )
  }
  if (mode === 'readonly') {
    const taking = reason === PRESENCE_TEXT.takingOver
    return (
      <div className="sf-presence-banner" role="status" aria-live="polite" data-ro-ok>
        <b>{taking ? '接管中' : '只读'}</b>
        <span>{!taking && onReviewDraft ? '本页有未保存的改动，关闭前请先查看。' : reason || PRESENCE_TEXT.readonly}</span>
        {!taking && onReviewDraft && <button type="button" className="sf-btn sm" onClick={onReviewDraft}>查看本地草稿</button>}
        {taking ? (
          <span className="sf-spin" aria-hidden="true" />
        ) : (
          <button type="button" className="sf-btn sm primary" onClick={onTakeOver}>
            在这里接管
          </button>
        )}
      </div>
    )
  }
  return null
}
