import { session } from 'electron'
import { registerAdded } from './harnesses/index'
import { mkdirSync } from 'node:fs'
import { execBounded } from './platform/proc'
import { createBrowsers } from './app/browser'
import { createBrowserTools } from './app/browser-tools'
import { createBrowserStream } from './app/browser-stream'
import { claudeAccount } from './harnesses'
import { browserViewHandlers, createBrowserViewHost } from './app/browser-view'
import { WebContentsView } from 'electron'
import { type SessionBrowser } from './execution'
import { MAX_EVIDENCE_DIFF_CHARS } from './review'
import { createBrowserMcp } from './app/browser-mcp'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, dialog, ipcMain, Notification, shell } from 'electron'
import type { NotifyKind, RemoteAccess } from '../shared/settings/types'
import type { PushEvent } from '../shared/app/types'
import { createApi } from './app/api'
import { createAttachments } from './attachments'
import { createBreakdowns } from './epics'
import { createEpicWatcher } from './epics'
import { createFinisher } from './delivery'
import { createPrs } from './review'
import { createReviewGuides } from './review'
import { createDb } from './app/db'
import { onProcessError } from './platform/crash'
import { createGit } from './platform/git'
import { harnesses } from './harnesses/index'
import { createLimits } from './usage'
import { createPricingCatalog } from './usage'
import { createProviderBillingService } from './usage'
import { adoptLoginShellPath, exec, which } from './platform/proc'
import { emitsChanged } from './app/push-policy'
import { checkArgs } from './app/ipc-args'
import { terminalLauncher } from './platform/terminal'
import { createRunner } from './execution'
import { isAppUrl } from './platform/security'
import { createVerifier, evaluateTaskVerification } from './verification'
import { createRemoteServer, REMOTE_PORT, tailscaleAddresses, type CallResult } from './app/remote'

// Separate data dir for testing/demo runs: BATON_USER_DATA=/tmp/x npm run dev
if (process.env.BATON_USER_DATA) app.setPath('userData', process.env.BATON_USER_DATA)
// Browser tests (qa/): never show a window, a Dock icon or a desktop notification.
const headless = process.env.BATON_HEADLESS === '1'
if (headless) app.dock?.hide()

// One instance per data folder: two would recover the same DB and run duplicate agents on the same worktrees.
if (!app.requestSingleInstanceLock()) app.exit(0)
const showWindow = () => { if (win) { if (win.isMinimized()) win.restore(); win.focus() } }
app.on('second-instance', showWindow)

const rendererFile = join(__dirname, '../renderer/index.html')
/** The app's own page: dev server or packaged index.html. Nothing else may navigate the window or call the API. */
const appUrl = process.env.ELECTRON_RENDERER_URL ?? pathToFileURL(rendererFile).href

let win: BrowserWindow | null = null
let remote: ReturnType<typeof createRemoteServer> | null = null
let remoteError: string | null = null
const rawPush = (e: PushEvent) => {
  win?.webContents.send('push', e)
  remote?.push(e)
}

/** The remote-access token, kept across restarts so a device's saved link keeps working. Delete the file to revoke. */
function remoteToken(): string {
  const file = join(app.getPath('userData'), 'remote-token')
  try { return readFileSync(file, 'utf8').trim() } catch { /* first use */ }
  const token = randomBytes(24).toString('base64url')
  writeFileSync(file, token, { mode: 0o600 })
  return token
}

// Top-level guard: after startup, an uncaught throw from a callback (e.g. a session's onEvent) is logged
// and the app keeps running. Before startup finishes, the error is fatal so a broken init is visible.
let started = false
const guard = (kind: 'uncaughtException' | 'unhandledRejection') => (err: unknown) => {
  onProcessError(kind, err, {
    started,
    exit: (code) => {
      dialog.showErrorBox('Baton failed to start', err instanceof Error ? (err.stack ?? err.message) : String(err))
      app.exit(code)
    }
  })
}
process.on('uncaughtException', guard('uncaughtException'))
process.on('unhandledRejection', guard('unhandledRejection'))

