import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents, WebPreferences } from 'electron'
import { INTERACT_TOOLS, type ToolResult } from '../../shared/execution/browserTools'
import { createBrowserTools } from './browser-tools'
import { afterEach, expect, test, vi } from 'vitest'
import { createBrowsers } from './browser'
import { createDb, type Db } from './db'

class Debugger extends EventEmitter {
  attached = false
  attach = vi.fn((_version: string) => { this.attached = true })
  detach = vi.fn(() => { this.attached = false; this.emit('detach') })
  isAttached = () => this.attached
  sendCommand = vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({}))
  event(method: string, params: object) { this.emit('message', {}, method, params) }
}

class Contents extends EventEmitter {
  debugger = new Debugger()
  url = 'about:blank'
  title = ''
  loading = false
  destroyed = false
  getURL = () => this.url
  getTitle = () => this.title
  isLoading = () => this.loading
  isDestroyed = () => this.destroyed
  navigationHistory = {
    canGoBack: () => false, canGoForward: () => false, goBack: vi.fn(), goForward: vi.fn()
  }
  loadURL = vi.fn(async (_url: string) => {})
  reload = vi.fn()
  setWindowOpenHandler = vi.fn((_handler: (details: { url: string }) => { action: string }) => {})
  close = vi.fn(() => {
    this.destroyed = true
    this.emit('destroyed')
  })
}

function fakeSession() {
  return {
    clearStorageData: vi.fn(async () => {}),
    clearCache: vi.fn(async () => {}),
    clearData: vi.fn(async () => {}),
    clearAuthCache: vi.fn(async () => {}),
    setPermissionRequestHandler: vi.fn((_handler: (wc: unknown, permission: string, cb: (allowed: boolean) => void) => void) => {}),
    setPermissionCheckHandler: vi.fn((_handler: () => boolean) => {}),
    on: vi.fn((_event: string, _handler: (event: unknown, item: { cancel(): void }) => void) => {})
  }
}

function host(db: Db, dirs: string[] = []) {
  const sessions = new Map<string, ReturnType<typeof fakeSession>>()
  const contents: Contents[] = []
  const sessionFor = vi.fn((name: string) => {
    if (!sessions.has(name)) sessions.set(name, fakeSession())
    return sessions.get(name)!
  })
  const createView = vi.fn((_prefs: WebPreferences) => {
    const wc = new Contents()
    contents.push(wc)
    return { webContents: wc as unknown as WebContents }
  })
  const removeDir = vi.fn(async (_path: string) => {})
  const push = vi.fn()
  const browsers = createBrowsers({
    db, push, engine: {
      sessionFor, createView, removeDir, partitionsPath: '/profile/Partitions',
      listPartitionDirs: async () => dirs
    }
  })
  return { browsers, contents, sessions, sessionFor, createView, removeDir, push }
}

function cards(db: Db) {
  const board = db.createBoard('browser', '/repo', 'main', 'fake')
  const { columns } = db.getBoard(board)
  const entry = columns[0].id
  const done = columns.find((c) => c.is_done)!.id
  return { entry, done, a: db.createTask(board, entry, 'a'), b: db.createTask(board, entry, 'b') }
}

afterEach(() => vi.useRealTimers())

test('cards use separate persistent sessions and sandboxed views without preload', () => {
  const db = createDb(':memory:')
  const { a, b } = cards(db)
  const { browsers, sessionFor, createView } = host(db)
  browsers.newTab(a)
  browsers.newTab(a)
  browsers.newTab(b)
  expect(sessionFor.mock.calls).toEqual([[`persist:baton-card-${a}`], [`persist:baton-card-${b}`]])
  expect(createView.mock.calls).toEqual([a, a, b].map((id) => [{
    partition: `persist:baton-card-${id}`, sandbox: true, contextIsolation: true, nodeIntegration: false
  }]))
  browsers.closeAll()
  db.close()
})

