import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { WebContents, WebPreferences } from 'electron'
import { afterEach, expect, test, vi } from 'vitest'
import { createBrowsers } from './browser'
import { createDb, type Db } from './db'

class Contents extends EventEmitter {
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
