import { join } from 'node:path'
import type { WebContentsView, WebPreferences } from 'electron'
import type { BrowserState } from '../../shared/execution/types'
import type { PushEvent } from '../../shared/app/types'
import type { BrowserTabRow } from '../execution'
import type { Db } from './db'

interface BrowserSession {
  clearStorageData(): Promise<void>
  clearCache(): Promise<void>
  clearData(): Promise<void>
  clearAuthCache(): Promise<void>
  setPermissionRequestHandler(handler: (contents: unknown, permission: string, callback: (allowed: boolean) => void) => void): void
  setPermissionCheckHandler(handler: () => boolean): void
  on(event: 'will-download', handler: (event: unknown, item: { cancel(): void }) => void): void
}
export interface BrowserEngine<View extends Pick<WebContentsView, 'webContents'> = WebContentsView> {
  sessionFor(partition: string): BrowserSession
  createView(preferences: WebPreferences): View
  partitionsPath: string
  listPartitionDirs(): Promise<string[]>
  removeDir(path: string): Promise<void>
}

type Timer = ReturnType<typeof setTimeout>
type Tab<View> = {
  row: BrowserTabRow
  view: View
  heldBy: string | null
  calls: number
  cooldown?: Timer
}

const BLANK = 'about:blank'
const partitionName = (taskId: number) => `baton-card-${taskId}`
const partition = (taskId: number) => `persist:${partitionName(taskId)}`
const validId = (id: number) => Number.isSafeInteger(id) && id > 0

function allowed(url: string): boolean {
  if (url === BLANK) return true
  const protocol = URL.parse(url)?.protocol
  return protocol === 'http:' || protocol === 'https:'
}

function checkUrl(url: string) {
  if (!allowed(url)) throw new Error('Blocked browser URL: only http:, https: and about:blank are allowed')
}

