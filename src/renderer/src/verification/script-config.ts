import type { Board } from '../../../shared/board/types'
import type { BoardScript, BoardScriptConfig, BoardVerificationConfig, VerificationCheck } from '../../../shared/verification/types'
import { ENV_NAME, FORBIDDEN_GIT_ENV, MAX_VERIFICATION_CHECKS, MAX_VERIFICATION_TIMEOUT_SECONDS } from '../../../shared/verification/script-rules'

export const boardScripts = (board: Pick<Board, 'verification_checks'> & Partial<Pick<Board, 'scripts'>>): BoardScript[] =>
  board.scripts ?? board.verification_checks ?? []

/** A copy of the board's script config that the settings modal can edit without touching the live board. */
export function scriptDraft(board: Pick<Board, 'verification_required' | 'verification_checks'> & Partial<Pick<Board, 'scripts_required' | 'scripts'>>): BoardScriptConfig {
  return {
    scripts_required: (board.scripts_required ?? board.verification_required) === 1 ? 1 : 0,
    scripts: boardScripts(board).map((script) => ({ ...script, args: [...script.args], env: { ...script.env } }))
  }
}

export const newBoardScript = newVerificationCheck
export const addBoardScript = addVerificationCheck
export const updateBoardScript = updateVerificationCheck
export const moveBoardScript = moveVerificationCheck
export const removeBoardScript = removeVerificationCheck
export const boardScriptError = verificationCheckError
export const boardScriptsError = verificationConfigError
export const boardScriptsSavePayload = verificationSavePayload

/** A copy of the board's config that the settings modal can edit without touching the live board. */
export function verificationDraft(board: Pick<Board, 'verification_required' | 'verification_checks'>): BoardVerificationConfig {
  return {
    verification_required: board.verification_required === 1 ? 1 : 0,
    verification_checks: (board.verification_checks ?? []).map((check) => ({
      ...check,
      args: [...check.args],
      env: { ...check.env }
    }))
  }
}

export function newVerificationCheck(checks: VerificationCheck[]): VerificationCheck {
  const used = new Set(checks.map((check) => check.id))
  let n = 1
  while (used.has(`check-${n}`)) n++
  return { id: `check-${n}`, name: '', cmd: '', args: [], cwd: '', env: {}, required: true, preflight: false, suggestedAction: '', timeoutSeconds: 60 }
}

export function addVerificationCheck(checks: VerificationCheck[]): VerificationCheck[] {
  if (checks.length >= MAX_VERIFICATION_CHECKS) return checks
  return [...checks, newVerificationCheck(checks)]
}

export function updateVerificationCheck(checks: VerificationCheck[], id: string, patch: Partial<VerificationCheck>): VerificationCheck[] {
  return checks.map((check) => (check.id === id ? { ...check, ...patch, id: check.id } : check))
}

export function moveVerificationCheck(checks: VerificationCheck[], id: string, delta: number): VerificationCheck[] {
  const from = checks.findIndex((check) => check.id === id)
  const to = Math.max(0, Math.min(checks.length - 1, from + delta))
  if (from < 0 || from === to) return checks
  const next = [...checks]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

export function removeVerificationCheck(checks: VerificationCheck[], id: string): VerificationCheck[] {
  return checks.filter((check) => check.id !== id)
}

/** Arguments are explicit values, one per line; they are never parsed by a shell. */
export const verificationArgs = (text: string): string[] => text.split('\n').filter((arg) => arg.length > 0)
export const boardScriptArgs = verificationArgs

export function verificationCheckError(check: VerificationCheck): string | null {
  if (!check.id.trim()) return 'Every check needs an id'
  if (!check.name.trim()) return `Check "${check.id}" needs a name`
  if (!check.cmd.trim()) return `Check "${check.name}" needs a command`
  if (/\s/.test(check.cmd.trim()) || /[;&|<>`]/.test(check.cmd.trim())) {
    return `Check "${check.name}": the command must be one executable; put arguments in args`
  }
  if (!Array.isArray(check.args) || check.args.some((arg) => typeof arg !== 'string')) {
    return `Check "${check.name}": args must be a list of strings`
  }
  if (check.cwd.includes('\u0000') || /^(?:[A-Za-z]:|[\\/])/.test(check.cwd) || check.cwd.split(/[\\/]+/).includes('..')) {
    return `Check "${check.name}": cwd must be a relative path inside the checkout`
  }
  for (const [key, value] of Object.entries(check.env)) {
    if (!ENV_NAME.test(key)) return `Check "${check.name}": invalid environment variable "${key}"`
    if (FORBIDDEN_GIT_ENV.has(key.toUpperCase())) return `Check "${check.name}": may not override ${key.toUpperCase()}`
    if (typeof value !== 'string') return `Check "${check.name}": env values must be strings`
  }
  if (typeof check.required !== 'boolean') return `Check "${check.name}": required must be a boolean`
  if (check.preflight !== undefined && typeof check.preflight !== 'boolean') {
    return `Check "${check.name}": preflight must be a boolean`
  }
  if (check.suggestedAction !== undefined) {
    if (typeof check.suggestedAction !== 'string') return `Check "${check.name}": suggested action must be text`
    if (check.suggestedAction.length > 2_000 || check.suggestedAction.includes('\u0000')) {
      return `Check "${check.name}": suggested action is too long`
    }
  }
  if (!Number.isInteger(check.timeoutSeconds) || check.timeoutSeconds < 1 || check.timeoutSeconds > MAX_VERIFICATION_TIMEOUT_SECONDS) {
    return `Check "${check.name}": timeout must be 1..${MAX_VERIFICATION_TIMEOUT_SECONDS} seconds`
  }
  return null
}

/** Client-side guard so an incomplete draft is never sent as a trusted config. */
export function verificationConfigError(config: BoardVerificationConfig): string | null {
  if (config.verification_required !== 0 && config.verification_required !== 1) return 'Invalid verification setting'
  if (!Array.isArray(config.verification_checks)) return 'Verification checks must be a list'
  if (config.verification_checks.length > MAX_VERIFICATION_CHECKS) return `Use at most ${MAX_VERIFICATION_CHECKS} checks`
  const ids = new Set<string>()
  for (const check of config.verification_checks) {
    const error = verificationCheckError(check)
    if (error) return error
    if (ids.has(check.id)) return `Duplicate check id "${check.id}"`
    ids.add(check.id)
  }
  return null
}

/** The exact config an explicit Save sends after client-side validation; an invalid draft produces no config. */
export function verificationSavePayload(config: BoardVerificationConfig): { config?: BoardVerificationConfig; error?: string } {
  const error = verificationConfigError(config)
  if (error) return { error }
  return {
    config: {
      verification_required: config.verification_required,
      verification_checks: config.verification_checks.map((check) => ({ ...check, args: [...check.args], env: { ...check.env } }))
    }
  }
}

export function verificationEnvEntry(env: Record<string, string>, index: number, key: string, value: string): Record<string, string> {
  const rows = Object.entries(env)
  if (!rows[index]) rows.push([key, value])
  else rows[index] = [key, value]
  return Object.fromEntries(rows)
}

export function removeVerificationEnvEntry(env: Record<string, string>, index: number): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((_, i) => i !== index))
}
