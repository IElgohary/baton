import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type WheelEvent } from 'react'
import { BROWSER_KEYS, type BrowserFrame, type BrowserViewBridge, type BrowserViewRect } from '../../../shared/execution/browser-view'
import type { BrowserState, BrowserTabState } from '../../../shared/execution/types'
import { call, onPush, type Act } from '../app/api'

export function normalizeBrowserUrl(input: string): string {
  const address = input.trim()
  // A hostname with a numeric port can look like a scheme to the URL parser.
  const hostWithPort = /^(?:localhost|[\w-]+(?:\.[\w-]+)+):\d+(?:[/?#]|$)/i.test(address)
  if (!hostWithPort && /^[a-z][a-z\d+.-]*:/i.test(address)) return address
  const host = /^(\[[^\]]+\]|[^:/?#]+)/.exec(address)?.[1] ?? ''
  const local = /^(?:localhost|.+\.localhost|(?:\d+\.){3}\d+|\[[\da-f:.]+\])$/i.test(host)
  return `${local ? 'http' : 'https'}://${address}`
}

const overlaySelector = '[aria-modal="true"], [role="menu"], [role="listbox"], [data-overlay], .fixed.inset-0, [popover]:popover-open'

function LivePage({ tabId, bridge, act }: { tabId: number; bridge: BrowserViewBridge; act: Act }) {
  const placeholder = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    const element = placeholder.current!
    let attached = false
    let frame = 0
    let lastRect: BrowserViewRect | undefined

    function detach() {
      if (!attached) return
      attached = false
      lastRect = undefined
      void act(bridge.detach(tabId))
    }

    function sync(forceAttach = false) {
      const obscured = Array.from(document.querySelectorAll(overlaySelector)).some((overlay) =>
        overlay.getClientRects().length > 0 && !overlay.closest('[hidden], [aria-hidden="true"]'))
      const { x, y, width, height } = element.getBoundingClientRect()
      if (document.visibilityState === 'hidden' || obscured || !width || !height) {
        detach()
        return
      }
      const rect = { x, y, width, height }
      if (!attached || forceAttach) {
        attached = true
        void act(bridge.attach(tabId, rect))
      } else if (x !== lastRect?.x || y !== lastRect?.y || width !== lastRect?.width || height !== lastRect?.height) {
        void act(bridge.setBounds(tabId, rect))
      }
      lastRect = rect
    }

    const scheduleBounds = () => {
      if (frame) return
      frame = requestAnimationFrame(() => { frame = 0; sync() })
    }
    const observer = new ResizeObserver(scheduleBounds)
    observer.observe(element)
    const syncVisibility = () => sync(document.visibilityState !== 'hidden')
    const syncOverlay = () => sync()
    const overlays = new MutationObserver(syncOverlay)
    overlays.observe(document.body, {
      subtree: true, childList: true, attributes: true,
      attributeFilter: ['class', 'style', 'aria-modal', 'aria-hidden', 'role', 'hidden', 'open', 'data-overlay']
    })
    window.addEventListener('resize', scheduleBounds)
    window.addEventListener('scroll', scheduleBounds, true)
    window.addEventListener('focus', syncVisibility)
    document.addEventListener('visibilitychange', syncVisibility)
    document.addEventListener('toggle', syncOverlay, true)
    sync()

    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
      overlays.disconnect()
      window.removeEventListener('resize', scheduleBounds)
      window.removeEventListener('scroll', scheduleBounds, true)
      window.removeEventListener('focus', syncVisibility)
      document.removeEventListener('visibilitychange', syncVisibility)
      document.removeEventListener('toggle', syncOverlay, true)
      detach()
    }
  }, [act, bridge, tabId])

  return <div ref={placeholder} aria-label="Live page" className="min-h-0 flex-1 bg-neutral-50 dark:bg-neutral-950" />
}

