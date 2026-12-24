import type { BrowserWindow, WebContentsView } from 'electron'
import { BROWSER_VIEW_CHANNELS, type BrowserViewRect } from '../../shared/execution/browser-view'
import { isAppUrl } from '../platform/security'

/** Larger than any window, so a huge rectangle is a bug rather than a layout. */
const MAX_SIZE = 16_384

function checkRect(value: unknown): BrowserViewRect {
  if (!value || typeof value !== 'object') throw new Error('Invalid browser view bounds')
  const { x, y, width, height } = value as BrowserViewRect
  if (![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0 || width > MAX_SIZE || height > MAX_SIZE) {
    throw new Error('Invalid browser view bounds')
  }
  return { x, y, width, height }
}

export function createBrowserViewHost(
  win: BrowserWindow,
  getView: (tabId: number) => WebContentsView,
  { enabled = true }: { enabled?: boolean } = {}
) {
  let attached: { tabId: number; view: WebContentsView; contents: WebContentsView['webContents'] } | undefined
  let suspended = false

  function detach(tabId?: number) {
    if (!attached || (tabId !== undefined && attached.tabId !== tabId)) return
    const { view, contents } = attached
    attached = undefined
    contents.removeListener('destroyed', onViewDestroyed)
    if (!win.isDestroyed()) win.contentView.removeChildView(view)
  }

  const onViewDestroyed = () => detach()
  const suspend = () => { suspended = true; detach() }
  const resume = () => { suspended = false }
  win.on('hide', suspend)
  win.on('minimize', suspend)
  win.on('show', resume)
  win.on('restore', resume)
  win.on('close', () => detach())
  win.on('closed', () => detach())
  win.webContents.on('did-start-navigation', (event) => {
    if (event.isMainFrame && !event.isSameDocument) detach()
  })
  win.webContents.on('render-process-gone', () => detach())

  function bounds(rect: BrowserViewRect) {
    const [width, height] = win.getContentSize()
    const zoom = win.webContents.getZoomFactor()
    const clamp = (value: number, limit: number) => Math.round(Math.max(0, Math.min(value * zoom, limit)))
    const x = clamp(rect.x, width)
    const y = clamp(rect.y, height)
    return { x, y, width: clamp(rect.x + rect.width, width) - x, height: clamp(rect.y + rect.height, height) - y }
  }

  return {
    attach(tabId: number, rect: BrowserViewRect) {
      // Headless runs have no visible window, and a native view would cover the page the QA runs drive.
      if (!enabled || suspended || win.isDestroyed()) return
      const view = getView(tabId)
      const contents = view.webContents
      if (contents.isDestroyed()) return
      if (attached?.tabId !== tabId) {
        detach()
        win.contentView.addChildView(view)
        attached = { tabId, view, contents }
        contents.once('destroyed', onViewDestroyed)
      }
      view.setBounds(bounds(rect))
    },
    setBounds(tabId: number, rect: BrowserViewRect) {
      if (attached?.tabId === tabId) attached.view.setBounds(bounds(rect))
    },
    detach
  }
}

export function browserViewHandlers(win: BrowserWindow, appUrl: string, host: ReturnType<typeof createBrowserViewHost>) {
  const guarded = (run: (tabId: number, rect: unknown) => void) =>
    (event: Electron.IpcMainInvokeEvent, tabId: unknown, rect?: unknown) => {
      // Only the app's top-level page may drive the view. Checking `parent` avoids relying on frame object identity.
      if (event.sender !== win.webContents || event.senderFrame?.parent != null ||
        !isAppUrl(event.senderFrame?.url, appUrl)) return { error: 'Blocked: not the app page' }
      try {
        if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId <= 0) throw new Error('Invalid browser tab ID')
        run(tabId, rect)
        return { value: undefined }
      } catch (error) {
        return { error: error instanceof Error ? error.message : String(error) }
      }
    }
  return {
    [BROWSER_VIEW_CHANNELS.attach]: guarded((id, rect) => host.attach(id, checkRect(rect))),
    [BROWSER_VIEW_CHANNELS.setBounds]: guarded((id, rect) => host.setBounds(id, checkRect(rect))),
    [BROWSER_VIEW_CHANNELS.detach]: guarded((id) => host.detach(id))
  }
}
