import { EventEmitter } from 'node:events'
import type { BrowserWindow, WebContentsView } from 'electron'
import { expect, test, vi } from 'vitest'
import { browserViewHandlers, createBrowserViewHost } from './browser-view'

const appUrl = 'file:///app/index.html'
const rect = { x: 714.8, y: 147.4, width: 685.9, height: 663.3 }

function setup(options?: { enabled?: boolean }) {
  const mainFrame = { url: appUrl, parent: null }
  const webContents = Object.assign(new EventEmitter(), { mainFrame, getZoomFactor: () => 1 })
  const children = new Set<WebContentsView>()
  const win = Object.assign(new EventEmitter(), {
    webContents,
    contentView: {
      addChildView: vi.fn((view: WebContentsView) => {
        expect(children.size).toBe(0)
        children.add(view)
      }),
      removeChildView: vi.fn((view: WebContentsView) => children.delete(view))
    },
    getContentSize: () => [1400, 900],
    isDestroyed: () => false
  })
  const views = [1, 2].map(() => ({
    webContents: Object.assign(new EventEmitter(), { isDestroyed: () => false }),
    setBounds: vi.fn()
  }))
  const window = win as unknown as BrowserWindow
  const host = createBrowserViewHost(window, (id) => views[id - 1] as unknown as WebContentsView, options)
  const ipc = browserViewHandlers(window, appUrl, host)
  const event = { sender: webContents, senderFrame: mainFrame } as unknown as Electron.IpcMainInvokeEvent
  return { win, views, ipc, event, children, mainFrame }
}

test('shows one native tab at a time and detaches on renderer hide or view destruction', () => {
  const { views, ipc, event, children } = setup()
  expect(ipc.browserViewAttach(event, 1, rect)).toEqual({ value: undefined })
  expect([...children]).toEqual([views[0]])
  ipc.browserViewAttach(event, 2, rect)
  ipc.browserViewDetach(event, 1)
  expect([...children]).toEqual([views[1]])
  ipc.browserViewDetach(event, 2)
  expect(children.size).toBe(0)
  ipc.browserViewAttach(event, 1, rect)
  views[0].webContents.emit('destroyed')
  expect(children.size).toBe(0)
})

test('updates and clamps bounds for the attached tab and rejects invalid rectangles', () => {
  const { views, ipc, event } = setup()
  ipc.browserViewAttach(event, 1, rect)
  expect(views[0].setBounds).toHaveBeenLastCalledWith({ x: 715, y: 147, width: 685, height: 664 })
  ipc.browserViewBounds(event, 1, { x: -10, y: 200, width: 820, height: 1000 })
  expect(views[0].setBounds).toHaveBeenLastCalledWith({ x: 0, y: 200, width: 810, height: 700 })
  ipc.browserViewBounds(event, 2, rect)
  expect(ipc.browserViewBounds(event, 1, { ...rect, width: Infinity })).toHaveProperty('error')
  expect(ipc.browserViewBounds(event, 1, { ...rect, width: -1 })).toHaveProperty('error')
  expect(views[0].setBounds).toHaveBeenCalledTimes(2)
})

test('detaches on window hide, minimize, close and renderer reload', () => {
  const { win, ipc, event, children } = setup()
  for (const [suspend, resume] of [['hide', 'show'], ['minimize', 'restore']]) {
    ipc.browserViewAttach(event, 1, rect)
    expect(children.size).toBe(1)
    win.emit(suspend)
    ipc.browserViewAttach(event, 1, rect)
    expect(children.size).toBe(0)
    win.emit(resume)
  }
  ipc.browserViewAttach(event, 1, rect)
  win.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  expect(children.size).toBe(0)
  ipc.browserViewAttach(event, 1, rect)
  win.emit('close')
  expect(children.size).toBe(0)
})

test('blocks window-local IPC from a foreign sender, frame or URL', () => {
  const { ipc, mainFrame, event, children } = setup()
  expect(ipc.browserViewAttach({ ...event, sender: {} as Electron.WebContents }, 1, rect)).toHaveProperty('error')
  expect(ipc.browserViewAttach({ ...event, senderFrame: { ...mainFrame, parent: {} } as unknown as Electron.WebFrameMain }, 1, rect)).toHaveProperty('error')
  mainFrame.url = 'https://example.com'
  expect(ipc.browserViewAttach(event, 1, rect)).toHaveProperty('error')
  expect(children.size).toBe(0)
})

test('does not attach a view in headless runs', () => {
  const { views, ipc, event, children } = setup({ enabled: false })
  expect(ipc.browserViewAttach(event, 1, rect)).toEqual({ value: undefined })
  expect(children.size).toBe(0)
  expect(views[0].setBounds).not.toHaveBeenCalled()
})

test('rejects oversized rectangles before they reach the window', () => {
  const { views, ipc, event, children } = setup()
  expect(ipc.browserViewAttach(event, 1, { ...rect, width: 20_000 })).toHaveProperty('error')
  expect(children.size).toBe(0)
})