function AddressBar({ tab, act }: { tab: BrowserTabState; act: Act }) {
  const [draft, setDraft] = useState<string | null>(null)
  const address = draft ?? tab.url
  return (
    <form className="min-w-0 flex-1" onSubmit={(event) => {
      event.preventDefault()
      if (!address.trim()) return
      void act(call('browserNavigate', tab.id, normalizeBrowserUrl(address)).then(() => true)).then((ok) => {
        if (ok) setDraft((current) => current === draft ? null : current)
      })
    }}>
      <input aria-label="Address" value={address} onChange={(event) => setDraft(event.target.value)}
        onBlur={() => setDraft(null)} autoComplete="off" spellCheck={false}
        className="w-full rounded border border-neutral-200 bg-transparent px-2 py-1 text-sm dark:border-neutral-700" />
    </form>
  )
}

const MAX_SCROLL_DELTA = 10_000
const TOUCH_DEADZONE_PX = 6
const FLICK_MIN_SPEED = 0.2
const FLICK_MAX_SPEED = 8
const FLICK_MAX_IDLE_MS = 80
const MOMENTUM_STOP_SPEED = 0.05
const SENTINEL = '\u200B'
const clampDelta = (value: number) =>
  Number.isFinite(value) ? Math.min(Math.max(value, -MAX_SCROLL_DELTA), MAX_SCROLL_DELTA) : 0

function insideRect(rect: { left: number; top: number; width: number; height: number }, clientX: number, clientY: number) {
  return rect.width > 0 && rect.height > 0 &&
    Number.isFinite(clientX) && Number.isFinite(clientY) &&
    clientX >= rect.left && clientX <= rect.left + rect.width &&
    clientY >= rect.top && clientY <= rect.top + rect.height
}

/**
 * Where a pointer landed in the frame's own pixels. The frame is drawn at full width, so the image's rectangle
 * maps straight onto the frame size. Points outside the image are clamped to its edge.
 */
export function framePoint(
  rect: { left: number; top: number; width: number; height: number },
  frame: { width: number; height: number },
  clientX: number,
  clientY: number
) {
  if (rect.width <= 0 || rect.height <= 0 || frame.width <= 0 || frame.height <= 0 ||
    !Number.isFinite(clientX) || !Number.isFinite(clientY)) return null
  const clamp = (value: number, limit: number) => Math.min(Math.max(value, 0), limit)
  return {
    x: clamp(((clientX - rect.left) * frame.width) / rect.width, frame.width),
    y: clamp(((clientY - rect.top) * frame.height) / rect.height, frame.height)
  }
}

type PendingScroll = { tabId: number; x: number; y: number; dx: number; dy: number }
type GestureState = {
  x: number; y: number; moved: boolean
  anchor: { x: number; y: number }
  vx: number; vy: number; lastTime: number
}

