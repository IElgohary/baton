import type { TaskBlocker, VerificationCheck } from './types'

/** Longest evidence excerpt kept on a card; the canonical full output stays in verification_outputs. */
export const MAX_BLOCKER_EVIDENCE = 800
export const MAX_SUGGESTED_ACTION = 2_000
export const DEFAULT_BLOCKER_ACTION = 'Resolve the environment issue, then Resume.'

/** The one definition of an equivalent blocker: same check, same outcome, same revision. */
export function blockerKey(blocker: Pick<TaskBlocker, 'check_id' | 'outcome' | 'commit_sha'>): string {
  return `${blocker.check_id}\u0000${blocker.outcome}\u0000${blocker.commit_sha}`
}

/** The check's display-only remediation hint, or a safe generic suggestion. */
export function suggestedBlockerAction(check?: Pick<VerificationCheck, 'suggestedAction'> | null): string {
  const value = check?.suggestedAction?.trim()
  return value || DEFAULT_BLOCKER_ACTION
}

/**
 * Pull a short, useful excerpt out of a persisted verification output. Prefer stderr, then stdout, then the
 * diagnostics; when the text is too long keep its tail, where command failures usually are.
 */
export function evidenceExcerpt(output: string | null | undefined, max = MAX_BLOCKER_EVIDENCE): string {
  const content = (output ?? '').trim()
  if (!content) return ''
  const afterStderr = content.split('--- stderr ---').slice(1).join('--- stderr ---').trim()
  const afterStdout = content.split('--- stdout ---').slice(1).join('--- stdout ---').trim()
  const body = afterStderr || afterStdout || content
  if (body.length <= max) return body
  return `…${body.slice(body.length - max + 1)}`
}

/** A one-line summary for the inbox, keeping the failing check and the suggested action visible. */
export function blockerSummary(blocker: TaskBlocker): string {
  const exit = blocker.exit_code === null ? '' : ` (exit ${blocker.exit_code})`
  const revision = blocker.commit_sha ? ` at ${blocker.commit_sha.slice(0, 12)}` : ''
  const evidence = blocker.evidence.trim()
  return `${blocker.check_name || blocker.check_id}: ${blocker.outcome}${exit}${revision}${evidence ? `\n${evidence}` : ''}\n${blocker.suggested_action}`
}
