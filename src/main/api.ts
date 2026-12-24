import { randomBytes, randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { existsSync } from 'node:fs'
import { realpath, rm, stat } from 'node:fs/promises'
import { userInfo } from 'node:os'
import { normalizeGuidePath } from '../shared/reviewGuide'
import type { AnalyticsQuery } from '../shared/analytics'
import { MAX_SUGGESTED_ACTION } from '../shared/blockers'
import { NOTIFY_KINDS, type AddPrCommentInput, type Attachment, type AttachmentScope, type BoardScript, type BoardScriptConfig, type BoardVerificationConfig, type Column, type ColumnScript, type ColumnVerification, type DraftTask, type HarnessInfo, type OverviewResponse, type PrCommentDraft, type RemoteAccess, type SearchOptions, type Settings, type SubmitPrReviewInput, type TaskVerification, type TaskVerificationOverride, type Trigger, type UploadAttachmentInput, type VerificationCheck, type Workflow } from '../shared/types'
import { canonicalTrigger, isVerifyColumn, validateTriggerShape } from '../shared/columns'
import { isEffort } from '../shared/effort'
import { isPreflightCheck, resolveScriptSelection } from '../shared/verification'
import { agentsMdTaskTitle, setupTaskDescription, workflowTemplate } from '../shared/workflowTemplates'
import type { AttachmentTarget, Attachments } from './attachments'
import { compactDraft, parseDraft, type Breakdowns } from './breakdown'
import type { Browsers } from './browser'
import type { BrowserStream } from './browser-stream'
import { EPIC_TASKS_ARTIFACT } from '../shared/types'
import type { Finisher } from './finish'
import type { Prs } from './prs'
import type { ReviewGuideOptions, ReviewGuides } from './reviewGuide'
import type { Db } from './db'
import type { Git } from './git'
import { getHarnessesVersion, registerAdded, renameAdded, unregisterAdded } from './harnesses'
import { claudeAccount } from './harnesses/claude'
import type { ExecResult, Harness, RunRpc } from './harnesses/types'
import { runRpc as runRpcProcess } from './proc'
import type { Limits } from './limits'
import type { PricingCatalogService } from './pricingCatalog'
import type { ProviderBillingService } from './providerBilling'
import type { Runner } from './runner'
import { evaluateTaskVerification, type Verifier } from './verify'

export interface ApiDeps {
  db: Db
  runner: Runner
  verifier?: Pick<Verifier, 'run'>
  /** The same live verification snapshot the finish gate uses. */
  verification?: (taskId: number) => Promise<TaskVerification>
  breakdowns: Breakdowns
  finisher: Finisher
  prs: Prs
  reviewGuides?: ReviewGuides
  browsers?: Pick<Browsers, 'destroy' | 'getState' | 'newTab' | 'closeTab' | 'selectTab' | 'navigate' | 'back' | 'forward' | 'reload' | 'view'>
  /** Pointer, keyboard and scroll input for a card's page (the remote view and the desktop window both use it). */
  browserInput?: Pick<BrowserStream, 'click' | 'type' | 'key' | 'scroll'>
  git: Git
  harnesses: Harness[]
  /** Electron userData directory, used for per-harness config directories. */
  userData?: string
  /** The isolated limit refresh service; reads are side-effect free, refreshes are explicit. */
  limits: Limits
  pricing?: PricingCatalogService
  billing?: ProviderBillingService
  exec: (bin: string, args: string[], opts?: { env?: Record<string, string> }) => Promise<ExecResult>
  /** Request/response process for harness catalogs (e.g. per-model effort levels). Defaults to the real runner. */
  runRpc?: (bin: string, args: string[], lines: string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult>
  resolveBin: (harnessId: string) => string | null
  attachments?: Attachments
  pickAttachments?: () => Promise<string[]>
  pickDirectory: () => Promise<string | null>
  openPath: (path: string) => Promise<void>
  /** Open an http(s) URL in the browser. */
  openExternal: (url: string) => Promise<void>
  /** Run a command line in a visible terminal window. */
  openTerminal: (argv: string[]) => Promise<void>
  remoteAccess?: () => RemoteAccess
}

const MAX_VERIFICATION_CHECKS = 100
const MAX_OVERRIDE_REASON = 10_000
const MAX_CHECK_ID = 200
const MAX_CHECK_NAME = 500
const MAX_COMMAND = 4096
const MAX_ENV_KEY = 200
const MAX_ENV_VALUE = 10_000
const MAX_TIMEOUT_SECONDS = 3600
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const GIT_MOUNT_OVERRIDES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])
const CHECK_FIELDS = ['id', 'name', 'cmd', 'args', 'cwd', 'env', 'required', 'preflight', 'suggestedAction', 'timeoutSeconds'] as const
const REQUIRED_CHECK_FIELDS = ['id', 'name', 'cmd', 'args', 'cwd', 'env', 'required', 'timeoutSeconds'] as const

