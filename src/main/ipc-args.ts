import type { Api } from './api'
import { validateAnalyticsQuery } from '../shared/analytics'
import { isEffort } from '../shared/effort'
import { BROWSER_KEYS } from '../shared/browser-view'

/**
 * Argument checks for every API method, run before the method on each IPC call. Renderer input is untrusted:
 * a malformed call fails with a clear error instead of reaching the database, git or an agent. The type below
 * makes TypeScript require an entry for every API method, so a new method can't skip validation.
 * (Deeper checks — triggers, settings, branch names — live in the methods themselves.)
 */
type Check = (v: unknown) => boolean

const MAX_TEXT = 200_000
const MAX_QUERY = 1000
const MAX_ATTACHMENT_BASE64 = 28_000_000
const id: Check = (v) => Number.isSafeInteger(v) && (v as number) > 0
const index: Check = (v) => Number.isSafeInteger(v) && (v as number) >= 0
const flag: Check = (v) => v === 0 || v === 1
const str: Check = (v) => typeof v === 'string' && v.length <= MAX_TEXT
const queryStr: Check = (v) => typeof v === 'string' && v.length <= MAX_QUERY
/** Browser addresses; the host still allows only http, https and about:blank. */
const url: Check = (v) => typeof v === 'string' && v.length <= 2048
const base64Str: Check = (v) => typeof v === 'string' && v.length <= MAX_ATTACHMENT_BASE64
const bool: Check = (v) => typeof v === 'boolean'
/** Pointer position in the remote view's frame, in pixels. */
const coordinate: Check = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 16_384
const scrollDelta: Check = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 10_000
const typedText: Check = (v) => typeof v === 'string' && v.length <= 1000
const color: Check = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)
const obj: Check = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const opt = (c: Check): Check => (v) => v === undefined || c(v)
const nullable = (c: Check): Check => (v) => v === null || c(v)
const oneOf = (...values: unknown[]): Check => (v) => values.includes(v)
const arrayOf = (c: Check, max = 1000): Check => (v) => Array.isArray(v) && v.length <= max && v.every(c)
/** Object with only these keys, each optional (a patch). */
const patch = (fields: Record<string, Check>): Check => (v) =>
  obj(v) && Object.entries(v as object).every(([k, x]) => Object.hasOwn(fields, k) && fields[k](x))
/** Object with exactly these keys. */
const shape = (fields: Record<string, Check>): Check => (v) =>
  obj(v) && Object.keys(v as object).every((k) => Object.hasOwn(fields, k)) &&
  Object.entries(fields).every(([k, c]) => c((v as Record<string, unknown>)[k]))

const draftTask = shape({
  title: str, description: str, blockedBy: arrayOf(index), blockedByCards: opt(arrayOf(id)),
  workflow: opt((v) => (typeof v === 'number' ? id(v) : str(v)))
})
/** The shared validator rejects unknown keys, malformed dates, reversed ranges and empty filters. */
const analyticsQuery: Check = (v) => {
  try {
    validateAnalyticsQuery(v)
    return true
  } catch {
    return false
  }
}
const attachmentUpload = shape({ name: str, mimeType: str, dataBase64: base64Str })
const attachmentIds = opt(arrayOf(id, 50))
const runnerConfig = shape({ harness: str, model: str, prompt: str, effort: opt(isEffort) })
const triggerArg: Check = (v) => nullable(obj)(v) && (v === null || shape({
  harness: str, model: str, prompt: str, effort: opt(isEffort), permission: oneOf('read', 'full'),
  onSuccess: nullable(index), onFailure: nullable(index), runners: opt(arrayOf(runnerConfig, 16))
})(v))