/** The page as JPEG frames from the server, with taps, typing and scrolling sent back. Used when there's no desktop window. */
function RemotePage({ taskId, tabId, act }: { taskId: number; tabId: number; act: Act }) {
  const [frame, setFrame] = useState<BrowserFrame>()
  const [offline, setOffline] = useState(false)
  const image = useRef<HTMLImageElement>(null)
  const typing = useRef<HTMLInputElement>(null)
  const queue = useRef<Promise<unknown>>(Promise.resolve())
  const scrollPending = useRef<PendingScroll | null>(null)
  const scrollTask = useRef<Promise<unknown> | null>(null)
  const momentumFrame = useRef(0)
  // Taps and scrolls share one gesture record: a finger that moved (or stopped a momentum glide) is not a click.
  const gesture = useRef<GestureState | null>(null)
  const current = frame?.tabId === tabId ? frame : undefined

  const stopMomentum = () => {
    if (!momentumFrame.current) return false
    cancelAnimationFrame(momentumFrame.current)
    momentumFrame.current = 0
    return true
  }

  useEffect(() => {
    if (typeof EventSource === 'undefined') { setOffline(true); return }
    const source = new EventSource(`/browser/${taskId}/stream`)
    source.onopen = () => setOffline(false)
    source.onmessage = (event) => { setFrame(JSON.parse(event.data) as BrowserFrame); setOffline(false) }
    source.onerror = () => setOffline(true)
    return () => source.close()
  }, [taskId])

  useEffect(() => () => {
    stopMomentum()
    scrollPending.current = null
    gesture.current = null
  }, [taskId, tabId])

  // Coalesce high-rate touch/wheel deltas so at most one browserScroll RPC is in flight over the network at a time.
  function flushScroll(): Promise<unknown> {
    if (scrollTask.current) return scrollTask.current
    const pending = scrollPending.current
    if (!pending) return Promise.resolve()
    const dx = clampDelta(pending.dx)
    const dy = clampDelta(pending.dy)
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
      scrollPending.current = null
      return Promise.resolve()
    }
    pending.dx -= dx
    pending.dy -= dy
    if (Math.abs(pending.dx) < 0.5 && Math.abs(pending.dy) < 0.5) scrollPending.current = null
    const { tabId: targetTab, x, y } = pending
    const task = act(call('browserScroll', targetTab, x, y, dx, dy)).finally(() => {
      scrollTask.current = null
      if (scrollPending.current) void flushScroll()
    })
    scrollTask.current = task
    return task
  }

  function queueScroll(targetTab: number, x: number, y: number, dx: number, dy: number) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || (dx === 0 && dy === 0)) return
    const existing = scrollPending.current
    if (existing && existing.tabId === targetTab) {
      existing.x = x
      existing.y = y
      existing.dx += dx
      existing.dy += dy
    } else {
      scrollPending.current = { tabId: targetTab, x, y, dx, dy }
    }
    void flushScroll()
  }

  // Clicks, typing and keys run in order after any in-flight scroll settles.
  const send = (request: () => Promise<unknown>) => {
    const run = async () => {
      while (scrollTask.current || scrollPending.current) await flushScroll()
      return act(request())
    }
    queue.current = queue.current.then(run, run)
  }

  const centerPoint = (target: BrowserFrame) => ({ x: Math.round(target.width / 2), y: Math.round(target.height / 2) })

  function onPointerDown(event: PointerEvent<HTMLDivElement>) {
    const wasGliding = stopMomentum()
    if (!current || !image.current) return
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* synthetic event */ }
    const rect = image.current.getBoundingClientRect()
    const anchor = (insideRect(rect, event.clientX, event.clientY) && framePoint(rect, current, event.clientX, event.clientY))
      || centerPoint(current)
    gesture.current = {
      x: event.clientX, y: event.clientY, moved: wasGliding, anchor,
      vx: 0, vy: 0, lastTime: performance.now()
    }
  }
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const start = gesture.current
    if (!start || !current || !image.current || event.pointerType === 'mouse') return
    const rect = image.current.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return
    if (!start.moved && Math.hypot(event.clientX - start.x, event.clientY - start.y) < TOUCH_DEADZONE_PX) return
    const now = performance.now()
    const dt = Math.min(Math.max(now - start.lastTime, 4), 100)
    // Dragging a finger up/left scrolls the page down/right, anchored to the element touched on pointerdown.
    const rawDx = ((start.x - event.clientX) * current.width) / rect.width
    const rawDy = ((start.y - event.clientY) * current.height) / rect.height
    const instantVx = rawDx / dt
    const instantVy = rawDy / dt
    start.vx = start.moved ? start.vx * 0.4 + instantVx * 0.6 : instantVx
    start.vy = start.moved ? start.vy * 0.4 + instantVy * 0.6 : instantVy
    start.moved = true
    start.x = event.clientX
    start.y = event.clientY
    start.lastTime = now
    queueScroll(current.tabId, start.anchor.x, start.anchor.y, clampDelta(rawDx), clampDelta(rawDy))
  }
  function onPointerUp(event: PointerEvent<HTMLDivElement>) {
    try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* synthetic event */ }
    const end = gesture.current
    if (!end || !current || event.pointerType === 'mouse' || !end.moved) return
    const speed = Math.hypot(end.vx, end.vy)
    if (performance.now() - end.lastTime > FLICK_MAX_IDLE_MS || speed < FLICK_MIN_SPEED) return
    const scale = speed > FLICK_MAX_SPEED ? FLICK_MAX_SPEED / speed : 1
    let vx = end.vx * scale
    let vy = end.vy * scale
    let prev = performance.now()
    const targetTab = current.tabId
    const { x, y } = end.anchor
    const step = () => {
      const now = performance.now()
      const dt = Math.min(Math.max(now - prev, 1), 64)
      prev = now
      const decay = Math.pow(0.952, dt / 16)
      vx *= decay
      vy *= decay
      if (Math.hypot(vx, vy) < MOMENTUM_STOP_SPEED) {
        momentumFrame.current = 0
        return
      }
      queueScroll(targetTab, x, y, vx * dt, vy * dt)
      momentumFrame.current = requestAnimationFrame(step)
    }
    momentumFrame.current = requestAnimationFrame(step)
  }
  function onPointerCancel(event: PointerEvent<HTMLDivElement>) {
    try { event.currentTarget.releasePointerCapture?.(event.pointerId) } catch { /* synthetic event */ }
    stopMomentum()
    gesture.current = null
  }
  function onClick(event: MouseEvent<HTMLDivElement>) {
    const moved = event.detail !== 0 && gesture.current?.moved
    gesture.current = null
    if (!current || !image.current || moved) return
    const rect = image.current.getBoundingClientRect()
    if (!insideRect(rect, event.clientX, event.clientY)) return
    const point = framePoint(rect, current, event.clientX, event.clientY)
    if (!point) return
    // Focus while the tap is still a user gesture, so the phone opens its keyboard without scrolling the container.
    typing.current?.focus({ preventScroll: true })
    send(() => call('browserClick', current.tabId, point.x, point.y))
  }
  function onWheel(event: WheelEvent<HTMLDivElement>) {
    if (!current || !image.current) return
    stopMomentum()
    const rect = image.current.getBoundingClientRect()
    const point = (insideRect(rect, event.clientX, event.clientY) && framePoint(rect, current, event.clientX, event.clientY))
      || centerPoint(current)
    queueScroll(current.tabId, point.x, point.y, clampDelta(event.deltaX), clampDelta(event.deltaY))
  }

  return (
    <div data-testid="remote-stage"
      className="relative flex min-h-0 flex-1 flex-col items-center justify-start overflow-hidden bg-neutral-50 touch-none overscroll-none select-none dark:bg-neutral-950"
      style={{ WebkitTouchCallout: 'none' }}
      onContextMenu={(event) => event.preventDefault()}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel} onClick={onClick} onWheel={onWheel}>
      {offline && (
        <p role="status" className="w-full bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          The live page is unavailable. Reload Baton to reconnect.
        </p>
      )}
      {current ? (
        <img ref={image} alt="Live page" src={`data:image/jpeg;base64,${current.jpeg}`} draggable={false}
          className="pointer-events-none block h-auto max-h-full w-auto max-w-full select-none" />
      ) : (
        !offline && <p className="w-full p-4 text-sm text-neutral-500">Connecting to the live page…</p>
      )}
      <input ref={typing} aria-label="Type into the page" className="sr-only" defaultValue={SENTINEL}
        autoCapitalize="off" autoComplete="off" autoCorrect="off" spellCheck={false}
        onFocus={(event) => {
          const input = event.currentTarget
          if (!input.value) input.value = SENTINEL
          input.setSelectionRange(input.value.length, input.value.length)
        }}
        onInput={(event) => {
          // Keep one sentinel character so Android IME Backspace fires onInput when it deletes the sentinel.
          const raw = event.currentTarget.value
          event.currentTarget.value = SENTINEL
          if (!current) return
          if (raw === '') {
            send(() => call('browserKey', current.tabId, 'Backspace'))
            return
          }
          const text = raw.replaceAll(SENTINEL, '')
          if (text) send(() => call('browserType', current.tabId, text))
        }}
        onKeyDown={(event) => {
          if (!current || !(BROWSER_KEYS as readonly string[]).includes(event.key)) return
          event.preventDefault()
          send(() => call('browserKey', current.tabId, event.key as (typeof BROWSER_KEYS)[number]))
        }} />
    </div>
  )
}