/** The trusted human identity for an override: the local OS account, never a renderer-supplied actor. */
function humanActor(): string {
  try {
    const name = userInfo().username.trim()
    if (name) return name
  } catch { /* fall back to the environment below */ }
  return process.env.USER?.trim() || process.env.USERNAME?.trim() || 'local-user'
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const hasExactFields = (v: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(v).length === fields.length && Object.keys(v).every((k) => fields.includes(k))
const hasNullByte = (v: string) => v.includes('\u0000')

/** A command is one executable value; arguments belong in `args` and are never parsed by a shell. */
function validVerificationCommand(cmd: unknown): string {
  if (typeof cmd !== 'string' || cmd.length > MAX_COMMAND) throw new Error('Invalid verification command')
  const value = cmd.trim()
  if (!value) throw new Error('Verification command cannot be empty')
  if (hasNullByte(value)) throw new Error('Verification command cannot contain a null byte')
  if (/\s/.test(value) || /[;&|<>`]/.test(value)) {
    throw new Error('Verification command must be one executable; put arguments in args')
  }
  return value
}

/** Relative to the board checkout only: no absolute paths, parent traversal or null bytes. */
function validVerificationCwd(cwd: unknown, repoPath: string): string {
  if (typeof cwd !== 'string' || cwd.length > MAX_COMMAND) throw new Error('Invalid verification cwd')
  if (hasNullByte(cwd)) throw new Error('Verification cwd cannot contain a null byte')
  if (isAbsolute(cwd) || /^[A-Za-z]:/.test(cwd) || /^[\\/]/.test(cwd)) {
    throw new Error('Verification cwd must be relative to the checkout')
  }
  if (cwd.split(/[\\/]+/).some((part) => part === '..')) {
    throw new Error('Verification cwd cannot traverse outside the checkout')
  }
  const root = resolve(repoPath)
  const target = resolve(root, cwd)
  const rel = relative(root, target)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Verification cwd must stay inside the checkout')
  }
  return cwd
}

/** Files an agent may link for review (reports, screenshots, videos, logs). Never scripts, apps or other executables. */
const VIEWABLE = new Set(['.html', '.htm', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.webm', '.mp4', '.mov', '.pdf', '.txt', '.md', '.log', '.json'])

const inside = (root: string, target: string) => {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

function validVerificationEnv(env: unknown, checkId: string): Record<string, string> {
  if (!isRecord(env)) throw new Error(`Invalid env for verification check "${checkId}"`)
  const entries = Object.entries(env)
  if (entries.length > 100) throw new Error(`Too many env overrides for verification check "${checkId}"`)
  const normalized: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (key.length > MAX_ENV_KEY || !ENV_NAME.test(key)) {
      throw new Error(`Invalid environment variable name "${key}" for verification check "${checkId}"`)
    }
    if (GIT_MOUNT_OVERRIDES.has(key.toUpperCase())) {
      throw new Error(`Verification check "${checkId}" may not override ${key.toUpperCase()}`)
    }
    if (typeof value !== 'string' || value.length > MAX_ENV_VALUE || hasNullByte(value)) {
      throw new Error(`Invalid value for environment variable "${key}" in verification check "${checkId}"`)
    }
    normalized[key] = value
  }
  return normalized
}

function validVerificationCheck(check: unknown, repoPath: string, ids: Set<string>): VerificationCheck {
  if (!isRecord(check)) throw new Error('Invalid verification check')
  // `preflight` is optional for backward compatibility; every other field remains required.
  if (!REQUIRED_CHECK_FIELDS.every((field) => Object.hasOwn(check, field))
    || !Object.keys(check).every((field) => (CHECK_FIELDS as readonly string[]).includes(field))) {
    throw new Error('Invalid verification check')
  }
  if (typeof check.id !== 'string' || !check.id.trim() || check.id.length > MAX_CHECK_ID || hasNullByte(check.id)) {
    throw new Error('Verification check id cannot be empty')
  }
  const id = check.id.trim()
  if (ids.has(id)) throw new Error(`Duplicate verification check id "${id}"`)
  ids.add(id)
  if (typeof check.name !== 'string' || !check.name.trim() || check.name.length > MAX_CHECK_NAME || hasNullByte(check.name)) {
    throw new Error(`Verification check "${id}" needs a name`)
  }
  const args = check.args
  if (!Array.isArray(args) || args.length > MAX_VERIFICATION_CHECKS
    || args.some((arg) => typeof arg !== 'string' || arg.length > MAX_COMMAND || hasNullByte(arg))) {
    throw new Error(`Verification check "${id}" args must be an array of strings`)
  }
  if (typeof check.required !== 'boolean') throw new Error(`Verification check "${id}" required must be a boolean`)
  if (check.preflight !== undefined && typeof check.preflight !== 'boolean') {
    throw new Error(`Verification check "${id}" preflight must be a boolean`)
  }
  if (check.suggestedAction !== undefined) {
    if (typeof check.suggestedAction !== 'string' || check.suggestedAction.length > MAX_SUGGESTED_ACTION || hasNullByte(check.suggestedAction)) {
      throw new Error(`Verification check "${id}" suggestedAction is invalid`)
    }
  }
  if (!Number.isInteger(check.timeoutSeconds) || (check.timeoutSeconds as number) < 1
    || (check.timeoutSeconds as number) > MAX_TIMEOUT_SECONDS) {
    throw new Error(`Verification check "${id}" timeoutSeconds must be an integer from 1 to ${MAX_TIMEOUT_SECONDS}`)
  }
  return {
    id,
    name: check.name.trim(),
    cmd: validVerificationCommand(check.cmd),
    args: [...args],
    cwd: validVerificationCwd(check.cwd, repoPath),
    env: validVerificationEnv(check.env, id),
    required: check.required,
    preflight: check.preflight === true,
    ...(check.suggestedAction !== undefined ? { suggestedAction: check.suggestedAction.trim() } : {}),
    timeoutSeconds: check.timeoutSeconds as number
  }
}

/** The only trusted verification command source: a complete config supplied by an explicit user action. */
export function validVerificationConfig(config: unknown, repoPath: string): BoardVerificationConfig {
  if (!isRecord(config) || !hasExactFields(config, ['verification_required', 'verification_checks'])) {
    throw new Error('Invalid verification config')
  }
  if (config.verification_required !== 0 && config.verification_required !== 1) {
    throw new Error('verification_required must be 0 or 1')
  }
  if (!Array.isArray(config.verification_checks) || config.verification_checks.length > MAX_VERIFICATION_CHECKS) {
    throw new Error(`verification_checks must be an array of at most ${MAX_VERIFICATION_CHECKS} checks`)
  }
  const ids = new Set<string>()
  const checks = config.verification_checks.map((check) => validVerificationCheck(check, repoPath, ids))
  return { verification_required: config.verification_required, verification_checks: checks }
}

/** Canonical board-script config. Legacy field names are accepted so existing callers can migrate without a flag day. */
export function validScriptConfig(config: unknown, repoPath: string): BoardScriptConfig {
  if (!isRecord(config)) throw new Error('Invalid script config')
  const allowed = ['scripts_required', 'verification_required', 'scripts', 'verification_checks']
  if (!Object.keys(config).every((key) => allowed.includes(key))) throw new Error('Invalid script config')
  const required = config.scripts_required ?? config.verification_required
  const list = config.scripts ?? config.verification_checks
  if (required !== 0 && required !== 1) throw new Error('scripts_required must be 0 or 1')
  if (!Array.isArray(list) || list.length > MAX_VERIFICATION_CHECKS) {
    throw new Error(`scripts must be an array of at most ${MAX_VERIFICATION_CHECKS} scripts`)
  }
  const ids = new Set<string>()
  const scripts = list.map((script) => validVerificationCheck(script, repoPath, ids)) as BoardScript[]
  return { scripts_required: required, scripts }
}

/** A script column's explicit subset must reference known, non-preflight board scripts. */
function validColumnScript(script: unknown, boardScripts: BoardScript[]): ColumnScript | null {
  if (script === null) return null
  if (!isRecord(script)) throw new Error('Invalid script routes')
  const allowed = ['scriptIds', 'onSuccess', 'onFailure']
  if (!Object.keys(script).every((key) => allowed.includes(key))) throw new Error('Invalid script routes')
  const route = (x: unknown) => x === null || (Number.isSafeInteger(x) && (x as number) > 0)
  if (!route(script.onSuccess) || !route(script.onFailure)) throw new Error('Invalid script routes')
  let scriptIds: string[] | undefined
  if (script.scriptIds !== undefined) {
    if (!Array.isArray(script.scriptIds) || script.scriptIds.length > MAX_VERIFICATION_CHECKS) {
      throw new Error('scriptIds must be an array of script ids')
    }
    const ids = new Set<string>()
    for (const id of script.scriptIds) {
      if (typeof id !== 'string' || !id.trim() || hasNullByte(id)) throw new Error('Invalid script id')
      if (ids.has(id)) throw new Error(`Duplicate script id "${id}"`)
      ids.add(id)
      const match = boardScripts.find((item) => item.id === id)
      if (!match) throw new Error(`Script "${id}" is not configured for this board`)
      if (isPreflightCheck(match)) throw new Error(`Script "${id}" is a preflight and cannot be selected as column work`)
    }
    scriptIds = [...ids]
  }
  return {
    ...(scriptIds !== undefined ? { scriptIds } : {}),
    onSuccess: script.onSuccess as number | null,
    onFailure: script.onFailure as number | null
  }
}

/** Reject a board update that would silently turn a column's explicit subset into "run every script". */
function assertScriptReferences(boardId: number, db: Db, next: BoardScriptConfig) {
  const { columns } = db.getBoard(boardId)
  const byId = new Map(next.scripts.map((script) => [script.id, script]))
  for (const column of columns) {
    const script = (column.script ?? column.verify) as ColumnScript | null
    if (!script?.scriptIds) continue
    for (const id of script.scriptIds) {
      const match = byId.get(id)
      if (!match) throw new Error(`Column "${column.name}" uses script "${id}"; update or remove that column selection first`)
      if (isPreflightCheck(match)) throw new Error(`Column "${column.name}" uses script "${id}", which cannot become a preflight while selected`)
    }
  }
}

/**
 * Everything the renderer can call. Each key becomes an IPC channel (see index.ts).
 * Methods starting with "list" or "get" are reads; every other call tells the renderer to refetch.
 */
function validateHarnessName(raw: string, existing: Harness[], excludeId?: string): string {
  const name = raw.trim()
  if (!name) throw new Error('Name cannot be empty')
  if (name.length > 40) throw new Error('Name must be 40 characters or fewer')
  const lower = name.toLowerCase()
  const collision = existing.find((h) => h.id !== excludeId && h.name.toLowerCase() === lower)
  if (collision) throw new Error(`A harness named "${collision.name}" already exists`)
  return name
}

export function createApi(d: ApiDeps) {
  /** A planning (`epic-<id>`) or review-guide (`guide-<card>`) checkout whose session is still going. */
  const sessionDirInUse = (dir: string) => {
    const m = /^(epic|guide)-(\d+)$/.exec(basename(dir))
    if (!m) return false
    const b = m[1] === 'epic' && d.breakdowns.get(Number(m[2]))
    return b ? b.running || !!b.question : m[1] === 'guide' && !!d.reviewGuides?.isRunning(Number(m[2]))
  }
  let harnessCache: HarnessInfo[] | null = null
  let cachedHarnessesVersion = -1
  const { resolveBin } = d
  const verificationSnapshot = (taskId: number) =>
    d.verification ? d.verification(taskId) : evaluateTaskVerification({ db: d.db, git: d.git }, taskId)

  /**
   * Keep the epic's combined card covering every card: extend the open one (it combines again), or create one when
   * `create` is set and the epic has several cards. A card that builds on the combined card can't also feed it.
   */
  const includeInCombined = (epicId: number, create: boolean) => {
    const { columns, tasks } = d.db.getBoard(d.db.getEpic(epicId)!.board_id)
    const cards = tasks.filter((t) => t.epic_id === epicId)
    const done = new Set(columns.filter((c) => c.is_done).map((c) => c.id))
    const open = cards.filter((t) => t.uses_epic_context && !t.archived_at && !done.has(t.column_id)).sort((a, b) => b.id - a.id)[0]
    if (open && !cards.some((t) => t.blocked_by.includes(open.id))) {
      const missing = cards.filter((t) => !t.uses_epic_context && !open.blocked_by.includes(t.id)).map((t) => t.id)
      if (!missing.length) return
      d.db.setBlockers(open.id, [...open.blocked_by, ...missing])
      d.db.setTaskState(open.id, { merge_base: null, auto_start: 0 })
      d.runner.onEnter(open.id)
    } else if (create && cards.length > 1) api.createEpicContextTask(epicId)
  }

  const requireAttachments = () => {
    if (!d.attachments) throw new Error('Attachments are not configured')
    return d.attachments
  }
  async function pickAttachmentsInto(target: AttachmentTarget, scope: AttachmentScope): Promise<Attachment[]> {
    const store = requireAttachments()
    if (!d.pickAttachments) throw new Error('File picker is not configured')
    if (target.kind === 'task') d.db.getTask(target.id)
    else if (!d.db.getEpic(target.id)) throw new Error(`Epic ${target.id} not found`)
    const paths = await d.pickAttachments()
    return paths.map((p) => store.saveFromPath(target, scope, p))
  }

  /** Renderer input is untrusted: check the whole trigger, and only an explicit 'full' may run unrestricted. */
  const validTrigger = (t: Trigger | null): Trigger | null => {
    if (t === null) return t
    const valid = validateTriggerShape(t, {
      isHarness: (id) => d.harnesses.some((h) => h.id === id),
      maxConcurrency: d.db.getSettings().maxConcurrency
    })
    return canonicalTrigger(valid)
  }

  const validColumnVerification = (v: ColumnVerification | null): ColumnVerification | null => {
    if (v === null) return null
    if (!isRecord(v) || !hasExactFields(v, ['onSuccess', 'onFailure'])) throw new Error('Invalid verification routes')
    const route = (x: unknown) => x === null || (Number.isSafeInteger(x) && (x as number) > 0)
    if (!route(v.onSuccess) || !route(v.onFailure)) throw new Error('Invalid verification routes')
    return { onSuccess: v.onSuccess as number | null, onFailure: v.onFailure as number | null }
  }

  /** A branch the user may pick for a card that has none yet: a valid, free local branch name. */
  const validateNewBranch = async (repo: string, raw: string) => {
    const name = raw.trim()
    if (!name) throw new Error('Branch name cannot be empty')
    if (name.startsWith('-')) throw new Error('Branch name cannot start with "-"')
    if (!(await d.git.isValidBranchName(repo, name))) throw new Error(`"${name}" is not a valid branch name`)
    if (await d.git.branchTaken(repo, name)) throw new Error(`Branch "${name}" already exists. Pick another name.`)
    return name
  }

  const requireBrowsers = () => {
    if (!d.browsers) throw new Error('The card browser is unavailable')
    return d.browsers
  }
  const requireInput = () => {
    if (!d.browserInput) throw new Error('The card browser is unavailable')
    return d.browserInput
  }

  const api = {
    getBrowserState(taskId: number) {
      d.db.getTask(taskId)
      return requireBrowsers().getState(taskId)
    },
    browserNewTab: (taskId: number, url?: string) => requireBrowsers().newTab(taskId, url),
    browserCloseTab(tabId: number) {
      const browsers = requireBrowsers()
      browsers.view(tabId) // Require a live tab, as the other tab actions do.
      browsers.closeTab(tabId)
    },
    browserSelectTab: (tabId: number) => requireBrowsers().selectTab(tabId),
    browserNavigate: (tabId: number, url: string) => requireBrowsers().navigate(tabId, url),
    browserBack: (tabId: number) => requireBrowsers().back(tabId),
    browserForward: (tabId: number) => requireBrowsers().forward(tabId),
    browserReload: (tabId: number) => requireBrowsers().reload(tabId),
    browserClick: (tabId: number, x: number, y: number) => requireInput().click(tabId, x, y),
    browserType: (tabId: number, text: string) => requireInput().type(tabId, text),
    browserKey: (tabId: number, key: string) => requireInput().key(tabId, key),
    browserScroll: (tabId: number, x: number, y: number, deltaX: number, deltaY: number) =>
      requireInput().scroll(tabId, x, y, deltaX, deltaY),
    // analytics (read-only: the get prefix keeps these from pushing a renderer-wide changed event)
    getGlobalAnalytics: (query: AnalyticsQuery = {}) => d.db.getAnalytics('global', null, query),
    getBoardAnalytics: (boardId: number, query: AnalyticsQuery = {}) => d.db.getAnalytics('board', boardId, query),
    getTicketAnalytics: (taskId: number, query: AnalyticsQuery = {}) => d.db.getAnalytics('ticket', taskId, query),
    getChatAnalytics: (taskId: number, query: AnalyticsQuery = {}) => d.db.getAnalytics('chat', taskId, query),
    getPricingCatalog: () => d.pricing?.snapshot() ?? null,
    refreshPricingCatalog: () => d.pricing?.refresh() ?? null,
    refreshPricingIfStale: () => d.pricing?.refreshIfStale() ?? null,
    getProviderBillingStatus: () => d.billing?.status() ?? null,
    refreshProviderBilling: () => d.billing?.refresh() ?? null,
    // provider limits: `get` reads the in-memory snapshot, `refresh` asks every harness (each independently)
    getLimits: () => d.limits.snapshot(),
    refreshLimits: () => d.limits.refreshAll(),
    // boards
    listBoards: () => d.db.listBoards(),
    getBoard: (id: number) => d.db.getBoard(id),
    listPrs: (boardId: number, opts?: { includeClosed?: boolean }) =>
      d.prs.list(d.db.getBoard(boardId).board.repo_path, opts),
    getPrContext: (boardId: number, number: number) => d.prs.getPrContext(boardId, number),
    getPrDetails: (taskId: number) => d.prs.getPrDetails(taskId),
    async openPrSession(boardId: number, number: number, harness: string, model: string, effort?: string) {
      if (!d.harnesses.some((h) => h.id === harness)) throw new Error(`Unknown harness "${harness}"`)
      if (effort !== undefined && !isEffort(effort)) throw new Error(`Invalid effort "${effort}"`)
      const res = await d.prs.getPrContext(boardId, number)
      if (!res.reused) {
        d.db.updateTask(res.task.id, { harness, model: model || null, effort: effort || null })
        d.runner.startAdhoc(res.task.id)
      }
      return { task: d.db.getTask(res.task.id), reused: res.reused }
    },
    startReviewGuide: (boardId: number, number: number, opts: ReviewGuideOptions) => {
      if (!d.reviewGuides) throw new Error('Review guides are not configured')
      return d.reviewGuides.start(boardId, number, opts)
    },
    addPrCommentDraft(taskId: number, input: AddPrCommentInput): PrCommentDraft {
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      if (task.pr_number == null) throw new Error(`Task ${taskId} is not linked to a PR`)
      const body = input.body.trim()
      if (!body) throw new Error('PR comment body cannot be empty')
      if (input.kind !== 'general' && input.kind !== 'inline') {
        throw new Error(`Invalid PR comment kind "${String(input.kind)}"`)
      }
      let path: string | undefined
      let line: number | undefined
      let side: 'LEFT' | 'RIGHT' | undefined
      if (input.kind === 'inline') {
        path = typeof input.path === 'string' ? normalizeGuidePath(input.path) : ''
        line = typeof input.line === 'number' && Number.isInteger(input.line) && input.line > 0 ? input.line : undefined
        if (!path || line === undefined) throw new Error('Inline PR comment requires path and positive line number')
        side = input.side === 'LEFT' ? 'LEFT' : 'RIGHT'
      }
      const status = input.status === 'draft' ? 'draft' : 'approved'
      const draft: PrCommentDraft = {
        id: randomUUID(),
        kind: input.kind,
        ...(path !== undefined ? { path } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(side !== undefined ? { side } : {}),
        body,
        status
      }
      const next = [...(task.pr_comment_drafts ?? []), draft]
      d.db.setPrCommentDrafts(taskId, next)
      return draft
    },
    updatePrCommentDraft(
      taskId: number,
      draftId: string,
      patch: { body?: string; status?: import('../shared/types').PrCommentDraftStatus }
    ) {
      return d.db.updatePrCommentDraft(taskId, draftId, patch)
    },
    async postPrComment(taskId: number, draftId: string): Promise<void> {
      if (!d.prs) throw new Error('PRs not configured')
      await d.prs.postTaskComment(taskId, draftId)
    },
    async postAllPrComments(taskId: number): Promise<void> {
      if (!d.prs) throw new Error('PRs not configured')
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      const approved = (task.pr_comment_drafts ?? []).filter((draft) => draft.status === 'approved')
      for (const draft of approved) {
        await d.prs.postTaskComment(taskId, draft.id)
      }
    },
    async submitPrReview(taskId: number, input: SubmitPrReviewInput) {
      if (!d.prs) throw new Error('PRs not configured')
      return d.prs.submitTaskReview(taskId, input)
    },
    async newBoard(): Promise<number | null> {
      const dir = await d.pickDirectory()
      if (!dir) return null
      const root = await d.git.root(dir)
      if (!root) throw new Error(`${dir} is not inside a git repository`)
      return d.db.createBoard(basename(root), root, await d.git.defaultBranch(root), d.harnesses[0]?.id ?? '')
    },
    listBranches: (id: number) => d.git.branches(d.db.getBoard(id).board.repo_path),
    renameBoard: (id: number, name: string) => d.db.renameBoard(id, name.trim() || 'Untitled'),
    async updateBaseBranch(id: number, branch: string) {
      const name = String(branch).trim()
      await d.git.assertBranch(d.db.getBoard(id).board.repo_path, name) // passed to git later: must be a real branch
      d.db.updateBoardBase(id, name)
    },
    /** Explicit user-only mutation: agent text, artifacts and transcripts may never become trusted commands. */
    updateBoardVerification(boardId: number, config: BoardVerificationConfig): BoardVerificationConfig {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      const { board } = d.db.getBoard(boardId)
      const valid = validVerificationConfig(config, board.repo_path)
      assertScriptReferences(boardId, d.db, { scripts_required: valid.verification_required, scripts: valid.verification_checks })
      d.db.setVerificationConfig(boardId, valid)
      return d.db.getVerificationConfig(boardId)
    },
    /** Canonical script mutation. Same trusted-user-only path as updateBoardVerification. */
    updateBoardScripts(boardId: number, config: BoardScriptConfig): BoardScriptConfig {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      const { board } = d.db.getBoard(boardId)
      const valid = validScriptConfig(config, board.repo_path)
      assertScriptReferences(boardId, d.db, valid)
      d.db.setScriptConfig(boardId, valid)
      return d.db.getScriptConfig(boardId)
    },
    updateBoardScriptConfig(boardId: number, config: BoardScriptConfig): BoardScriptConfig {
      return api.updateBoardScripts(boardId, config)
    },
    getBoardScripts(boardId: number): BoardScriptConfig {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      return d.db.getScriptConfig(boardId)
    },
    /** Removes the board's worktree folders too (leftover work is committed; branches stay in the repo). */
    async deleteBoard(id: number) {
      const { tasks, epics } = d.db.getBoard(id)
      d.runner.pause() // don't start a queued task on the board that is being torn down
      try {
        epics.forEach((e) => d.breakdowns.stop(e.id))
        tasks.forEach((t) => { d.runner.forget(t.id); d.reviewGuides?.forget(t.id) }) // detach + kill every session before any row is deleted
        await Promise.all(tasks.map((t) => d.runner.waitForIdle(t.id))) // bounded: a stuck harness can't hang the delete
        await Promise.all(tasks.map((t) => d.finisher.cleanup(t.id).catch(() => {}))) // best-effort; refuses fast if still active
        await Promise.all(epics.map((e) => d.finisher.removeEpicWorktree(e.id).catch(() => {}))) // combined epic worktrees
        tasks.forEach((t) => d.attachments?.removeTaskFiles(t.id))
        epics.forEach((e) => d.attachments?.removeEpicFiles(e.id))
        await Promise.all(tasks.map((t) => d.browsers?.destroy(t.id)))
        d.db.deleteBoard(id)
      } finally {
        d.runner.resume()
      }
      d.runner.pump()
    },

    // workflows
    createWorkflow(boardId: number, name: string, entryColumn: { name: string }): Workflow {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      d.db.getBoard(boardId) // board must exist
      return d.db.createWorkflow(boardId, name, entryColumn?.name ?? name)
    },
    /**
     * Add a built-in workflow template's stages as a new workflow. With `agentsMd`, also add a card that merges the
     * template's AGENTS.md section into the repository, run by that harness and model: in the board's Ad-hoc ⚡ column
     * (it starts right away), or in Backlog when the board has none.
     */
    createWorkflowFromTemplate(boardId: number, templateId: string, name: string, agentsMd: { harness: string; model: string; effort?: string } | null) {
      const template = workflowTemplate(templateId)
      if (!template) throw new Error(`Unknown workflow template "${templateId}"`)
      const isHarness = (id: string) => d.harnesses.some((h) => h.id === id)
      if (agentsMd && !isHarness(agentsMd.harness)) throw new Error(`Unknown harness "${agentsMd.harness}"`)
      if (agentsMd?.effort !== undefined && !isEffort(agentsMd.effort)) throw new Error(`Invalid effort "${agentsMd.effort}"`)
      const { columns } = d.db.getBoard(boardId)
      // Everything that can fail is checked before the workflow is written, so a refusal leaves the board unchanged.
      const target = agentsMd ? columns.find(isVerifyColumn) ?? columns.find((c) => c.shared_role === 'backlog') : undefined
      if (agentsMd && !target) throw new Error('The board has no Ad-hoc or Backlog column for the AGENTS.md card')
      const boardHarness = columns.find((c) => c.trigger)?.trigger?.harness
      const harness = boardHarness && isHarness(boardHarness) ? boardHarness : d.harnesses[0]?.id
      if (!harness) throw new Error('No agent harness is available for the workflow\'s stages')
      const maxConcurrency = d.db.getSettings().maxConcurrency
      const index = (key?: string) => key === undefined ? null : key === 'done' ? 'done' as const : template.stages.findIndex((s) => s.key === key)
      const stages = template.stages.map((st) => {
        if (!st.agent) return { name: st.name, role: st.role, trigger: null, onSuccess: null, onFailure: null }
        const runners = st.agent.runners.map((r) => ({ harness, model: '', prompt: r.prompt })) // '' = the harness's default model
        const trigger = { ...runners[0], permission: st.agent.permission, ...(runners.length > 1 ? { runners } : {}) }
        // The same checks as a column edit: known harness, and a parallel group that fits the concurrency setting.
        validateTriggerShape({ ...trigger, onSuccess: null, onFailure: null }, { isHarness, maxConcurrency })
        return { name: st.name, role: st.role, trigger, onSuccess: index(st.agent.onSuccess), onFailure: index(st.agent.onFailure) }
      })
      const workflow = d.db.createWorkflowWithStages(boardId, name, stages)
      let agentsMdTask: number | null = null
      if (agentsMd && target) {
        agentsMdTask = d.db.createTask(boardId, target.id, agentsMdTaskTitle(template, workflow.name), setupTaskDescription(template, workflow.name))
        d.db.updateTask(agentsMdTask, { harness: agentsMd.harness, model: agentsMd.model.trim() || null, effort: agentsMd.effort || null })
        d.db.setGuidance(workflow.id, agentsMdTask)
        d.runner.onEnter(agentsMdTask)
      }
      return { workflow, agentsMdTask }
    },
    updateWorkflow(id: number, patch: { name?: string; entry_column_id?: number }) {
      if (patch.name !== undefined && !patch.name.trim()) throw new Error('A workflow needs a name')
      d.db.updateWorkflow(id, patch)
    },
    deleteWorkflow: (id: number) => d.db.deleteWorkflow(id),

    // columns
    addColumn: (boardId: number, name: string, workflowId?: number | null) =>
      d.db.addColumn(boardId, name.trim() || 'New column', workflowId),
    duplicateColumn: (id: number) => d.db.duplicateColumn(id),
    updateColumn(id: number, patch: Partial<Pick<Column, 'name' | 'is_done' | 'finish_on_enter' | 'trigger' | 'script' | 'verify' | 'review_role' | 'build_role'>>) {
      if (patch.review_role !== undefined && patch.review_role !== null && patch.review_role !== 'review' && patch.review_role !== 'pr-review') {
        throw new Error('Invalid review role')
      }
      if (patch.build_role != null && patch.build_role !== 'build') throw new Error('Invalid build role')
      const valid = patch.trigger !== undefined ? validTrigger(patch.trigger) : undefined
      if (patch.trigger !== undefined) patch = { ...patch, trigger: valid ?? null }
      const current = d.db.getColumn(id)
      if (!current) throw new Error(`Column ${id} not found`)
      const boardScripts = d.db.getBoard(current.board_id).board.scripts ?? []
      let script: ColumnScript | null | undefined
      if (patch.script !== undefined) script = validColumnScript(patch.script, boardScripts)
      else if (patch.verify !== undefined) {
        const verify = validColumnVerification(patch.verify)
        script = verify ? { onSuccess: verify.onSuccess, onFailure: verify.onFailure } : null
      }
      const nextScript = script !== undefined ? script : (current.script ?? current.verify)
      const trigger = patch.trigger !== undefined ? patch.trigger : current.trigger
      const finishOnEnter = patch.finish_on_enter !== undefined ? (patch.finish_on_enter ? 1 : 0) : current.finish_on_enter
      if (trigger && nextScript) throw new Error('A column cannot both run an agent and a script (verification)')
      if (nextScript && finishOnEnter) throw new Error('A script (verification) column cannot finish cards on entry')
      if (nextScript) {
        for (const route of [nextScript.onSuccess, nextScript.onFailure]) {
          if (route !== null && d.db.getColumn(route)?.board_id !== current.board_id) {
            throw new Error(`Script (verification) route ${route} is not a column on this board`)
          }
        }
      }
      const nextPatch = script === undefined
        ? patch
        : { ...patch, script, verify: script ? { onSuccess: script.onSuccess, onFailure: script.onFailure } : null }
      d.db.updateColumn(id, nextPatch)
      d.runner.pump() // marking a column done can unblock tasks
    },
    deleteColumn: (id: number) => d.db.deleteColumn(id),
    moveColumn: (id: number, toIndex: number) => d.db.moveColumn(id, toIndex),

    // tasks
    /**
     * Two shapes are supported:
     *  - createTask(boardId, columnId, title, description?, epicId?) — the low-level per-column call;
     *  - createTask(boardId, title, description?, epicId?, workflowId?) — creates in the workflow's entry
     *    column, or in shared Backlog when no workflow is chosen.
     */
    createTask(
      boardId: number,
      columnIdOrTitle: number | string,
      titleOrDescription = '',
      descriptionOrEpicId: string | number | null = '',
      epicIdOrWorkflowId: number | null = null
    ) {
      const byColumn = typeof columnIdOrTitle === 'number'
      const title = byColumn ? titleOrDescription : columnIdOrTitle
      const description = byColumn ? (typeof descriptionOrEpicId === 'string' ? descriptionOrEpicId : '') : titleOrDescription
      const epicId = byColumn ? epicIdOrWorkflowId : (typeof descriptionOrEpicId === 'number' ? descriptionOrEpicId : null)
      const workflowId = byColumn ? null : epicIdOrWorkflowId
      const epic = epicId ? d.db.getEpic(epicId) : undefined // ignore a stale/foreign epic rather than half-create the task
      let columnId: number
      if (byColumn) columnId = columnIdOrTitle
      else if (workflowId !== null) {
        const workflow = d.db.getWorkflow(workflowId)
        if (!workflow || workflow.board_id !== boardId) throw new Error('Workflow is not on this board')
        columnId = workflow.entry_column_id
      } else {
        const { columns } = d.db.getBoard(boardId)
        const backlog = columns.find((c) => c.shared_role === 'backlog')
        if (!backlog) throw new Error('The board has no shared Backlog column')
        columnId = backlog.id
      }
      const id = d.db.createTask(boardId, columnId, title.trim() || 'Untitled', description, byColumn ? undefined : workflowId ?? undefined)
      if (epic?.board_id === boardId) {
        d.db.updateTask(id, { epic_id: epic.id })
        includeInCombined(epic.id, false)
      }
      d.runner.onEnter(id)
      return id
    },
    async updateTask(id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null; effort?: string | null; branch?: string }) {
      if (patch.harness != null && !d.harnesses.some((h) => h.id === patch.harness)) throw new Error(`Unknown harness "${patch.harness}"`)
      if (patch.effort != null && !isEffort(patch.effort)) throw new Error(`Invalid effort "${patch.effort}"`)
      if (patch.branch !== undefined) {
        const task = d.db.getTask(id)
        if (task.branch !== null) throw new Error('This card already has a branch; existing branches are never renamed.')
        const { board } = d.db.getBoard(task.board_id)
        patch = { ...patch, branch: await validateNewBranch(board.repo_path, patch.branch) }
      }
      d.db.updateTask(id, patch)
      if (patch.epic_id && !d.db.getTask(id).uses_epic_context) includeInCombined(patch.epic_id, false)
    },
    setBlockers(id: number, blockerIds: number[]) {
      d.db.setBlockers(id, blockerIds)
      d.runner.pump() // may have unblocked it
    },
    /** Removes the task's worktree too (leftover work is committed; the branch stays in the repo). */
    async deleteTask(id: number) {
      d.runner.forget(id) // detach + kill before anything is cascade-deleted
      d.reviewGuides?.forget(id)
      await d.runner.waitForIdle(id) // wait for the process to actually exit (bounded), not just activeWaitMs
      await d.finisher.cleanup(id).catch(() => {}) // best-effort; a missing/broken worktree mustn't block deleting
      d.attachments?.removeTaskFiles(id)
      await d.browsers?.destroy(id)
      d.db.deleteTask(id)
      d.runner.pump() // its dependents may be unblocked now
    },
    moveTask(id: number, columnId: number, index: number, workflowId?: number | null) {
      const from = d.db.moveTask(id, columnId, index, workflowId)
      if (from !== columnId) {
        // You moved it yourself: no auto-start, and a stale environment block no longer applies here.
        d.db.setTaskState(id, { auto_start: 0, failure_bounces: 0, blocker: null })
        d.runner.onEnter(id)
      }
    },
    retryTask: (id: number) => d.runner.retry(id),
    /** Explicitly resume a paused environment-blocked card: rerun preflight, then continue the step. */
    resumeBlockedTask: (id: number) => d.runner.resumeBlocked(id),
    /**
     * The user opened the card: only a finished card stops asking for attention. A card that needs an answer,
     * that failed, or that is blocked keeps its mark until it is answered, run again, or dismissed.
     */
    seenTask(id: number) {
      if (d.db.getTask(id).attention === 'done') d.db.setTaskState(id, { attention: null })
    },
    /** The user dismissed the card from the Overview: it stops asking for attention, whatever it needs. */
    dismissTask(id: number) {
      if (d.db.getTask(id).attention) d.db.setTaskState(id, { attention: null })
    },
    /** Archive a done column's cards; any worktree they still have is removed in the background. */
    async archiveDone(columnId: number) {
      const ids = d.db.archiveDoneIds(columnId)
      d.finisher.removeDone().catch((e) => console.error('worktree cleanup failed', e))
      await Promise.all(ids.map((id) => d.browsers?.destroy(id, { allowRestore: true })))
      return ids.length
    },
    answerQuestion(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Answer is empty')
      d.runner.answer(id, text.trim(), attachmentIds)
    },
    /** A fresh session on the card with the user's instruction (any column; the card stays where it is). */
    newTaskSession(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Write an instruction for the new session')
      d.runner.newSession(id, text.trim(), attachmentIds)
    },
    followUpTask(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Follow-up message is empty')
      d.runner.followUp(id, text.trim(), attachmentIds)
    },
    // attachments
    listTaskAttachments: (taskId: number) => requireAttachments().listTask(taskId),
    listEpicAttachments: (epicId: number) => requireAttachments().listEpic(epicId),
    pickTaskAttachments: (taskId: number) => pickAttachmentsInto({ kind: 'task', id: taskId }, 'task'),
    pickEpicAttachments: (epicId: number) => pickAttachmentsInto({ kind: 'epic', id: epicId }, 'epic'),
    addTaskAttachment: (taskId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind: 'task', id: taskId }, 'task', file),
    addEpicAttachment: (epicId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind: 'epic', id: epicId }, 'epic', file),
    pickStagedAttachments: (kind: 'task' | 'epic', targetId: number) =>
      pickAttachmentsInto({ kind, id: targetId }, 'staged'),
    stageAttachment: (kind: 'task' | 'epic', targetId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind, id: targetId }, 'staged', file),
    deleteAttachment: (id: number) => requireAttachments().remove(id),
    getAttachmentPreview: (id: number) => requireAttachments().getPreviewDataUrl(id),
    openAttachment: (id: number) => d.openPath(requireAttachments().getFilePath(id)),
    listArtifacts: (taskId: number) => d.db.listArtifacts(taskId),
    stopTask: (id: number) => d.runner.stop(id),
    listRuns: (taskId: number) => d.db.listRuns(taskId),
    getRunEvents: (runId: number) => d.db.runEvents(runId),
    /** Run the board's trusted checks now, in the task's existing worktree, without changing its stage or routing. */
    runTaskVerification(taskId: number) {
      const task = d.db.getTask(taskId)
      if (!d.verifier) throw new Error('Verification is not configured')
      return d.verifier.run(task.id)
    },
    /** Persisted verification evidence and overrides evaluated against the task's live revision and worktree. */
    getTaskVerification: (taskId: number): Promise<TaskVerification> => verificationSnapshot(taskId),
    getVerificationOutput: (outputRef: string) => d.db.getVerificationOutput(outputRef),
    /**
     * Record a human waiver for the task's current clean revision. It never changes a check run or outcome; it is
     * separate, attributed metadata that only a manual finish may use.
     */
    async overrideTaskVerification(taskId: number, reason: string): Promise<TaskVerificationOverride> {
      if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new Error('Invalid task id')
      if (typeof reason !== 'string') throw new Error('A reason is required to override verification')
      const trimmed = reason.trim()
      if (!trimmed) throw new Error('A reason is required to override verification')
      if (trimmed.length > MAX_OVERRIDE_REASON) throw new Error('The verification override reason is too long')
      if (trimmed.includes('\u0000')) throw new Error('The verification override reason cannot contain a null byte')
      const task = d.db.getTask(taskId)
      if (!task.branch) throw new Error('This task has no branch yet, so there is no revision to override.')
      const status = await verificationSnapshot(taskId)
      if (!status.currentSha) throw new Error('This task has no current revision to override.')
      if (status.isDirty) {
        throw new Error('Commit or discard the uncommitted changes in this task\'s worktree before overriding verification.')
      }
      return d.db.saveTaskVerificationOverride({
        task_id: task.id,
        actor: humanActor(),
        reason: trimmed,
        commit_sha: status.currentSha,
        created_at: new Date().toISOString()
      })
    },
    /** Remove every task-level override for the task. Recorded check runs stay untouched. */
    clearTaskVerificationOverride(taskId: number) {
      if (!Number.isSafeInteger(taskId) || taskId <= 0) throw new Error('Invalid task id')
      d.db.clearTaskVerificationOverrides(taskId)
      return { ok: true }
    },
    finishTask(id: number) {
      if (d.db.getTask(id).status === 'blocked') {
        throw new Error('This card is environment-blocked. Resume it first; finishing cannot bypass the paused step.')
      }
      return d.finisher.finish(id)
    },
    /** The board's worktree folders and whose each is (board settings lists them). */
    listWorktrees: (boardId: number) => d.finisher.worktrees(boardId, sessionDirInUse),
    /** Delete one of the board's folders that nothing uses. */
    removeUnusedWorktree: (boardId: number, dir: string) => d.finisher.removeUnusedWorktree(boardId, dir, sessionDirInUse),
    /** Delete a card's worktree (leftover work is committed to its branch; the branch stays). */
    removeWorktree: (id: number) => d.finisher.cleanup(id),
    /** Delete the worktrees of the board's finished and archived cards and epics. */
    purgeWorktrees: (boardId: number) => d.finisher.removeDone(boardId),
    /** The task's changes: GitHub's PR diff for PR cards, otherwise the worktree vs the board's base branch. */
    async getChanges(id: number, ignoreWhitespace = false): Promise<string> {
      const opts = { ignoreWhitespace, maxChars: 1_000_000 }
      const t = d.db.getTask(id)
      const { board } = d.db.getBoard(t.board_id)
      if (t.pr_number != null) return d.prs.getPrDiff(board.repo_path, t.pr_number, opts.maxChars)
      let diff: string
      const from = t.epic_base_sha ?? t.merge_base
      if (t.worktree_path && existsSync(t.worktree_path)) {
        // The card's recorded baseline is the worktree as prepared for it (base plus blocker context). Diffing from a
        // recomputed merge-base would let blocker branches or newer base commits leak into the card's own Changes.
        diff = await d.git.diff(t.worktree_path, board.base_branch, from ? { ...opts, from } : opts)
      } else if (!t.branch) {
        return '(no branch yet)'
      } else {
        // Once the branch is merged, base...branch is empty: diff from the recorded baseline instead (legacy cards without
        // one keep the old moving-merge-base fallback).
        diff = from
          ? await d.git.diffRange(board.repo_path, from, t.branch, opts)
          : await d.git.diffBranch(board.repo_path, board.base_branch, t.branch, opts)
      }
      return diff
    },
    openPr(id: number) {
      const url = d.db.getTask(id).pr_url
      if (!url || !/^https:\/\//.test(url)) throw new Error('This task has no pull request')
      return d.openExternal(url)
    },
    /** Renderer input is untrusted: only http(s) URLs may reach shell.openExternal. */
    openExternal(url: string) {
      let protocol: string
      try {
        protocol = new URL(url).protocol
      } catch {
        throw new Error('Only http(s) links can be opened')
      }
      if (protocol !== 'http:' && protocol !== 'https:') throw new Error('Only http(s) links can be opened')
      return d.openExternal(url)
    },
    /**
     * Open a local file linked in a task's artifact or result (e.g. a browser test report). The link is agent text, so
     * untrusted: the file must exist, be a viewable type, and resolve (symlinks included) inside the board's checkout
     * or the task's worktree.
     */
    async openTaskFile(taskId: number, path: string) {
      if (!isAbsolute(path) || hasNullByte(path)) throw new Error('Only absolute file paths can be opened')
      const t = d.db.getTask(taskId)
      if (!VIEWABLE.has(extname(path).toLowerCase())) throw new Error(`${basename(path)} can't be opened from Baton: only reports, images, videos, PDFs and text files`)
      let real: string
      try { real = await realpath(path) } catch { throw new Error(`${path} doesn't exist`) }
      const roots = await Promise.all([d.db.getBoard(t.board_id).board.repo_path, t.worktree_path, d.attachments?.dirForTask(taskId)]
        .filter((r): r is string => Boolean(r))
        .map((r) => realpath(r).catch(() => null)))
      if (!roots.some((r) => r && inside(r, real))) throw new Error('Only files inside this board\'s repository, the task\'s worktree or its files folder can be opened')
      if (!VIEWABLE.has(extname(real).toLowerCase())) throw new Error(`${basename(real)} can't be opened from Baton`)
      if (!(await stat(real)).isFile()) throw new Error(`${path} is not a file`)
      return d.openPath(real)
    },
    openWorktree(taskId: number) {
      const p = d.db.getTask(taskId).worktree_path
      if (!p) throw new Error('This task has no worktree yet')
      return d.openPath(p)
    },

    // epics
    createEpic: (boardId: number, title: string, description = '', color = '#6366f1') =>
      d.db.createEpic(boardId, title.trim() || 'Untitled epic', description, color),
    updateEpic: (id: number, patch: { title?: string; description?: string; color?: string }) => d.db.updateEpic(id, patch),
    /** Open an epic's combined worktree (all finished task branches merged). */
    openEpicWorktree(epicId: number) {
      const p = d.db.getEpic(epicId)?.worktree_path
      if (!p) throw new Error('This epic has no combined worktree')
      return d.openPath(p)
    },
    removeEpicWorktree: (epicId: number) => d.finisher.removeEpicWorktree(epicId),
    listEpicDesignVersions: (epicId: number) => d.db.listEpicDesignVersions(epicId),
    getEpicDesignVersion: (epicId: number, version: number) => d.db.getEpicDesignVersion(epicId, version),
    saveEpicDesign: (epicId: number, content: string, changeNote = '') =>
      d.db.saveEpicDesign(epicId, { content, author: 'user', changeNote }),
    async deleteEpic(id: number) {
      d.breakdowns.stop(id)
      d.attachments?.removeEpicFiles(id)
      await d.finisher.removeEpicWorktree(id).catch(() => {}) // a missing/broken worktree mustn't block deleting
      d.db.deleteEpic(id)
    },
    /** The unified Overview: attention items, running/queued cards and active epics, plus every board's data. */
    listOverview: (): OverviewResponse => {
      // The DB assembles the cross-board candidates; the breakdown session lives in memory, so hand it the state
      // it needs to spot live epics, then merge an epic's question/error into its detail.
      const response = d.db.overview((epicId) => d.breakdowns.get(epicId))
      return {
        ...response,
        items: response.items.map((item) => item.kind !== 'epic' ? item : {
          ...item,
          detail: item.attention === 'question' ? item.breakdown.question
            : item.attention === 'failed' ? item.breakdown.error
              : item.detail
        })
      }
    },
    /**
     * The user opened or viewed the epic: only a finished epic stops asking for attention. An epic that needs an
     * answer or that failed keeps its mark until it is answered, run again, or dismissed.
     */
    seenEpic(id: number) {
      if (d.db.getEpic(id)?.attention === 'done') d.db.setEpicState(id, { attention: null })
    },
    /** The user dismissed the epic from the Overview: it stops asking for attention, whatever it needs. */
    dismissEpic(id: number) {
      if (d.db.getEpic(id)?.attention) d.db.setEpicState(id, { attention: null })
    },
    getBreakdown: (epicId: number) => d.breakdowns.get(epicId),
    listEpicSessions: (epicId: number) => d.db.listEpicSessions(epicId),
    getEpicSession(sessionId: number) {
      const session = d.db.getEpicSession(sessionId)
      if (!session) return undefined
      return {
        ...session,
        events: d.db.epicSessionEvents(sessionId),
        artifacts: d.db.epicSessionArtifacts(sessionId),
      }
    },
    startBreakdown: (epicId: number, harness: string, model: string, effort?: string) => d.breakdowns.start(epicId, harness, model, effort),
    startBrainstorm: (epicId: number, harness: string, model: string, effort?: string) => d.breakdowns.startBrainstorm(epicId, harness, model, effort),
    sendEpicChat: (epicId: number, harness: string, model: string, text: string, effort?: string) => d.breakdowns.chat(epicId, harness, model, text, effort),
    answerBreakdown(epicId: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Answer is empty')
      d.breakdowns.answer(epicId, text.trim(), attachmentIds)
    },
    listEpicArtifacts: (epicId: number) => d.db.listEpicArtifacts(epicId),
    saveEpicArtifact(epicId: number, name: string, content: string) {
      const n = name.trim()
      if (!n) throw new Error('Give the document a name')
      if (['tasks.json', 'epic.md', 'design.md'].includes(n)) throw new Error(`${n} is kept by the epic itself: edit it in its own section`)
      if (!d.db.getEpic(epicId)) throw new Error(`Epic ${epicId} not found`)
      d.db.saveEpicArtifact(epicId, n, content)
    },
    deleteEpicArtifact: (id: number) => d.db.deleteEpicArtifact(id),
    stopBreakdown: (epicId: number) => d.breakdowns.stop(epicId),
    discardDraft(epicId: number) {
      d.db.setEpicDraft(epicId, null)
      d.db.setEpicState(epicId, { attention: null })
    },
    createEpicContextTask(epicId: number) {
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      const { columns, tasks } = d.db.getBoard(epic.board_id)
      const backlog = columns.find((column) => column.shared_role === 'backlog')
      if (!backlog) throw new Error('The board has no shared Backlog column')
      const blockers = tasks.filter((task) => task.epic_id === epicId).map((task) => task.id)
      if (!blockers.length) throw new Error('Add a task to the epic first.')
      const id = d.db.createTask(epic.board_id, backlog.id, `Combined: ${epic.title}`,
        'Combine the epic branches in this card’s checkout. Resolve any merge conflicts, run relevant checks, and commit the resolution.',
        undefined, epicId, blockers)
      d.runner.onEnter(id)
      return id
    },
    reviewEpicTasksFromCard(taskId: number) {
      const task = d.db.getTask(taskId)
      const epic = task.uses_epic_context && task.epic_id !== null ? d.db.getEpic(task.epic_id) : undefined
      if (!epic) throw new Error('This card is not linked to an epic context')
      if (epic.draft) throw new Error('Review or discard the existing epic draft before loading another proposal')
      const session = d.breakdowns.get(epic.id)
      if (session.running || session.question) throw new Error('Finish the epic’s current session before loading a proposal')
      const proposal = d.db.listArtifacts(taskId).find((a) => a.name === EPIC_TASKS_ARTIFACT)
      const draft = proposal && parseDraft(proposal.content)
      if (!draft) throw new Error('The card has no usable tasks.json proposal')
      d.db.setEpicDraft(epic.id, draft)
      return epic.id
    },
    /**
     * Create the (possibly edited) draft's tasks and the card that combines them. With `start`, each task starts at its
     * own workflow's entry, else the entry of `workflowId` (default: the board's default workflow). Without, all wait in
     * Backlog for the user.
     */
    approveDraft(epicId: number, draft: DraftTask[], start = false, workflowId?: number | null) {
      const clean = compactDraft(draft) // drops blank rows, keeping dependencies on the right tasks
      if (!clean.length) throw new Error('The draft has no tasks')
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      if (workflowId != null && d.db.getWorkflow(workflowId)?.board_id !== epic.board_id) throw new Error('Workflow is on another board')
      const ids = d.db.createTasksFromDraft(epicId, clean, workflowId ?? d.db.getDefaultWorkflow(epic.board_id)?.id, start)
      d.db.setEpicState(epicId, { attention: null })
      ids.forEach((id) => d.runner.onEnter(id))
      includeInCombined(epicId, true)
      return ids
    },

    // settings & harnesses
    getSettings: () => d.db.getSettings(),
    getRemoteAccess: (): RemoteAccess => d.remoteAccess?.() ?? { urls: [], error: 'Not available' },
    saveSettings(s: Omit<Settings, 'browserEnabled'> & Partial<Pick<Settings, 'browserEnabled'>>) {
      const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
      if (!s || !int(s.maxConcurrency, 1, 16) || !int(s.idleTimeoutMin, 1, 1440) || !int(s.maxTurns, 1, 100)
        || !int(s.maxFailureBounces, 0, 50)
        || typeof s.binPaths !== 'object' || s.binPaths === null || Object.values(s.binPaths).some((v) => typeof v !== 'string')
        || (s.billingModes !== undefined && (typeof s.billingModes !== 'object' || s.billingModes === null || Array.isArray(s.billingModes) || Object.entries(s.billingModes).some(([k, v]) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(k) || !['unknown', 'metered', 'subscription'].includes(v))))
        || typeof s.notifications !== 'object' || s.notifications === null || NOTIFY_KINDS.some((k) => typeof s.notifications[k] !== 'boolean')
        || (s.browserEnabled !== undefined && typeof s.browserEnabled !== 'boolean')
        || typeof s.remoteAccess !== 'boolean') {
        throw new Error('Invalid settings')
      }
      const notifications = Object.fromEntries(NOTIFY_KINDS.map((k) => [k, s.notifications[k]])) as Settings['notifications']
      d.db.saveSettings({
        maxConcurrency: s.maxConcurrency, idleTimeoutMin: s.idleTimeoutMin, maxTurns: s.maxTurns,
        maxFailureBounces: s.maxFailureBounces, binPaths: s.binPaths, billingModes: s.billingModes ?? {}, notifications, remoteAccess: s.remoteAccess,
        browserEnabled: s.browserEnabled ?? d.db.getSettings().browserEnabled
      })
      harnessCache = null
    },
    async listHarnesses(refresh = false): Promise<HarnessInfo[]> {
      const version = getHarnessesVersion()
      if (harnessCache && !refresh && cachedHarnessesVersion === version) return harnessCache
      const addedIds = new Set(d.db.listAddedHarnesses().map((r) => r.id))
      harnessCache = await Promise.all(d.harnesses.map(async (h): Promise<HarnessInfo> => {
        const path = resolveBin(h.id)
        // The adapter's static effort levels are reported even when the CLI is missing: users can configure it first.
        const base = { id: h.id, name: h.name, bin: h.bin, path, efforts: h.efforts, effortNote: h.effortNote, added: addedIds.has(h.id) }
        if (!path) return { ...base, version: null, loggedIn: false, authDetail: 'Not installed', models: [] }
        const env = h.cliEnv ? { ...process.env as Record<string, string>, ...h.cliEnv } : undefined
        const rpc: RunRpc = (args, lines, opts) => (d.runRpc ?? runRpcProcess)(path, args, lines, env ? { ...opts, env } : opts)
        const p = await h.probe((args) => d.exec(path, args, env ? { env } : undefined), rpc)
        return {
          ...base,
          version: p.version,
          loggedIn: p.loggedIn,
          authDetail: p.detail,
          models: p.models,
          // The CLI's own levels win; otherwise the adapter's static list stands.
          efforts: p.efforts?.length ? p.efforts : h.efforts,
          modelEfforts: p.modelEfforts
        }
      }))
      cachedHarnessesVersion = version
      return harnessCache
    },
    async addHarness(type: string, name: string): Promise<string> {
      if (type !== 'claude') throw new Error('Unknown harness type')
      const trimmed = validateHarnessName(name, d.harnesses)
      if (!d.userData) throw new Error('userData path is not configured')
      const existingIds = new Set([
        ...d.harnesses.map((h) => h.id),
        ...d.db.listAddedHarnesses().map((r) => r.id)
      ])
      let id = `claude-${randomBytes(4).toString('hex')}`
      while (existingIds.has(id)) {
        id = `claude-${randomBytes(4).toString('hex')}`
      }
      const configDir = join(d.userData, 'harnesses', id)
      d.db.addAddedHarness({ id, type: 'claude', name: trimmed, created_at: Date.now() })
      try {
        registerAdded(claudeAccount({ id, name: trimmed, configDir }))
      } catch (err) {
        d.db.removeAddedHarness(id)
        throw err
      }
      harnessCache = null
      return id
    },
    async renameHarness(id: string, name: string): Promise<void> {
      const row = d.db.listAddedHarnesses().find((r) => r.id === id)
      if (!row) {
        if (d.harnesses.some((h) => h.id === id)) throw new Error('Built-in harnesses cannot be renamed')
        throw new Error(`Harness "${id}" not found`)
      }
      const trimmed = validateHarnessName(name, d.harnesses, id)
      d.db.renameAddedHarness(id, trimmed)
      renameAdded(id, trimmed)
      harnessCache = null
    },
    async removeHarness(id: string): Promise<void> {
      const row = d.db.listAddedHarnesses().find((r) => r.id === id)
      if (!row) {
        if (d.harnesses.some((h) => h.id === id)) throw new Error('Built-in harnesses cannot be removed')
        throw new Error(`Harness "${id}" not found`)
      }
      const boards = d.db.findBoardsUsingHarness(id)
      if (boards.length > 0) {
        throw new Error(`"${row.name}" is used by boards: ${boards.join(', ')}. Change those columns and cards first.`)
      }
      d.db.removeAddedHarness(id)
      unregisterAdded(id)
      d.limits.remove(id)
      if (d.userData) {
        await rm(join(d.userData, 'harnesses', id), { recursive: true, force: true })
      }
      harnessCache = null
    },
    async loginHarness(id: string) {
      const h = d.harnesses.find((x) => x.id === id)
      const path = resolveBin(id)
      if (!h || !path) throw new Error('Harness is not installed')
      const envPrefix = h.cliEnv
        ? ['/usr/bin/env', ...Object.entries(h.cliEnv).map(([k, v]) => `${k}=${v}`)]
        : []
      await d.openTerminal([...envPrefix, path, ...h.loginArgs])
    },
    // search
    listSearchResults: (query: string, opts?: SearchOptions) => d.db.search(query, opts)
  }
  return api
}

export type Api = ReturnType<typeof createApi>