const MAX_VERIFICATION_CHECKS = 100
const MAX_VERIFICATION_TIMEOUT_SECONDS = 3600
const MAX_SUGGESTED_ACTION = 2_000
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const GIT_MOUNT_OVERRIDES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])
const noNullByte = (v: string) => !v.includes('\u0000')
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && !!v.trim() && noNullByte(v)
const MAX_OVERRIDE_REASON = 10_000
const overrideReason: Check = (v) => nonEmpty(v) && v.length <= MAX_OVERRIDE_REASON
const verificationCmd: Check = (v) =>
  nonEmpty(v) && !/\s/.test(v.trim()) && !/[;&|<>`]/.test(v.trim())
const verificationCwd: Check = (v) =>
  typeof v === 'string' && v.length <= 4096 && noNullByte(v) &&
  !/^(?:[A-Za-z]:|[\\/])/.test(v) && !v.split(/[\\/]+/).includes('..')
const verificationEnv: Check = (v) =>
  obj(v) && Object.entries(v as Record<string, unknown>).length <= 100 &&
  Object.entries(v as Record<string, unknown>).every(([key, value]) =>
    key.length <= 200 && ENV_NAME.test(key) && !GIT_MOUNT_OVERRIDES.has(key.toUpperCase()) &&
    typeof value === 'string' && noNullByte(value))
const verificationTimeout: Check = (v) =>
  Number.isSafeInteger(v) && (v as number) >= 1 && (v as number) <= MAX_VERIFICATION_TIMEOUT_SECONDS
const verificationCheck: Check = (v) =>
  shape({
    id: str, name: str, cmd: str, args: arrayOf(str, MAX_VERIFICATION_CHECKS), cwd: str, env: obj,
    required: bool, preflight: opt(bool), suggestedAction: opt((x) => typeof x === 'string' && x.length <= MAX_SUGGESTED_ACTION && noNullByte(x)),
    timeoutSeconds: verificationTimeout
  })(v) &&
  nonEmpty((v as Record<string, unknown>).id) &&
  nonEmpty((v as Record<string, unknown>).name) &&
  verificationCmd((v as Record<string, unknown>).cmd) &&
  verificationCwd((v as Record<string, unknown>).cwd) &&
  verificationEnv((v as Record<string, unknown>).env)
const verificationConfig: Check = (v) => {
  if (!shape({ verification_required: flag, verification_checks: arrayOf(verificationCheck, MAX_VERIFICATION_CHECKS) })(v)) return false
  const checks = (v as { verification_checks: { id: string }[] }).verification_checks
  return new Set(checks.map((check) => check.id.trim())).size === checks.length
}
const scriptConfig: Check = (v) => {
  if (!obj(v)) return false
  const config = v as Record<string, unknown>
  const allowed = ['scripts_required', 'verification_required', 'scripts', 'verification_checks']
  if (!Object.keys(config).every((key) => allowed.includes(key))) return false
  const required = config.scripts_required ?? config.verification_required
  const scripts = config.scripts ?? config.verification_checks
  if (!flag(required) || !arrayOf(verificationCheck, MAX_VERIFICATION_CHECKS)(scripts)) return false
  const ids = (scripts as { id: string }[]).map((script) => script.id.trim())
  return new Set(ids).size === ids.length
}
const columnScript: Check = (v) => {
  if (!nullable(obj)(v)) return false
  if (v === null) return true
  if (!shape({ scriptIds: opt(arrayOf(str, MAX_VERIFICATION_CHECKS)), onSuccess: nullable(id), onFailure: nullable(id) })(v)) return false
  const ids = (v as { scriptIds?: string[] }).scriptIds
  return ids === undefined || new Set(ids.map((id) => id.trim())).size === ids.length
}

const createTaskArgs: Check = (v) => {
  // Low-level: boardId, columnId, title, description?, epicId?
  if (id(v)) return true
  return typeof v === 'string' && v.length <= MAX_TEXT
}

export const ARGS: { [K in keyof Api]: Check[] } = {
  // analytics
  getGlobalAnalytics: [opt(analyticsQuery)],
  getBoardAnalytics: [id, opt(analyticsQuery)],
  getTicketAnalytics: [id, opt(analyticsQuery)],
  getChatAnalytics: [id, opt(analyticsQuery)],
  getProviderBillingStatus: [],
  refreshProviderBilling: [],
  getPricingCatalog: [],
  refreshPricingCatalog: [],
  refreshPricingIfStale: [],
  // provider limits (no renderer-supplied arguments)
  getLimits: [],
  refreshLimits: [],
  // boards
  listBoards: [],
  getBoard: [id],
  getBrowserState: [id],
  browserNewTab: [id, opt(url)],
  browserCloseTab: [id],
  browserSelectTab: [id],
  browserNavigate: [id, url],
  browserBack: [id],
  browserForward: [id],
  browserReload: [id],
  browserClick: [id, coordinate, coordinate],
  browserType: [id, typedText],
  browserKey: [id, oneOf(...BROWSER_KEYS)],
  browserScroll: [id, coordinate, coordinate, scrollDelta, scrollDelta],
  newBoard: [],
  listBranches: [id],
  renameBoard: [id, str],
  updateBaseBranch: [id, str],
  updateBoardVerification: [id, verificationConfig],
  updateBoardScripts: [id, scriptConfig],
  updateBoardScriptConfig: [id, scriptConfig],
  getBoardScripts: [id],
  deleteBoard: [id],
  // workflows
  createWorkflow: [id, str, shape({ name: str })],
  createWorkflowFromTemplate: [id, queryStr, str, nullable(shape({ harness: queryStr, model: queryStr, effort: opt(isEffort) }))],
  updateWorkflow: [id, patch({ name: str, entry_column_id: id })],
  deleteWorkflow: [id],
  // columns
  addColumn: [id, str, opt(nullable(id))],
  duplicateColumn: [id],
  updateColumn: [id, patch({
    name: str, is_done: flag, finish_on_enter: flag, trigger: triggerArg,
    review_role: nullable(oneOf('review', 'pr-review')),
    build_role: nullable(oneOf('build')),
    script: columnScript,
    verify: nullable(shape({ onSuccess: nullable(id), onFailure: nullable(id) }))
  })],
  deleteColumn: [id],
  moveColumn: [id, index],
  // tasks
  createTask: [id, createTaskArgs, opt(str), opt((v) => str(v) || nullable(id)(v)), opt(nullable(id))],
  updateTask: [id, patch({ title: str, description: str, epic_id: nullable(id), harness: nullable(str), model: nullable(str), effort: nullable(isEffort), branch: str })],
  setBlockers: [id, arrayOf(id)],
  deleteTask: [id],
  moveTask: [id, id, index, opt(nullable(id))],
  archiveDone: [id],
  seenTask: [id],
  dismissTask: [id],
  retryTask: [id],
  resumeBlockedTask: [id],
  answerQuestion: [id, str, attachmentIds],
  followUpTask: [id, str, attachmentIds],
  newTaskSession: [id, str, attachmentIds],
  listTaskAttachments: [id],
  listEpicAttachments: [id],
  pickTaskAttachments: [id],
  pickEpicAttachments: [id],
  addTaskAttachment: [id, attachmentUpload],
  addEpicAttachment: [id, attachmentUpload],
  pickStagedAttachments: [oneOf('task', 'epic'), id],
  stageAttachment: [oneOf('task', 'epic'), id, attachmentUpload],
  deleteAttachment: [id],
  getAttachmentPreview: [id],
  openAttachment: [id],
  listArtifacts: [id],
  stopTask: [id],
  listRuns: [id],
  getRunEvents: [id],
  runTaskVerification: [id],
  getTaskVerification: [id],
  getVerificationOutput: [str],
  overrideTaskVerification: [id, overrideReason],
  clearTaskVerificationOverride: [id],
  finishTask: [id],
  listWorktrees: [id],
  removeUnusedWorktree: [id, str],
  removeWorktree: [id],
  purgeWorktrees: [id],
  getChanges: [id, opt(bool)],
  openPr: [id],
  openExternal: [str],
  openWorktree: [id],
  openTaskFile: [id, str],
  // epics
  createEpic: [id, str, opt(str), opt(color)],
  updateEpic: [id, patch({ title: str, description: str, color })],
  deleteEpic: [id],
  seenEpic: [id],
  dismissEpic: [id],
  listOverview: [],
  getBreakdown: [id],
  listEpicSessions: [id],
  getEpicSession: [id],
  startBreakdown: [id, str, str, opt(isEffort)],
  startBrainstorm: [id, str, str, opt(isEffort)],
  sendEpicChat: [id, str, str, str, opt(isEffort)],
  answerBreakdown: [id, str, attachmentIds],
  listEpicArtifacts: [id],
  saveEpicArtifact: [id, str, str],
  deleteEpicArtifact: [id],
  stopBreakdown: [id],
  discardDraft: [id],
  approveDraft: [id, arrayOf(draftTask), opt(bool), opt(nullable(id))],
  createEpicContextTask: [id],
  reviewEpicTasksFromCard: [id],
  openEpicWorktree: [id],
  removeEpicWorktree: [id],
  listEpicDesignVersions: [id],
  getEpicDesignVersion: [id, id],
  saveEpicDesign: [id, str, opt(str)],
  // settings & harnesses
  getSettings: [],
  saveSettings: [(v) => obj(v) && opt(bool)((v as Record<string, unknown>).browserEnabled)],
  getRemoteAccess: [],
  listHarnesses: [opt(bool)],
  loginHarness: [str],
  addHarness: [str, str],
  renameHarness: [str, str],
  removeHarness: [str],
  // prs
  listPrs: [id, opt(patch({ includeClosed: bool }))],
  getPrContext: [id, id],
  getPrDetails: [id],
  openPrSession: [id, id, str, str, opt(isEffort)],
  startReviewGuide: [id, id, shape({ harness: str, model: str, effort: opt(isEffort) })],
  addPrCommentDraft: [
    id,
    (v) =>
      patch({ kind: oneOf('general', 'inline'), path: str, line: id, side: oneOf('LEFT', 'RIGHT'), body: str, status: oneOf('draft', 'approved') })(v) &&
      typeof (v as Record<string, unknown>).kind === 'string' &&
      typeof (v as Record<string, unknown>).body === 'string'
  ],
  updatePrCommentDraft: [id, str, patch({ body: str, status: oneOf('draft', 'approved', 'posted', 'discarded') })],
  postPrComment: [id, str],
  postAllPrComments: [id],
  submitPrReview: [
    id,
    (v) =>
      patch({ event: oneOf('APPROVE', 'REQUEST_CHANGES', 'COMMENT'), body: str })(v) &&
      typeof (v as Record<string, unknown>).event === 'string'
  ],
  // search
  listSearchResults: [queryStr, opt(patch({ boardId: opt(nullable(id)), includeArchived: opt(bool), limit: opt(id) }))]
}

/** Throws unless `name` is an API method and `args` pass its checks (no extra arguments). */
export function checkArgs(name: string, args: unknown[]): void {
  const checks = Object.hasOwn(ARGS, name) ? (ARGS as Record<string, Check[]>)[name] : undefined
  if (!checks) throw new Error(`Unknown method "${name}"`)
  if (args.length > checks.length || !checks.every((c, i) => c(args[i]))) throw new Error(`Invalid arguments for ${name}`)
}