/** Run a command (a harness's interactive sign-in) in a new terminal window. */
async function openTerminal(argv: string[]) {
  const l = terminalLauncher(process.platform, argv, which)
  if (!l) throw new Error(`Couldn't find a terminal app to open. Run this in a terminal yourself:\n${argv.join(' ')}`)
  if (l.wait) {
    const r = await exec(l.bin, l.args)
    if (r.code !== 0) throw new Error(r.stderr.trim() || 'Could not open a terminal')
    return
  }
  await new Promise<void>((resolve, reject) => {
    const child = spawn(l.bin, l.args, { detached: true, stdio: 'ignore' })
    child.once('error', reject)
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

app.whenReady().then(async () => {
  await adoptLoginShellPath()

  const pricing = createPricingCatalog(join(app.getPath('userData'), 'pricing-catalog.json'))
  const db = createDb(join(app.getPath('userData'), 'baton.db'), () => pricing.snapshot().catalog)
  for (const row of db.listAddedHarnesses()) {
    if (row.type !== 'claude') continue
    const configDir = join(app.getPath('userData'), 'harnesses', row.id)
    mkdirSync(configDir, { recursive: true })
    registerAdded(claudeAccount({ id: row.id, name: row.name, configDir }))
  }
  // Usage collection starts once per installation; the start timestamp is durable, so pre-start usage stays
  // context-only and later sessions are counted from the first observation after it.
  db.startUsageCollection()
  db.recover()
  const attachments = createAttachments({ db, rootDir: join(app.getPath('userData'), 'attachments') })
  attachments.cleanupStaged()
  const activeNotifications = new Set<Notification>()
  const notify = (kind: NotifyKind, title: string, body: string) => {
    if (headless || !db.getSettings().notifications[kind]) return
    const n = new Notification({ title, body: body.slice(0, 200) })
    activeNotifications.add(n)
    n.on('click', showWindow)
    n.on('close', () => activeNotifications.delete(n))
    n.on('failed', (_e, err) => {
      activeNotifications.delete(n)
      console.warn('notification failed:', err)
    })
    n.show()
  }
  const { push } = createEpicWatcher({ db, push: rawPush, notify, isFinishing: (id) => finisher.isFinishing(id) })
  const partitionsPath = join(app.getPath('userData'), 'Partitions')
  const browsers = createBrowsers({
    db, push,
    engine: {
      sessionFor: (name) => session.fromPartition(name),
      createView: (webPreferences) => {
        const view = new WebContentsView({ webPreferences })
        // Give agent-owned pages a viewport before the card's browser UI mounts the view.
        view.setBounds({ x: 0, y: 0, width: 1280, height: 800 })
        return view
      },
      partitionsPath,
      async listPartitionDirs() {
        try {
          const entries = await readdir(partitionsPath, { withFileTypes: true })
          return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
          throw error
        }
      },
      removeDir: (path) => rm(path, { recursive: true, force: true })
    }
  })
  const browserTools = createBrowserTools({ browsers })
  const browserStream = createBrowserStream({ browsers })
  await browsers.sweep().catch((error) => console.error('Browser sweep failed', error))
  const browserMcp = createBrowserMcp({ callTool: browserTools.callTool })
  let browserUrl: string | undefined
  try { browserUrl = (await browserMcp.start()).url } catch (err) { console.error('Browser MCP startup failed', err) }
  app.on('will-quit', () => { void browserMcp.close() })
  const sessionBrowser: SessionBrowser = {
    host: browsers,
    mcp: browserMcp,
    url: browserUrl,
    enabled: () => db.getSettings().browserEnabled
  }
  const git = createGit(exec)
  const worktreeRoot = join(app.getPath('userData'), 'worktrees')
  const verifier = createVerifier({ db, git, spawn, worktreeRoot })
  const resolveBin = (id: string) => {
    const h = harnesses.find((x) => x.id === id)
    if (!h) return null
    const overrideKey = h.cliEnv && h.bin === 'claude' ? 'claude' : id
    return which(db.getSettings().binPaths[overrideKey] || h.bin)
  }
  const gh = async (args: string[], cwd: string) => {
    const bin = which('gh')
    if (!bin) return { code: 127, stdout: '', stderr: 'GitHub CLI (gh) not found on PATH. Install it and run `gh auth login`.' }
    return exec(bin, args, { cwd, timeoutMs: 120_000 })
  }
  const prs = createPrs({ gh, ghDiff: async (args, cwd) => {
    const bin = which('gh')
    if (!bin) return { code: 127, stdout: '', stderr: 'GitHub CLI (gh) not found on PATH. Install it and run `gh auth login`.', truncated: false }
    return execBounded(bin, args, { cwd, timeoutMs: 120_000, maxChars: MAX_EVIDENCE_DIFF_CHARS })
  }, db, git })
  // The runner and the finisher need each other: a card reaching a finish column is finished, and finishing waits
  // for the card's session to stop. The callback runs only after both exist.
  const runner = createRunner({
    db, harnesses, git, spawn, resolveBin, push, verifier, attachments, browser: sessionBrowser,
    collectPrReviewEvidence: (repoPath, number) => prs.collectReviewEvidence(repoPath, number),
    approve: async (taskTitle, prompt, signal) => {
      if (!win || win.isDestroyed() || signal.aborted) return false
      const { response } = await dialog.showMessageBox(win, {
        type: 'question',
        message: prompt.message,
        detail: [taskTitle, prompt.detail].filter(Boolean).join('\n\n'),
        buttons: ['Deny', 'Allow for this session'],
        defaultId: 0,
        cancelId: 0,
        signal
      })
      return response === 1
    },
    onFinishColumn: (id) => { finisher.finish(id, { auto: true }).catch((e) => console.error('finish failed', e.message)) },
    isFinishing: (id) => finisher.isFinishing(id),
    notify,
    worktreeRoot
  })
  const breakdowns = createBreakdowns({ db, harnesses, resolveBin, spawn, push, notify, git, attachments, worktreeRoot })
  const reviewGuides = createReviewGuides({ db, git, prs, harnesses, resolveBin, spawn, push, worktreeRoot, browser: sessionBrowser })
  // One live evaluator for both the API and the finish gate, so they can never disagree about the current revision.
  const liveVerification = (taskId: number) => evaluateTaskVerification({ db, git }, taskId)
  const finisher = createFinisher({ db, git, worktreeRoot, push, notify, isActive: runner.isActive, verification: liveVerification, onSettled: runner.pump })
  const limits = createLimits({ harnesses, resolveBin, exec: (bin, args, opts) => exec(bin, args, opts) })
  const billing = createProviderBillingService(db)
  const api = createApi({
    db, runner, verifier, limits, pricing, billing, breakdowns, finisher, prs, reviewGuides, browsers, browserInput: browserStream, git, harnesses, userData: app.getPath('userData'), exec, resolveBin, openTerminal, attachments,
    verification: liveVerification,
    pickAttachments: async () => {
      const r = await dialog.showOpenDialog({
        properties: ['openFile', 'multiSelections'],
        message: 'Attach photos or documents',
        filters: [
          { name: 'Photos & Documents', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic', 'pdf', 'md', 'txt', 'json', 'csv', 'yaml', 'yml', 'xml', 'html', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'log'] },
          { name: 'Photos', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'heic'] },
          { name: 'Documents', extensions: ['pdf', 'md', 'txt', 'json', 'csv', 'yaml', 'yml', 'xml', 'html', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'rtf', 'log'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      })
      return r.canceled ? [] : r.filePaths
    },
    pickDirectory: async () => {
      const r = await dialog.showOpenDialog({ properties: ['openDirectory'], message: 'Choose a git repository' })
      return r.canceled ? null : r.filePaths[0]
    },
    openPath: async (p) => { const err = await shell.openPath(p); if (err) throw new Error(err) },
    openExternal: (url) => shell.openExternal(url),
    remoteAccess: (): RemoteAccess => {
      if (remoteError || !remote) return { urls: [], error: remoteError }
      const ips = tailscaleAddresses()
      if (!ips.length) return { urls: [], error: 'Tailscale isn\'t connected on this computer.' }
      const token = remoteToken()
      return { urls: ips.map((ip) => `http://${ip}:${REMOTE_PORT}/?token=${token}`), error: null }
    }
  })

  // Every API method is an IPC channel. Remote access excludes desktop-only methods.
  // Errors come back as { error } so the renderer gets a clean message.
  const methods = api as unknown as Record<string, (...a: unknown[]) => unknown>
  async function call(name: string, args: unknown[]): Promise<CallResult> {
    try {
      checkArgs(name, args) // also rejects names that aren't API methods
      const value = await methods[name](...args)
      if (name === 'saveSettings') await syncRemote()
      if (emitsChanged(name)) push({ type: 'changed' })
      return { value }
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) }
    }
  }
  for (const name of Object.keys(api)) {
    ipcMain.handle(name, (e, ...args) =>
      e.sender === win?.webContents && isAppUrl(e.senderFrame?.url, appUrl) ? call(name, args) : { error: 'Blocked: not the app page' })
  }

  /** Start or stop the remote server to match the setting. Resolves once it is listening or has failed. */
  async function syncRemote() {
    const want = db.getSettings().remoteAccess
    if (!want) { remote?.close(); remote = null; remoteError = null; return }
    if (remote) return
    if (process.env.ELECTRON_RENDERER_URL) { remoteError = 'Remote access needs a built app (npm start), not the dev server.'; return }
    const r = createRemoteServer({ token: remoteToken(), rendererDir: join(__dirname, '../renderer'), call, browser: browserStream })
    await new Promise<void>((resolve) => {
      r.server.once('listening', () => { remote = r; remoteError = null; resolve() })
      r.server.once('error', (e) => { remoteError = `Couldn't listen on port ${REMOTE_PORT}: ${e.message}`; resolve() })
      r.server.listen(REMOTE_PORT)
    })
  }
  await syncRemote()

  runner.pump() // tasks still queued from the last run
  // Cards in Done or archived keep no worktree (catches ones from older versions or a crash mid-finish).
  finisher.removeDone().catch((e) => console.error('worktree cleanup failed', e))
  // Quit: SIGTERM all agent sessions and verification commands, give them a moment, then SIGKILL what's left (they
  // run in their own process groups and would otherwise outlive the app — a full-auto agent keeps editing files).
  let quitting = false
  app.on('before-quit', (e) => {
    browserTools.dispose()
    browsers.closeAll()
    if (quitting || (!runner.activeCount() && !breakdowns.runningCount() && !reviewGuides.runningCount() && !verifier.activeCount())) return
    quitting = true
    e.preventDefault()
    const stopAgents = (force: boolean) => {
      for (const stop of [
        () => runner.killAll({ force }),
        () => breakdowns.killAll({ force }),
        () => reviewGuides.killAll({ force }),
        () => force ? verifier.forceKillAll() : verifier.killAll()
      ]) {
        try { stop() } catch (e) { console.error('Could not stop agents during quit', e) }
      }
    }
    setTimeout(() => {
      stopAgents(true)
      app.quit()
    }, 1500)
    stopAgents(false)
  })

  // Packaged builds get build/icon.icns from the bundle; in dev, show it in the Dock/window too.
  const icon = join(__dirname, '../../build/icon.png')
  if (!app.isPackaged && existsSync(icon)) app.dock?.setIcon(icon)

  win = new BrowserWindow({
    width: 1400,
    height: 900,
    show: !headless,
    title: 'Baton',
    icon,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: !headless }
  })
  const browserView = createBrowserViewHost(win, browsers.view, { enabled: !headless })
  for (const [channel, handler] of Object.entries(browserViewHandlers(win, appUrl, browserView))) {
    ipcMain.handle(channel, handler)
  }
  win.on('closed', () => { win = null })
  // Never navigate away (e.g. an HTML file dropped on the window) and never open new windows.
  win.webContents.on('will-navigate', (e, url) => { if (!isAppUrl(url, appUrl)) e.preventDefault() })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else win.loadFile(rendererFile)
  started = true // startup is done; later uncaught errors are contained by the guard above
})

app.on('window-all-closed', () => app.quit())
