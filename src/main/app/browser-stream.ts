import { createHash } from 'node:crypto'
import type { WebContents } from 'electron'
import { type BrowserFrame, type BrowserKey } from '../../shared/execution/browser-view'
import type { Browsers } from './browser'

/** Most remote viewers per card. */
export const MAX_VIEWERS = 4

/** Milliseconds between frame checks while a remote viewer watches a card (unchanged pages send nothing). */
export const FRAME_INTERVAL_MS = 100
const NUDGE_DELAY_MS = 16
const MAX_DELTA = 10_000

type Host = Pick<Browsers, 'getState' | 'webContents' | 'live'>
type Size = { width: number; height: number }
type Card = {
  listeners: Set<(frame: BrowserFrame) => void>
  timer?: ReturnType<typeof setInterval>
  nudge?: ReturnType<typeof setTimeout>
  busy: boolean
  dirty: boolean
  /** Called when the stream ends because the card's browser closed. */
  ended: Set<() => void>
  /** Tab being streamed and its frame size, so input is accepted only for it. */
  active?: { tabId: number; width: number; height: number }
  /** Last frame sent on the stream. Cleared when a viewer joins, so the newcomer gets a first frame. */
  sent?: { tabId: number; digest: string }
}

const KEYS: Record<BrowserKey, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Delete: { code: 'Delete', keyCode: 46 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 }
}

/**
 * Maps a point in a frame's own pixels to the page's viewport pixels, clamped to the viewport.
 * Frames are captured at the viewport size, so this is the identity today; it stays correct if they differ.
 */
export function toPagePoint(point: { x: number; y: number }, frame: Size, viewport: Size) {
  const clamp = (value: number, limit: number) => Number.isFinite(value) ? Math.min(Math.max(value, 0), limit) : 0
  return {
    x: frame.width > 0 ? clamp((point.x * viewport.width) / frame.width, viewport.width) : 0,
    y: frame.height > 0 ? clamp((point.y * viewport.height) / frame.height, viewport.height) : 0
  }
}

function command(wc: WebContents) {
  return async (method: string, params?: Record<string, unknown>): Promise<any> => {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3')
    return wc.debugger.sendCommand(method, params)
  }
}

/**
 * Remote view of a card's browser. Frames are captured only while at least one viewer watches the card; input
 * goes straight to the page as the same Chrome DevTools Protocol events the agent tools send.
 */