export function createBrowsers<View extends Pick<WebContentsView, 'webContents'>>(d: {
  db: Db
  engine: BrowserEngine<View>
  push: (event: PushEvent) => void
  now?: () => number
}) {
  const now = d.now ?? Date.now
  const cards = new Map<number, Map<number, Tab<View>>>()
  const tabs = new Map<number, Tab<View>>()
  const bindings = new Map<string, { taskId: number; tabId?: number }>()
  const sessions = new Map<number, BrowserSession>()
  const destroying = new Map<number, { pending: Promise<void>; allowRestore: boolean }>()
  const pushes = new Map<number, { timer: Timer; pending: boolean }>()
  const tabCreated = new Set<(tabId: number) => void>()
  let closed = false

  function emit(taskId: number) {
    if (closed) return
    const existing = pushes.get(taskId)
    if (existing) {
      existing.pending = true
      return
    }
    const entry = { pending: false, timer: setTimeout(() => {
      pushes.delete(taskId)
      if (entry.pending) emit(taskId)
    }, 100) }
    entry.timer.unref()
    pushes.set(taskId, entry)
    d.push({ type: 'browser', taskId })
  }

  function requireTab(tabId: number): Tab<View> {
    const tab = tabs.get(tabId)
    if (!tab) throw new Error(`Unknown browser tab ${tabId}`)
    return tab
  }

  function mount(card: Map<number, Tab<View>>, row: BrowserTabRow, url = row.url) {
    const { id, task_id: taskId } = row
    const view = d.engine.createView({
      partition: partition(taskId), sandbox: true, contextIsolation: true, nodeIntegration: false
    })
    const wc = view.webContents
    const tab: Tab<View> = { row, view, heldBy: null, calls: 0 }
    tabs.set(id, tab)
    card.set(id, tab)

    const block = (event: { url: string; preventDefault(): void }) => {
      if (!allowed(event.url)) event.preventDefault()
    }
    wc.on('will-navigate', block)
    wc.on('will-frame-navigate', block)
    wc.on('will-redirect', block)
    wc.setWindowOpenHandler(({ url }) => {
      if (tabs.has(id) && allowed(url)) newTab(taskId, url)
      return { action: 'deny' }
    })

    const save = (url: string, title: string) => {
      if (!tabs.has(id) || !allowed(url)) return
      if (row.url !== url || row.title !== title) {
        row.url = url
        row.title = title
        d.db.updateBrowserTab(row)
      }
      emit(taskId)
    }
    wc.on('did-navigate', (_event, url) => save(url, wc.getTitle()))
    wc.on('did-navigate-in-page', (_event, url, mainFrame) => {
      if (mainFrame) save(url, wc.getTitle())
    })
    wc.on('page-title-updated', (_event, title) => {
      if (wc.getURL() === row.url) save(row.url, title)
    })
    const loadingChanged = () => { if (tabs.has(id)) emit(taskId) }
    wc.on('did-start-loading', loadingChanged)
    wc.on('did-stop-loading', loadingChanged)
    wc.once('destroyed', () => closeTab(id))

    // Keep the saved address if a restore fails, for example when the site is offline.
    for (const listener of tabCreated) listener(id)
    void wc.loadURL(allowed(url) ? url : BLANK).catch(() => {})
  }

  function ensure(taskId: number) {
    if (closed || destroying.has(taskId) || !d.db.isLiveBrowserTask(taskId)) return
    const existing = cards.get(taskId)
    if (existing) return existing
    if (!sessions.has(taskId)) {
      const session = d.engine.sessionFor(partition(taskId))
      session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
      session.setPermissionCheckHandler(() => false)
      session.on('will-download', (_event, item) => item.cancel())
      sessions.set(taskId, session)
    }
    const card = new Map<number, Tab<View>>()
    cards.set(taskId, card)
    try {
      for (const row of d.db.listBrowserTabs(taskId)) mount(card, row)
    } catch (error) {
      for (const tab of card.values()) unmount(tab)
      cards.delete(taskId)
      throw error
    }
    if (card.size) emit(taskId)
    return card
  }

  function lastActive(card: Map<number, Tab<View>>, availableOnly = false) {
    let last: Tab<View> | undefined
    for (const tab of card.values()) {
      if (availableOnly && tab.heldBy !== null) continue
      const stamp = tab.row.last_active_at ?? ''
      const previous = last?.row.last_active_at ?? ''
      if (!last || stamp > previous || (stamp === previous && tab.row.id > last.row.id)) last = tab
    }
    return last
  }

  function selectTab(tabId: number) {
    const { row } = requireTab(tabId)
    const previous = lastActive(cards.get(row.task_id)!)?.row.last_active_at
    // Ordering must still reflect the latest selection if two selections share a clock tick.
    row.last_active_at = new Date(Math.max(now(), previous ? Date.parse(previous) + 1 : 0)).toISOString()
    d.db.updateBrowserTab(row)
    emit(row.task_id)
  }

  function newTab(taskId: number, url = BLANK): number {
    checkUrl(url)
    const card = ensure(taskId)
    if (!card) throw new Error(`Browser unavailable for card ${taskId}`)
    let position = 0
    for (const tab of card.values()) position = Math.max(position, tab.row.position + 1)
    const id = d.db.insertBrowserTab(taskId, position)
    // Persist the address only when it commits. An unsuccessful first load leaves a blank tab.
    const row = { id, task_id: taskId, position, url: BLANK, title: null, last_active_at: null }
    try {
      mount(card, row, url)
    } catch (error) {
      const tab = tabs.get(id)
      if (tab) unmount(tab)
      d.db.deleteBrowserTab(id)
      throw error
    }
    selectTab(id)
    return id
  }

  function bind(tabId: number, taskId: number, sessionKey: string) {
    const tab = requireTab(tabId)
    if (tab.row.task_id !== taskId) throw new Error(`Tab ${tabId} is not a tab of this card`)
    if (tab.heldBy !== null && tab.heldBy !== sessionKey) throw new Error(`Tab ${tabId} is held by another session`)
    const previousId = bindings.get(sessionKey)?.tabId
    if (previousId !== undefined) requireTab(previousId).heldBy = null
    tab.heldBy = sessionKey
    bindings.set(sessionKey, { taskId, tabId })
    selectTab(tabId)
    return tabId
  }

  function bindTab(sessionKey: string, tabId?: number) {
    const binding = bindings.get(sessionKey)
    if (!binding) throw new Error('Unknown browser session')
    const card = cards.get(binding.taskId)!
    const target = tabId ?? lastActive(card, true)?.row.id ?? newTab(binding.taskId)
    return bind(target, binding.taskId, sessionKey)
  }

  function assignTab(taskId: number, sessionKey: string): number {
    const binding = bindings.get(sessionKey)
    if (binding) {
      if (binding.taskId !== taskId) throw new Error('Browser session already belongs to another card')
      return tabFor(sessionKey)
    }
    const card = ensure(taskId)
    if (!card) throw new Error(`Browser unavailable for card ${taskId}`)
    const last = lastActive(card)
    return bind(last?.heldBy === null ? last.row.id : newTab(taskId), taskId, sessionKey)
  }

  function tabFor(sessionKey: string): number {
    const binding = bindings.get(sessionKey)
    if (!binding) throw new Error('Unknown browser session')
    return binding.tabId ?? bind(newTab(binding.taskId), binding.taskId, sessionKey)
  }

  function releaseSession(sessionKey: string) {
    const binding = bindings.get(sessionKey)
    if (!binding) return
    bindings.delete(sessionKey)
    const tab = binding.tabId === undefined ? undefined : tabs.get(binding.tabId)
    if (tab) {
      tab.heldBy = null
      emit(binding.taskId)
    }
  }

  function unmount(tab: Tab<View>) {
    const { id, task_id: taskId } = tab.row
    tabs.delete(id)
    cards.get(taskId)?.delete(id)
    clearTimeout(tab.cooldown)
    if (tab.heldBy !== null) {
      const binding = bindings.get(tab.heldBy)
      if (binding) binding.tabId = undefined
    }
    const wc = tab.view.webContents
    if (!wc.isDestroyed()) wc.close({ waitForBeforeUnload: false })
  }

  function closeTab(tabId: number) {
    const tab = tabs.get(tabId)
    if (!tab) return
    unmount(tab)
    d.db.deleteBrowserTab(tabId)
    emit(tab.row.task_id)
  }

  /** Whether the card can show a browser: it is live, not closing, and not being destroyed. */
  function live(taskId: number): boolean {
    return ensure(taskId) !== undefined
  }

  function getState(taskId: number): BrowserState {
    const card = ensure(taskId)
    if (!card) return { tabs: [] }
    const last = lastActive(card)
    return { tabs: Array.from(card.values(), (tab) => {
      const { row, view } = tab
      const wc = view.webContents
      return {
        id: row.id, url: row.url, title: row.title, loading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(), canGoForward: wc.navigationHistory.canGoForward(),
        lastActive: tab === last, heldBy: tab.heldBy, agentActive: tab.calls > 0 || tab.cooldown !== undefined
      }
    }) }
  }

  const view = (tabId: number) => requireTab(tabId).view
  const webContents = (tabId: number) => view(tabId).webContents

  async function navigate(tabId: number, url: string) {
    checkUrl(url)
    await webContents(tabId).loadURL(url)
  }

  function markAgentActivity(tabId: number, active: boolean) {
    const tab = tabs.get(tabId)
    if (!tab) return // a tool's finally block may run after the user closes its tab
    const taskId = tab.row.task_id
    if (active) {
      const alreadyActive = tab.calls > 0 || tab.cooldown !== undefined
      clearTimeout(tab.cooldown)
      tab.cooldown = undefined
      tab.calls++
      if (!alreadyActive) emit(taskId)
    } else if (tab.calls > 0 && --tab.calls === 0) {
      tab.cooldown = setTimeout(() => {
        tab.cooldown = undefined
        emit(taskId)
      }, 5000)
      tab.cooldown.unref()
    }
  }

  async function teardown(taskId: number, cleanupMode: { allowRestore: boolean }) {
    for (const tab of cards.get(taskId)?.values() ?? []) unmount(tab)
    cards.delete(taskId)
    for (const [key, binding] of bindings) if (binding.taskId === taskId) bindings.delete(key)
    d.db.deleteBrowserTabs(taskId)
    // Give each cleanup operation a chance even if an earlier one fails. Sweep can retry leftover folders.
    const cleanup = async (operation: () => Promise<void>) => {
      try { await operation() } catch (error) { console.error(`Browser cleanup failed for card ${taskId}`, error) }
    }
    const session = sessions.get(taskId)
    if (session) {
      await cleanup(() => session.clearStorageData())
      await cleanup(() => session.clearCache())
      await cleanup(() => session.clearData())
      await cleanup(() => session.clearAuthCache())
      // Chromium keeps the cookie database open for this process. Unlinking it would prevent
      // a card restored in this process from saving new cookies. Sweep removes the cleared
      // directory on the next launch if the card is still archived.
      if (cleanupMode.allowRestore) return
      sessions.delete(taskId)
    }
    // Do not open a cold partition just to delete it: sweep must leave it reusable this launch.
    await cleanup(() => d.engine.removeDir(join(d.engine.partitionsPath, partitionName(taskId))))
  }

  function destroy(taskId: number, { allowRestore = false } = {}): Promise<void> {
    if (!validId(taskId)) throw new Error('Invalid browser card id')
    const existing = destroying.get(taskId)
    if (existing) {
      if (!allowRestore) existing.allowRestore = false
      return existing.pending
    }
    const mode = { allowRestore }
    const pending = Promise.resolve().then(() => teardown(taskId, mode)).finally(() => {
      destroying.delete(taskId)
      emit(taskId)
    })
    destroying.set(taskId, Object.assign(mode, { pending }))
    return pending
  }

  async function sweep() {
    const ids = new Set(d.db.browserTaskIds())
    for (const dir of await d.engine.listPartitionDirs()) {
      const match = /^baton-card-([1-9]\d*)$/.exec(dir)
      if (match && validId(Number(match[1]))) ids.add(Number(match[1]))
    }
    await Promise.all(Array.from(ids, (id) => d.db.isLiveBrowserTask(id) ? undefined : destroy(id)))
  }

  function closeAll() {
    closed = true
    for (const tab of tabs.values()) unmount(tab)
    cards.clear()
    bindings.clear()
    for (const { timer } of pushes.values()) clearTimeout(timer)
    pushes.clear()
  }

  return {
    assignTab, tabFor, bindTab, releaseSession, view, webContents, getState, live, newTab, closeTab, selectTab, navigate,
    onTabCreated(listener: (tabId: number) => void) {
      tabCreated.add(listener)
      return () => { tabCreated.delete(listener) }
    },
    back(tabId: number) {
      const history = webContents(tabId).navigationHistory
      if (history.canGoBack()) history.goBack()
    },
    forward(tabId: number) {
      const history = webContents(tabId).navigationHistory
      if (history.canGoForward()) history.goForward()
    },
    reload: (tabId: number) => webContents(tabId).reload(),
    markAgentActivity, destroy, sweep, closeAll
  }
}

export type Browsers = ReturnType<typeof createBrowsers<WebContentsView>>