function CardBrowser({ taskId, archived, act, renderPage }: {
  taskId: number; archived: boolean; act: Act; renderPage: (tabId: number) => ReactNode
}) {
  const [state, setState] = useState<BrowserState>()
  const selected = state?.tabs.find((tab) => tab.lastActive) ?? state?.tabs[0]
  useEffect(() => {
    let request = 0
    function refresh() {
      const current = ++request
      void act(call('getBrowserState', taskId)).then((value) => {
        if (value && request === current) setState(value)
      })
    }
    const stop = onPush((event) => {
      if (event.type === 'browser' && event.taskId === taskId) refresh()
    })
    refresh()
    return () => { ++request; stop() }
  }, [taskId, act])

  const newTab = () => act(call('browserNewTab', taskId))
  if (!state) return null
  if (!selected) return (
    <div className="flex flex-1 items-center justify-center">
      {archived ? <p className="text-sm text-neutral-500">Restore this card to open browser tabs.</p>
        : <button className="btn" onClick={newTab}>New tab</button>}
    </div>
  )

  return (
    <>
      <div className="flex gap-1 border-b border-neutral-200 p-2 dark:border-neutral-800">
        <div role="tablist" aria-label="Browser tabs" className="flex min-w-0 gap-1 overflow-x-auto">
          {state.tabs.map((tab) => {
            const label = tab.title || tab.url
            return (
              <div key={tab.id} className={`flex max-w-48 shrink-0 rounded ${tab.id === selected.id ? 'bg-neutral-100 dark:bg-neutral-800' : ''}`}>
                <button type="button" role="tab" aria-selected={tab.id === selected.id} title={label}
                  className="flex min-w-0 items-center gap-1 px-2 py-1 text-xs"
                  onClick={() => act(call('browserSelectTab', tab.id))}>
                  {tab.agentActive && <span role="img" aria-label="Agent active" className="size-2 shrink-0 rounded-full bg-indigo-500" />}
                  <span className="truncate">{label}</span>
                </button>
                <button type="button" className="btn-ghost px-1.5" aria-label={`Close tab ${label}`}
                  onClick={() => act(call('browserCloseTab', tab.id))}>×</button>
              </div>
            )
          })}
        </div>
        <button type="button" className="btn-ghost px-2" aria-label="New tab" onClick={newTab}>+</button>
      </div>
      <div className="flex items-center gap-1 border-b border-neutral-200 p-2 dark:border-neutral-800">
        <button className="btn-ghost px-2" aria-label="Back" disabled={!selected.canGoBack}
          onClick={() => act(call('browserBack', selected.id))}>←</button>
        <button className="btn-ghost px-2" aria-label="Forward" disabled={!selected.canGoForward}
          onClick={() => act(call('browserForward', selected.id))}>→</button>
        <button className="btn-ghost px-2" aria-label="Reload" onClick={() => act(call('browserReload', selected.id))}>↻</button>
        <AddressBar key={selected.id} tab={selected} act={act} />
      </div>
      {state.tabs.some((tab) => tab.agentActive) && (
        <p role="status" className="bg-indigo-50 px-3 py-1.5 text-xs text-indigo-800 dark:bg-indigo-950 dark:text-indigo-200">
          Agent is using the browser
        </p>
      )}
      {renderPage(selected.id)}
    </>
  )
}

export function BrowserTab({ taskId, archived, act }: { taskId: number; archived: boolean; act: Act }) {
  // The desktop window shows the native page; a browser client gets the same page as frames it can tap.
  const bridge = window.api?.browserView
  return (
    <CardBrowser key={taskId} taskId={taskId} archived={archived} act={act} renderPage={(tabId) =>
      bridge ? <LivePage tabId={tabId} bridge={bridge} act={act} /> : <RemotePage taskId={taskId} tabId={tabId} act={act} />} />
  )
}