test('sessions use the latest tab when free, get their own when held, and replace closed tabs', () => {
  const db = createDb(':memory:')
  const { a } = cards(db)
  const { browsers } = host(db)
  const first = browsers.assignTab(a, 'first')
  const second = browsers.assignTab(a, 'parallel')
  expect(second).not.toBe(first)
  expect(browsers.assignTab(a, 'first')).toBe(first)
  browsers.releaseSession('parallel')
  expect(browsers.assignTab(a, 'next')).toBe(second)
  browsers.closeTab(second)
  const replacement = browsers.tabFor('next')
  expect(replacement).not.toBe(second)
  expect(browsers.getState(a).tabs).toMatchObject([
    { id: first, heldBy: 'first', lastActive: false },
    { id: replacement, heldBy: 'next', lastActive: true, url: 'about:blank' }
  ])
  browsers.selectTab(first)
  browsers.releaseSession('first')
  expect(browsers.assignTab(a, 'follow-up')).toBe(first)
  browsers.closeAll()
  db.close()
})

test('committed URLs and titles survive a reopen and load only on first use', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-browser-'))
  const file = join(dir, 'db.sqlite')
  try {
    let db = createDb(file)
    const { a } = cards(db)
    const original = host(db)
    const tab = original.browsers.newTab(a)
    const blank = original.browsers.newTab(a)
    const wc = original.contents[0]
    wc.url = 'https://example.test/'
    wc.title = 'Page'
    wc.emit('did-navigate', {}, wc.url)
    wc.url += '#section'
    wc.emit('did-navigate-in-page', {}, wc.url, true)
    wc.emit('did-navigate-in-page', {}, 'https://iframe.test/', false)
    wc.emit('page-title-updated', {}, 'Section')
    original.browsers.selectTab(tab)
    original.browsers.closeAll()
    db.close()

    db = createDb(file)
    const restored = host(db)
    await restored.browsers.sweep()
    expect(restored.sessionFor).not.toHaveBeenCalled()
    expect(restored.createView).not.toHaveBeenCalled()
    expect(restored.browsers.getState(a).tabs).toMatchObject([
      { id: tab, url: wc.url, title: 'Section', lastActive: true },
      { id: blank, url: 'about:blank', lastActive: false }
    ])
    expect(restored.contents[0].loadURL).toHaveBeenCalledWith(wc.url)
    restored.browsers.closeAll()
    db.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('enforces URL, popup, download and permission policy', async () => {
  const db = createDb(':memory:')
  const { a } = cards(db)
  const { browsers, contents, sessions } = host(db)
  const tab = browsers.newTab(a)
  const wc = contents[0]
  const popup = wc.setWindowOpenHandler.mock.calls[0][0]
  for (const url of ['file:///tmp/file', 'chrome://settings', 'devtools://devtools', 'javascript:alert(1)', 'data:text/html,x', 'about:config', 'invalid']) {
    await expect(browsers.navigate(tab, url)).rejects.toThrow(/Blocked browser URL/)
    for (const event of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      const preventDefault = vi.fn()
      wc.emit(event, { url, preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    expect(popup({ url })).toEqual({ action: 'deny' })
  }
  expect(contents).toHaveLength(1)
  expect(wc.loadURL.mock.calls).toEqual([['about:blank']])
  expect(popup({ url: 'https://popup.test/' })).toEqual({ action: 'deny' })
  expect(contents[1].loadURL.mock.calls).toEqual([['https://popup.test/']])
  expect(browsers.getState(a).tabs).toHaveLength(2)
  const session = sessions.get(`persist:baton-card-${a}`)!
  const permission = vi.fn()
  session.setPermissionRequestHandler.mock.calls[0][0](wc, 'media', permission)
  expect(permission).toHaveBeenCalledWith(false)
  expect(session.setPermissionCheckHandler.mock.calls[0][0]()).toBe(false)
  const cancel = vi.fn()
  session.on.mock.calls[0][1]({}, { cancel })
  expect(cancel).toHaveBeenCalledOnce()
  browsers.closeAll()
  db.close()
})

test('destroy clears views, bindings, rows and partition', async () => {
  const db = createDb(':memory:')
  const { a } = cards(db)
  const { browsers, contents, sessions, removeDir } = host(db)
  browsers.assignTab(a, 'old-session')
  await Promise.all([browsers.destroy(a), browsers.destroy(a)])
  expect(contents[0].close).toHaveBeenCalledWith({ waitForBeforeUnload: false })
  expect(db.listBrowserTabs(a)).toEqual([])
  const session = sessions.get(`persist:baton-card-${a}`)!
  expect(session.clearStorageData).toHaveBeenCalledOnce()
  expect(session.clearCache).toHaveBeenCalledOnce()
  expect(removeDir.mock.calls).toEqual([[`/profile/Partitions/baton-card-${a}`]])
  expect(() => browsers.tabFor('old-session')).toThrow(/Unknown browser session/)
  db.deleteTask(a)
  expect(browsers.getState(a)).toEqual({ tabs: [] })
  browsers.closeAll()
  db.close()
})

test('archive clears an open partition and leaves its database usable after restoring the card', async () => {
  const db = createDb(':memory:')
  const { a, entry, done } = cards(db)
  const { browsers, sessions, removeDir, sessionFor } = host(db)
  browsers.assignTab(a, 'old-session')
  db.moveTask(a, done, 0)
  db.archiveDone(done)
  await browsers.destroy(a, { allowRestore: true })
  const session = sessions.get('persist:baton-card-' + a)!
  expect(session.clearStorageData).toHaveBeenCalledOnce()
  expect(session.clearData).toHaveBeenCalledOnce()
  expect(session.clearAuthCache).toHaveBeenCalledOnce()
  expect(removeDir).not.toHaveBeenCalled()
  expect(db.listBrowserTabs(a)).toEqual([])

  db.moveTask(a, entry, 0)
  expect(browsers.getState(a)).toEqual({ tabs: [] })
  browsers.assignTab(a, 'restored-session')
  expect(sessionFor).toHaveBeenCalledOnce()
  browsers.closeAll()
  db.close()
})

test('sweep removes orphan folders and archived rows even when there is no matching folder', async () => {
  const db = createDb(':memory:')
  const { a, b, done } = cards(db)
  db.insertBrowserTab(a, 0)
  db.insertBrowserTab(b, 0)
  db.moveTask(a, done, 0)
  db.archiveDone(done)
  const { browsers, removeDir, createView } = host(db, [
    'baton-card-900', `baton-card-${b}`, 'baton-card-0900', 'baton-card-900-copy', 'other'
  ])
  await browsers.sweep()
  expect(createView).not.toHaveBeenCalled()
  expect(removeDir.mock.calls.flat().sort()).toEqual([
    `/profile/Partitions/baton-card-${a}`, '/profile/Partitions/baton-card-900'
  ])
  expect(db.browserTaskIds()).toEqual([b])
  browsers.closeAll()
  db.close()
})

test('coalesces pushes per card with a trailing event and tracks overlapping calls', () => {
  vi.useFakeTimers()
  const db = createDb(':memory:')
  const { a, b } = cards(db)
  const { browsers, push, contents } = host(db)
  const tab = browsers.newTab(a)
  browsers.newTab(b)
  contents[0].loading = true
  contents[0].emit('did-start-loading')
  browsers.markAgentActivity(tab, true)
  browsers.markAgentActivity(tab, true)
  browsers.markAgentActivity(tab, false)
  expect(browsers.getState(a).tabs[0]).toMatchObject({ agentActive: true, loading: true })
  expect(push.mock.calls).toEqual([[{ type: 'browser', taskId: a }], [{ type: 'browser', taskId: b }]])
  vi.advanceTimersByTime(100)
  expect(push).toHaveBeenCalledTimes(3)
  vi.advanceTimersByTime(5000)
  expect(browsers.getState(a).tabs[0].agentActive).toBe(true)
  browsers.markAgentActivity(tab, false)
  vi.advanceTimersByTime(4999)
  expect(browsers.getState(a).tabs[0].agentActive).toBe(true)
  vi.advanceTimersByTime(1)
  expect(browsers.getState(a).tabs[0].agentActive).toBe(false)
  expect(push).toHaveBeenLastCalledWith({ type: 'browser', taskId: a })
  browsers.closeAll()
  db.close()
})

function toolHost() {
  const db = createDb(':memory:')
  const { a, b } = cards(db)
  const { browsers, contents } = host(db)
  const { callTool, dispose } = createBrowserTools({ browsers })
  const tabId = browsers.assignTab(a, 'full')
  const binding = { taskId: a, sessionKey: 'full', permission: 'full' } as const
  return {
    a, b, browsers, wc: contents[0], tabId, binding,
    call: (name: string, args: Record<string, unknown> = {}) => callTool(binding, `browser_${name}`, args),
    callTool,
    close() { dispose(); browsers.closeAll(); db.close() }
  }
}

const toolText = (result: ToolResult) => result.content.map(item => item.type === 'text' ? item.text : '').join('\n')
const axTree = (name = 'Save') => ({ nodes: [
  { nodeId: 'root', role: { value: 'RootWebArea' }, childIds: ['button'] },
  { nodeId: 'button', role: { value: 'button' }, name: { value: name }, backendDOMNodeId: 42 }
] })

test('browser snapshots map refs to backend nodes and never reuse stale refs after navigation', async () => {
  const h = toolHost()
  const { debugger: cdp } = h.wc
  cdp.sendCommand.mockImplementation(async method => {
    if (method === 'Accessibility.getFullAXTree') return axTree()
    if (method === 'Runtime.evaluate') return { result: { value: true } }
    if (method === 'DOM.getBoxModel') return { model: { content: [10, 20, 30, 20, 30, 40, 10, 40] } }
    return {}
  })
  try {
    expect(toolText(await h.call('snapshot'))).toContain('\n  button "Save" [ref=e1]')
    expect((await h.call('click', { ref: 'e1' })).isError).toBeUndefined()
    expect(cdp.sendCommand).toHaveBeenCalledWith('DOM.getBoxModel', { backendNodeId: 42 })
    expect(cdp.sendCommand).toHaveBeenCalledWith('Input.dispatchMouseEvent', expect.objectContaining({
      type: 'mousePressed', x: 20, y: 30
    }))
    expect(toolText(await h.call('click', { ref: 'e999' }))).toContain('Take a new browser_snapshot')
    h.wc.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false })
    expect((await h.call('hover', { ref: 'e1' })).isError).toBeUndefined()
    h.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect((await h.call('click', { ref: 'e1' })).isError).toBe(true)
    expect(toolText(await h.call('snapshot'))).toContain('[ref=e2]')
    expect((await h.call('click', { ref: 'e1' })).isError).toBe(true)
    cdp.sendCommand.mockRejectedValueOnce(new Error('No node with given id found'))
    expect(toolText(await h.call('hover', { ref: 'e2' }))).toContain('Take a new browser_snapshot')
    expect(cdp.attach.mock.calls).toEqual([['1.3']])
  } finally { h.close() }
})

test('browser interact tools require full permission at dispatch', async () => {
  const h = toolHost()
  try {
    h.wc.debugger.sendCommand.mockClear()
    for (const name of INTERACT_TOOLS) {
      const result = await h.callTool({ ...h.binding, permission: 'read' }, name, {})
      expect(result.isError).toBe(true)
      expect(toolText(result)).toContain('requires full browser permission')
    }
    expect(h.wc.debugger.sendCommand).not.toHaveBeenCalled()
  } finally { h.close() }
})

test('browser tab operations stay on the binding card and rebind on close', async () => {
  const h = toolHost()
  try {
    const foreign = h.browsers.newTab(h.b)
    const other = h.browsers.newTab(h.a)
    await h.call('tab_new')
    const opened = h.browsers.tabFor('full')
    expect(opened).not.toBe(h.tabId)
    expect(h.browsers.getState(h.a).tabs.find(tab => tab.id === h.tabId)?.heldBy).toBeNull()
    for (const tool of ['tab_select', 'tab_close']) {
      expect((await h.call(tool, { tabId: foreign })).isError).toBe(true)
    }
    expect(() => h.browsers.bindTab('full', foreign)).toThrow('not a tab of this card')
    expect(h.browsers.getState(h.b).tabs.map(tab => tab.id)).toEqual([foreign])
    expect((await h.callTool({ ...h.binding, taskId: h.b }, 'browser_tabs', {})).isError).toBe(true)
    expect((await h.call('tab_close')).isError).toBeUndefined()
    expect(h.browsers.tabFor('full')).toBe(other)
    const parallel = h.browsers.assignTab(h.a, 'parallel')
    expect((await h.call('tab_select', { tabId: parallel })).isError).toBe(true)
    expect((await h.call('tab_select', { tabId: h.tabId })).isError).toBeUndefined()
    expect(toolText(await h.call('tabs'))).toContain(`${h.tabId} (this tab)`)
    await h.call('tab_close', { tabId: other })
    await h.call('tab_close')
    expect(h.browsers.tabFor('full')).not.toBe(parallel)
    expect(h.browsers.getState(h.a).tabs.map(tab => tab.heldBy)).toEqual(['parallel', 'full'])
  } finally { h.close() }
})

test('browser diagnostics keep the latest 200 entries per tab and reset on document navigation', async () => {
  const h = toolHost()
  const cdp = h.wc.debugger
  try {
    for (let i = 0; i < 250; i++) {
      cdp.event('Runtime.consoleAPICalled', { type: 'log', args: [{ value: `message-${i}` }] })
      cdp.event('Network.requestWillBeSent', { requestId: String(i), request: { method: 'POST', url: `https://test.invalid/${i}` } })
      cdp.event('Network.loadingFailed', { requestId: String(i), errorText: 'net::ERR_FAILED' })
    }
    cdp.event('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught exception' } })
    cdp.event('Network.requestWillBeSent', { requestId: 'response', request: { method: 'GET', url: 'https://test.invalid/missing' } })
    for (const status of [200, 404]) {
      cdp.event('Network.responseReceived', {
        requestId: 'response', response: { status, statusText: status === 200 ? 'OK' : 'Not Found', url: 'https://test.invalid/missing' }
      })
    }
    const logs = toolText(await h.call('console_messages')).split('\n')
    expect(logs).toHaveLength(200)
    expect(logs[0]).toBe('[log] message-51')
    expect(logs.at(-1)).toBe('[exception] Uncaught exception')
    const errors = toolText(await h.call('network_errors')).split('\n')
    expect(errors).toHaveLength(200)
    expect(errors[0]).toBe('POST https://test.invalid/51 → net::ERR_FAILED')
    expect(errors.at(-1)).toBe('GET https://test.invalid/missing → 404 Not Found')
    h.wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
    expect(toolText(await h.call('console_messages'))).toBe('(none)')
    expect(toolText(await h.call('network_errors'))).toBe('(none)')
  } finally { h.close() }
})

test('browser tools time out and end the activity even if a CDP command hangs', async () => {
  vi.useFakeTimers()
  const h = toolHost()
  try {
    const activity = vi.spyOn(h.browsers, 'markAgentActivity')
    h.wc.debugger.sendCommand.mockImplementation(() => new Promise(() => {}))
    const result = h.call('snapshot')
    await vi.advanceTimersByTimeAsync(30_000)
    expect(toolText(await result)).toContain('timed out after 30 seconds')
    expect(activity.mock.calls).toEqual([[h.tabId, true], [h.tabId, false]])
    const fixedWait = h.call('wait_for', { timeMs: 30_000 })
    await vi.advanceTimersByTimeAsync(30_000)
    expect((await fixedWait).isError).toBeUndefined()
  } finally { h.close() }
})

test('browser tools enforce URL and viewport bounds and cap text output', async () => {
  const h = toolHost()
  try {
    for (const url of ['file:///tmp/example', 'javascript:void(0)']) {
      expect(toolText(await h.call('navigate', { url }))).toContain('Blocked browser URL')
      expect((await h.call('tab_new', { url })).isError).toBe(true)
    }
    expect((await h.call('resize', { width: 199, height: 200 })).isError).toBe(true)
    expect((await h.call('resize', { width: 4000, height: 4001 })).isError).toBe(true)
    h.wc.debugger.sendCommand.mockImplementation(async method => {
      if (method === 'Accessibility.getFullAXTree') return axTree('x'.repeat(41_000))
      if (method === 'Runtime.evaluate') return { result: { value: 'x'.repeat(21_000) } }
      if (method === 'Page.captureScreenshot') return { data: 'png-data' }
      return {}
    })
    const snapshot = toolText(await h.call('snapshot'))
    expect(snapshot.length).toBeLessThanOrEqual(40_000)
    expect(snapshot).toContain('[truncated:')
    const evaluated = toolText(await h.call('evaluate', { expression: 'document.title' }))
    expect(evaluated).toHaveLength(20_000)
    expect(evaluated).toContain('[truncated]')
    expect((await h.call('screenshot')).content).toEqual([{ type: 'image', data: 'png-data', mimeType: 'image/png' }])
  } finally { h.close() }
})
