import { createHash } from 'node:crypto'
import type { WebContents } from 'electron'
import { PHONE_VIEWPORT, type BrowserFrame, type BrowserKey } from '../shared/browser-view'
import type { Browsers } from './browser'

/** Frames per second while a remote viewer watches a card. */
export const FRAME_INTERVAL_MS = 200
const MAX_DELTA = 10_000

type Host = Pick<Browsers, 'getState' | 'webContents' | 'live'>
type Size = { width: number; height: number }
type Card = {
  listeners: Set<(frame: BrowserFrame) => void>
  timer?: ReturnType<typeof setInterval>
  busy: boolean
  /** Tabs this stream has put into the phone viewport, so release can restore them. */
  emulated: Set<number>
  /** Last frame digest per tab. Cleared when a viewer joins, so the newcomer gets a first frame. */
  sent: Map<number, string>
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
export function toPagePoint(point: { x: number; y: number }, frame: Size, viewport: Size = PHONE_VIEWPORT) {
  const clamp = (value: number, limit: number) => Math.min(Math.max(value, 0), limit)
  return {
    x: clamp((point.x * viewport.width) / frame.width, viewport.width),
    y: clamp((point.y * viewport.height) / frame.height, viewport.height)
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

  function release(taskId: number, card: Card) {
    if (card.timer) clearInterval(card.timer)
    if (cards.get(taskId) === card) cards.delete(taskId)
    for (const tabId of card.emulated) {
      try {
        const wc = browsers.webContents(tabId)
        if (!wc.isDestroyed()) void command(wc)('Emulation.clearDeviceMetricsOverride').catch(() => {})
      } catch { /* the tab closed */ }
    }
  }

  async function capture(taskId: number, card: Card) {
    if (card.busy || cards.get(taskId) !== card) return
    card.busy = true
    try {
      if (!browsers.live(taskId)) return release(taskId, card)
      const tab = browsers.getState(taskId).tabs.find((t) => t.lastActive)
      if (!tab) return
      const wc = browsers.webContents(tab.id)
      if (wc.isDestroyed()) return
      const cdp = command(wc)
      if (!card.emulated.has(tab.id)) {
        // The page lays out as a phone would, so the remote view shows the mobile version of the site.
        await cdp('Emulation.setDeviceMetricsOverride', { ...PHONE_VIEWPORT, deviceScaleFactor: 1, mobile: true })
        card.emulated.add(tab.id)
      }
      const { data } = await cdp('Page.captureScreenshot', { format: 'jpeg', quality: 60 })
      if (cards.get(taskId) !== card) return // every viewer left while the capture was in flight
      const digest = createHash('sha256').update(data).digest('base64')
      if (card.sent.get(tab.id) === digest) return // the page didn't change
      card.sent.set(tab.id, digest)
      const frame: BrowserFrame = { tabId: tab.id, width: PHONE_VIEWPORT.width, height: PHONE_VIEWPORT.height, jpeg: data }
      for (const listener of card.listeners) listener(frame)
    } catch {
      // A page can be mid-navigation or closing. The next tick captures again.
    } finally {
      card.busy = false
    }
  }

  /** Starts sending frames of the card's selected tab to `listener`. Returns the function that stops this viewer. */
  function watch(taskId: number, listener: (frame: BrowserFrame) => void): () => void {
    if (!browsers.live(taskId)) throw new Error(`No browser for card ${taskId}`)
    let card = cards.get(taskId)
    if (!card) {
      const next: Card = { listeners: new Set(), busy: false, emulated: new Set(), sent: new Map() }
      next.timer = setInterval(() => void capture(taskId, next), interval)
      next.timer.unref()
      cards.set(taskId, next)
      card = next
    }
    const owned = card
    owned.sent.clear()
    owned.listeners.add(listener)
    return () => {
      if (!owned.listeners.delete(listener)) return
      if (owned.listeners.size === 0) release(taskId, owned)
    }
  }

  /** Runs `command` on the tab a click, key or scroll targets. Unknown tabs throw. */
  const input = (tabId: number) => command(browsers.webContents(tabId))

  async function click(tabId: number, x: number, y: number) {
    const point = toPagePoint({ x, y }, PHONE_VIEWPORT)
    const cdp = input(tabId)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1 })
  }

  async function type(tabId: number, text: string) {
    if (text) await input(tabId)('Input.insertText', { text })
  }

  async function key(tabId: number, name: string) {
    if (!Object.hasOwn(KEYS, name)) throw new Error('Unsupported key')
    const { code, keyCode, text } = KEYS[name as BrowserKey]
    const cdp = input(tabId)
    await cdp('Input.dispatchKeyEvent', {
      type: text ? 'keyDown' : 'rawKeyDown', key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, text
    })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: name, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode })
  }

  async function scroll(tabId: number, x: number, y: number, deltaX: number, deltaY: number) {
    const point = toPagePoint({ x, y }, PHONE_VIEWPORT)
    const clamp = (value: number) => Math.min(Math.max(value, -MAX_DELTA), MAX_DELTA)
    await input(tabId)('Input.dispatchMouseEvent', { type: 'mouseWheel', x: point.x, y: point.y, deltaX: clamp(deltaX), deltaY: clamp(deltaY) })
  }

  return { watch, click, type, key, scroll }
}

export type BrowserStream = ReturnType<typeof createBrowserStream>
