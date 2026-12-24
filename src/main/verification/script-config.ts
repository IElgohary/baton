import { isAbsolute, relative, resolve, sep } from 'node:path'
import { ENV_NAME, FORBIDDEN_GIT_ENV, MAX_CHECK_ID, MAX_CHECK_NAME, MAX_COMMAND, MAX_ENV_ENTRIES, MAX_ENV_KEY, MAX_ENV_VALUE, MAX_SUGGESTED_ACTION, MAX_VERIFICATION_CHECKS, MAX_VERIFICATION_TIMEOUT_SECONDS } from '../../shared/verification/script-rules'
import type { BoardScript, BoardScriptConfig, BoardVerificationConfig, ColumnScript, ColumnVerification, VerificationCheck } from '../../shared/verification/types'
import { isPreflightCheck } from '../../shared/verification/verification'
import type { BoardRepository } from '../board'

/**
 * Runtime validators for verification and board-script configs, and column routes. They throw with the messages the
 * renderer shows, and they are the only trusted path for turning renderer input into a stored command.
 */

const CHECK_FIELDS = ['id', 'name', 'cmd', 'args', 'cwd', 'env', 'required', 'preflight', 'suggestedAction', 'timeoutSeconds'] as const
const REQUIRED_CHECK_FIELDS = ['id', 'name', 'cmd', 'args', 'cwd', 'env', 'required', 'timeoutSeconds'] as const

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

function validVerificationEnv(env: unknown, checkId: string): Record<string, string> {
  if (!isRecord(env)) throw new Error(`Invalid env for verification check "${checkId}"`)
  const entries = Object.entries(env)
  if (entries.length > MAX_ENV_ENTRIES) throw new Error(`Too many env overrides for verification check "${checkId}"`)
  const normalized: Record<string, string> = {}
  for (const [key, value] of entries) {
    if (key.length > MAX_ENV_KEY || !ENV_NAME.test(key)) {
      throw new Error(`Invalid environment variable name "${key}" for verification check "${checkId}"`)
    }
    if (FORBIDDEN_GIT_ENV.has(key.toUpperCase())) {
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
    || (check.timeoutSeconds as number) > MAX_VERIFICATION_TIMEOUT_SECONDS) {
    throw new Error(`Verification check "${id}" timeoutSeconds must be an integer from 1 to ${MAX_VERIFICATION_TIMEOUT_SECONDS}`)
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
export function validColumnScript(script: unknown, boardScripts: BoardScript[]): ColumnScript | null {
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

/** A verify route pair: column ids or null, nothing else. */
export function validColumnVerification(v: ColumnVerification | null): ColumnVerification | null {
  if (v === null) return null
  if (!isRecord(v) || !hasExactFields(v, ['onSuccess', 'onFailure'])) throw new Error('Invalid verification routes')
  const route = (x: unknown) => x === null || (Number.isSafeInteger(x) && (x as number) > 0)
  if (!route(v.onSuccess) || !route(v.onFailure)) throw new Error('Invalid verification routes')
  return { onSuccess: v.onSuccess as number | null, onFailure: v.onFailure as number | null }
}

/** Reject a board update that would silently turn a column's explicit subset into "run every script". */
export function assertScriptReferences(boardId: number, db: Pick<BoardRepository, 'getBoard'>, next: BoardScriptConfig) {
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
