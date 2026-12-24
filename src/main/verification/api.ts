import { userInfo } from 'node:os'
import { ENV_NAME, FORBIDDEN_GIT_ENV, MAX_COMMAND, MAX_ENV_ENTRIES, MAX_ENV_KEY, MAX_SUGGESTED_ACTION, MAX_VERIFICATION_CHECKS, MAX_VERIFICATION_TIMEOUT_SECONDS } from '../../shared/verification/script-rules'
import type { BoardScriptConfig, BoardVerificationConfig, TaskVerification, TaskVerificationOverride } from '../../shared/verification/types'
import type { BoardRepository } from '../board'
import type { Git } from '../platform/git'
import { arrayOf, bool, flag, id, nonEmpty, noNullByte, nullable, obj, opt, shape, str, type Check } from '../platform/ipc-checks'
import type { VerificationRepository } from './repository'
import { evaluateTaskVerification, type VerifyDb, type Verifier } from './verify'
import { assertScriptReferences, validScriptConfig, validVerificationConfig } from './script-config'

export const MAX_OVERRIDE_REASON = 10_000

export interface VerificationApiDeps {
  db: VerifyDb
    & Pick<BoardRepository, 'getBoard' | 'getTask' | 'getVerificationConfig' | 'setVerificationConfig' | 'getScriptConfig' | 'setScriptConfig'>
    & Pick<VerificationRepository, 'getVerificationOutput' | 'saveTaskVerificationOverride' | 'clearTaskVerificationOverrides'>
  git: Git
  verifier?: Pick<Verifier, 'run'>
  /** The same live verification snapshot the finish gate uses. */
  verification?: (taskId: number) => Promise<TaskVerification>
}

/** The trusted human identity for an override: the local OS account, never a renderer-supplied actor. */
function humanActor(): string {
  try {
    const name = userInfo().username.trim()
    if (name) return name
  } catch { /* fall back to the environment below */ }
  return process.env.USER?.trim() || process.env.USERNAME?.trim() || 'local-user'
}

/**
 * Verification and board scripts: the only way to change a board's trusted commands, and the place a task's checks are
 * run, read and overridden. Every mutation takes an explicit user action; agent text can never become a command.
 */
export function createVerificationApi(d: VerificationApiDeps) {
  const snapshot = (taskId: number): Promise<TaskVerification> =>
    d.verification ? d.verification(taskId) : evaluateTaskVerification({ db: d.db, git: d.git }, taskId)

  /** Canonical script mutation. Same trusted-user-only path as updateBoardVerification. */
  const updateBoardScripts = (boardId: number, config: BoardScriptConfig): BoardScriptConfig => {
    if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
    const { board } = d.db.getBoard(boardId)
    const valid = validScriptConfig(config, board.repo_path)
    assertScriptReferences(boardId, d.db, valid)
    d.db.setScriptConfig(boardId, valid)
    return d.db.getScriptConfig(boardId)
  }

  return {
    /** Explicit user-only mutation: agent text, artifacts and transcripts may never become trusted commands. */
    updateBoardVerification(boardId: number, config: BoardVerificationConfig): BoardVerificationConfig {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      const { board } = d.db.getBoard(boardId)
      const valid = validVerificationConfig(config, board.repo_path)
      assertScriptReferences(boardId, d.db, { scripts_required: valid.verification_required, scripts: valid.verification_checks })
      d.db.setVerificationConfig(boardId, valid)
      return d.db.getVerificationConfig(boardId)
    },
    updateBoardScripts,
    updateBoardScriptConfig: (boardId: number, config: BoardScriptConfig): BoardScriptConfig => updateBoardScripts(boardId, config),
    getBoardScripts(boardId: number): BoardScriptConfig {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      return d.db.getScriptConfig(boardId)
    },
    runTaskVerification(taskId: number) {
      const task = d.db.getTask(taskId)
      if (!d.verifier) throw new Error('Verification is not configured')
      return d.verifier.run(task.id)
    },
    /** Persisted verification evidence and overrides evaluated against the task's live revision and worktree. */
    getTaskVerification: (taskId: number): Promise<TaskVerification> => snapshot(taskId),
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
      const status = await snapshot(taskId)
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
    }
  }
}

export type VerificationApi = ReturnType<typeof createVerificationApi>

// Argument checks. Renderer input is untrusted: these only reject malformed shapes; the validators above give the
// precise error messages and the final say.

const overrideReason: Check = (v) => nonEmpty(v) && v.length <= MAX_OVERRIDE_REASON
const verificationCmd: Check = (v) =>
  nonEmpty(v) && !/\s/.test(v.trim()) && !/[;&|<>`]/.test(v.trim())
const verificationCwd: Check = (v) =>
  typeof v === 'string' && v.length <= MAX_COMMAND && noNullByte(v) &&
  !/^(?:[A-Za-z]:|[\\/])/.test(v) && !v.split(/[\\/]+/).includes('..')
const verificationEnv: Check = (v) =>
  obj(v) && Object.entries(v as Record<string, unknown>).length <= MAX_ENV_ENTRIES &&
  Object.entries(v as Record<string, unknown>).every(([key, value]) =>
    key.length <= MAX_ENV_KEY && ENV_NAME.test(key) && !FORBIDDEN_GIT_ENV.has(key.toUpperCase()) &&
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

/** A script column's shape: null, or an optional unique subset of board script ids plus two routes. */
export const columnScriptArg: Check = (v) => {
  if (!nullable(obj)(v)) return false
  if (v === null) return true
  if (!shape({ scriptIds: opt(arrayOf(str, MAX_VERIFICATION_CHECKS)), onSuccess: nullable(id), onFailure: nullable(id) })(v)) return false
  const ids = (v as { scriptIds?: string[] }).scriptIds
  return ids === undefined || new Set(ids.map((x) => x.trim())).size === ids.length
}

/** A verify card's routes, the verification-column form of a script column. */
export const columnVerificationArg: Check = nullable(shape({ onSuccess: nullable(id), onFailure: nullable(id) }))

export const verificationArgs: { [K in keyof VerificationApi]: Check[] } = {
  updateBoardVerification: [id, verificationConfig],
  updateBoardScripts: [id, scriptConfig],
  updateBoardScriptConfig: [id, scriptConfig],
  getBoardScripts: [id],
  runTaskVerification: [id],
  getTaskVerification: [id],
  getVerificationOutput: [str],
  overrideTaskVerification: [id, overrideReason],
  clearTaskVerificationOverride: [id]
}