export function createBrowserStream({ browsers, interval = FRAME_INTERVAL_MS }: { browsers: Host; interval?: number }) {
  const cards = new Map<number, Card>()

  function release(taskId: number, card: Card, ended = false) {
    if (card.timer) clearInterval(card.timer)
    if (card.nudge) clearTimeout(card.nudge)
    card.nudge = undefined
    card.dirty = false
    if (cards.get(taskId) === card) cards.delete(taskId)
    card.active = undefined
    card.sent = undefined
    if (ended) for (const end of card.ended) end()
    card.listeners.clear()
    card.ended.clear()
  }

  /** Schedules a prompt capture one vsync after input so scrolls, clicks and typing appear without waiting a full tick. */
  function nudge(taskId: number, card: Card) {
    if (cards.get(taskId) !== card) return
    if (card.busy) {
      card.dirty = true
      return
    }
    if (card.nudge) return
    card.nudge = setTimeout(() => {
      card.nudge = undefined
      void capture(taskId, card)
    }, NUDGE_DELAY_MS)
    card.nudge.unref()
  }

  async function capture(taskId: number, card: Card) {
    if (card.busy || cards.get(taskId) !== card) return
    card.busy = true
    try {
      if (!browsers.live(taskId)) return release(taskId, card, true)
      const tab = browsers.getState(taskId).tabs.find((t) => t.lastActive)
      if (!tab) {
        card.active = undefined
        card.sent = undefined
        return
      }
      const wc = browsers.webContents(tab.id)
      if (wc.isDestroyed()) return
      const cdp = command(wc)
      // The page keeps whatever size the desktop and the agent gave it; the stream never changes it.
      const { cssVisualViewport: view } = await cdp('Page.getLayoutMetrics')
      const width = Math.round(view.clientWidth), height = Math.round(view.clientHeight)
      if (!width || !height) return
      const { data } = await cdp('Page.captureScreenshot', {
        format: 'jpeg', quality: 60, clip: { x: view.pageX, y: view.pageY, width, height, scale: 1 }
      })
      if (cards.get(taskId) !== card) return // every viewer left while the capture was in flight
      card.active = { tabId: tab.id, width, height }
      const digest = createHash('sha256').update(data).digest('base64')
      if (card.sent?.tabId === tab.id && card.sent.digest === digest) return // the page didn't change
      card.sent = { tabId: tab.id, digest }
      const frame: BrowserFrame = { tabId: tab.id, width, height, jpeg: data }
      for (const listener of card.listeners) listener(frame)
    } catch {
      // A page can be mid-navigation or closing. The next tick captures again.
    } finally {
      card.busy = false
      if (card.dirty && cards.get(taskId) === card) {
        card.dirty = false
        nudge(taskId, card)
      }
    }
  }

  /** Starts sending frames of the card's selected tab to `listener`. Returns the function that stops this viewer. */
  function watch(taskId: number, listener: (frame: BrowserFrame) => void, onEnd: () => void = () => {}): () => void {
    if (!browsers.live(taskId)) throw new Error(`No browser for card ${taskId}`)
    let card = cards.get(taskId)
    if (!card) {
      const next: Card = { listeners: new Set(), busy: false, dirty: false, ended: new Set() }
      next.timer = setInterval(() => void capture(taskId, next), interval)
      next.timer.unref()
      cards.set(taskId, next)
      card = next
    }
    if (card.listeners.size >= MAX_VIEWERS) {
      if (card.listeners.size === 0) release(taskId, card)
      throw new Error('Too many viewers')
    }
    const owned = card
    owned.sent = undefined
    owned.listeners.add(listener)
    owned.ended.add(onEnd)
    nudge(taskId, owned)
    return () => {
      owned.ended.delete(onEnd)
      if (!owned.listeners.delete(listener)) return
      if (owned.listeners.size === 0) release(taskId, owned)
    }
  }

  /** The streamed tab a viewer may drive: only the selected tab of a card someone is watching, at its frame size. */
  function target(tabId: number) {
    for (const [taskId, card] of cards) {
      if (card.active?.tabId !== tabId) continue
      if (browsers.getState(taskId).tabs.find((t) => t.lastActive)?.id !== tabId) continue
      return { cdp: command(browsers.webContents(tabId)), frame: card.active, refresh: () => nudge(taskId, card) }
    }
    throw new Error('That tab is not being watched')
  }

  async function click(tabId: number, x: number, y: number) {
    const { cdp, frame, refresh } = target(tabId)
    const point = toPagePoint({ x, y }, frame, frame)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 })
    refresh()
  }

  async function type(tabId: number, text: string) {
    if (!text) return
    const { cdp, refresh } = target(tabId)
    await cdp('Input.insertText', { text })
    refresh()
  }

  async function key(tabId: number, name: string) {
    if (!Object.hasOwn(KEYS, name)) throw new Error('Unsupported key')
    const { code, keyCode, text } = KEYS[name as BrowserKey]
    const { cdp, refresh } = target(tabId)
    await cdp('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, text
    })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode })
    refresh()
  }

  async function scroll(tabId: number, x: number, y: number, deltaX: number, deltaY: number) {
    const { cdp, frame, refresh } = target(tabId)
    const point = toPagePoint({ x, y }, frame, frame)
    const clamp = (value: number) => Math.min(Math.max(value, -MAX_DELTA), MAX_DELTA)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: clamp(deltaX), deltaY: clamp(deltaY) })
    refresh()
  }

  return { watch, click, type, key, scroll }
}

export type BrowserStream = ReturnType<typeof createBrowserStream>
