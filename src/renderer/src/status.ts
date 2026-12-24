import type { Attention, Board, Task } from '../../shared/board/types'
import type { TaskVerification, TaskVerificationOverride, VerificationCheckEvaluation, VerificationOutcome, VerificationRun } from '../../shared/verification/types'
import { requiredChecksPass, requiredRegularChecks } from '../../shared/verification/verification'

/**
 * The app's one set of status colors. Every status shows up as one of these tones, so "amber" always means
 * "waiting on you", wherever it appears.
 */
export type Tone = 'neutral' | 'running' | 'attention' | 'danger' | 'success' | 'override'

export const TONE: Record<Tone, { dot: string; pill: string; text: string }> = {
  neutral: { dot: 'bg-neutral-400', pill: 'bg-neutral-200 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300', text: 'text-neutral-500' },
  running: { dot: 'bg-blue-500 animate-pulse', pill: 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300', text: 'text-blue-600 dark:text-blue-400' },
  attention: { dot: 'bg-amber-500', pill: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300', text: 'text-amber-600 dark:text-amber-400' },
  danger: { dot: 'bg-red-500', pill: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300', text: 'text-red-600 dark:text-red-400' },
  success: { dot: 'bg-green-500', pill: 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300', text: 'text-green-600 dark:text-green-400' },
  // A human override is never a pass: violet is deliberately distinct from the green success tone.
  override: { dot: 'bg-violet-500', pill: 'bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-300', text: 'text-violet-600 dark:text-violet-400' }
}

/** Task status → label and tone. Idle shows nothing. */
export const TASK_STATUS: Record<Task['status'], { label: string; tone: Tone } | null> = {
  idle: null,
  queued: { label: 'Queued', tone: 'neutral' },
  running: { label: 'Running', tone: 'running' },
  waiting: { label: 'Needs answer', tone: 'attention' },
  succeeded: { label: 'Done', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  blocked: { label: 'Environment blocked', tone: 'attention' }
}

/** Why a card or epic wants the user → label and tone. */
export const ATTENTION: Record<Attention, { label: string; tone: Tone }> = {
  question: { label: 'Needs answer', tone: 'attention' },
  failed: { label: 'Failed', tone: 'danger' },
  done: { label: 'Done', tone: 'success' },
  blocked: { label: 'Environment blocked', tone: 'attention' }
}

/** The one wording and color for each verification outcome. Outcomes never collapse into one another. */
export const VERIFICATION_OUTCOME: Record<VerificationOutcome, { label: string; tone: Tone }> = {
  passed: { label: 'Passed', tone: 'success' },
  failed: { label: 'Failed', tone: 'danger' },
  environment_blocked: { label: 'Environment-blocked', tone: 'attention' },
  not_run: { label: 'Not run', tone: 'neutral' }
}

/** Independent of the outcome: stale evidence keeps its recorded outcome and gains this badge. */
export const VERIFICATION_STALE: { label: string; tone: Tone } = { label: 'Stale', tone: 'attention' }

/** Independent of the outcome: a human override never rewrites or hides the check's result. */
export const VERIFICATION_OVERRIDDEN: { label: string; tone: Tone } = { label: 'Overridden', tone: 'override' }

export const verificationOutcome = (outcome: VerificationOutcome) => VERIFICATION_OUTCOME[outcome]

/** A missing current revision, a moved HEAD, or an unclean worktree each explain why evidence is stale. */
export function staleReasons(
  run: Pick<VerificationRun, 'commit_sha' | 'worktree_dirty'> | null,
  currentSha: string,
  isDirty: boolean
): string[] {
  if (!run) return []
  const reasons: string[] = []
  if (!currentSha) reasons.push('No current revision is available to compare this evidence with.')
  else if (run.commit_sha !== currentSha) reasons.push(`HEAD changed from ${run.commit_sha || '(unknown)'} to ${currentSha}.`)
  if (isDirty) reasons.push('The task worktree has uncommitted changes.')
  if (run.worktree_dirty) reasons.push('The worktree was already dirty when this check ran.')
  return reasons
}

export const staleExplanation = (
  run: Pick<VerificationRun, 'commit_sha' | 'worktree_dirty'> | null,
  currentSha: string,
  isDirty: boolean
): string => staleReasons(run, currentSha, isDirty).join(' ')

/** Why a recorded human override no longer authorizes a finish. */
export function overrideStaleReasons(
  override: Pick<TaskVerificationOverride, 'commit_sha' | 'invalidated_at'> | null,
  currentSha: string,
  isDirty: boolean
): string[] {
  if (!override) return []
  const reasons: string[] = []
  if (override.invalidated_at) reasons.push('The override was invalidated after the revision changed.')
  if (!currentSha) reasons.push('No current revision is available to compare the override with.')
  else if (override.commit_sha !== currentSha) reasons.push(`The override was recorded for ${override.commit_sha || '(unknown)'}, but HEAD is ${currentSha}.`)
  if (isDirty) reasons.push('The task worktree has uncommitted changes.')
  return reasons
}

export const overrideStaleExplanation = (
  override: Pick<TaskVerificationOverride, 'commit_sha' | 'invalidated_at'> | null,
  currentSha: string,
  isDirty: boolean
): string => overrideStaleReasons(override, currentSha, isDirty).join(' ')

export interface VerificationGate {
  /** The board requires at least one trusted check before a card may finish. */
  active: boolean
  required: number
  /** Every required check has current, non-stale passing evidence. */
  passing: boolean
  /** A current, clean, non-invalidated human override exists. Manual finishes may use it; auto-finishes may not. */
  overridden: boolean
  /** A manual finish is allowed right now. */
  allowed: boolean
  /** Why a manual finish is blocked, or null. */
  blockedReason: string | null
}

const describeFailure = (e: VerificationCheckEvaluation, verification: TaskVerification): string => {
  const name = e.check.name || e.check.id
  if (!verification.currentSha) return `${name}: no current revision`
  if (e.stale) {
    const why = staleExplanation(e.run, verification.currentSha, verification.isDirty).replace(/\.$/, '')
    return `${name}: ${VERIFICATION_STALE.label}${why ? ` (${why})` : ''}`
  }
  return `${name}: ${VERIFICATION_OUTCOME[e.outcome].label}`
}

/**
 * The renderer's explanation of the finisher's gate. The backend stays authoritative; this only avoids a finish
 * request that is certain to fail and tells the user what to do about it.
 */
export function verificationGate(
  board: Pick<Board, 'verification_required' | 'verification_checks'> & Partial<Pick<Board, 'scripts_required' | 'scripts'>>,
  verification: TaskVerification | null | undefined
): VerificationGate {
  const checks = board.scripts ?? board.verification_checks ?? []
  const required = requiredRegularChecks(checks)
  const active = (board.scripts_required ?? board.verification_required) === 1 && required.length > 0
  if (!active) return { active: false, required: 0, passing: true, overridden: false, allowed: true, blockedReason: null }

  if (!verification) {
    return {
      active, required: required.length, passing: false, overridden: false, allowed: false,
      blockedReason: 'Verification status is still loading.'
    }
  }

  const evaluated = new Set(verification.checks.map((e) => e.check.id))
  const complete = required.every((check) => evaluated.has(check.id))
  const passing = complete && requiredChecksPass(verification.checks)
  const overridden = verification.override_applies
  if (passing || overridden) return { active, required: required.length, passing, overridden, allowed: true, blockedReason: null }

  const failures = verification.checks.filter((e) => !e.check.preflight && e.check.required && !(e.outcome === 'passed' && !e.stale))
  const reason = failures.length
    ? failures.map((e) => describeFailure(e, verification)).join('; ')
    : 'required checks have not been evaluated'
  let advice = 'Record a verification override with a reason to finish manually.'
  if (verification.override) advice = 'The recorded override is stale; record a new override with a reason to finish manually.'
  else if (!verification.currentSha) advice = 'This task has no current revision to override.'
  else if (verification.isDirty) advice = 'Commit or discard the uncommitted changes before overriding verification.'
  return {
    active, required: required.length, passing, overridden, allowed: false,
    blockedReason: `Required verification has not passed for this revision: ${reason}. ${advice}`
  }
}

export interface VerificationSummary {
  /** The most serious outcome among the required checks (or all checks when none are required). */
  outcome: VerificationOutcome
  /** Any scoped evidence no longer describes the current clean revision. */
  stale: boolean
  /** A current, clean human override exists. */
  overridden: boolean
  /** An override exists but no longer applies. */
  overrideStale: boolean
  total: number
  required: number
}

const OUTCOME_PRIORITY: VerificationOutcome[] = ['failed', 'environment_blocked', 'not_run', 'passed']

/** A compact card summary, or null when the board has no configured checks (cards stay unchanged). */
export function verificationSummary(verification: TaskVerification | null | undefined): VerificationSummary | null {
  if (!verification || verification.checks.length === 0) return null
  const required = verification.checks.filter((e) => !e.check.preflight && e.check.required)
  const regular = verification.checks.filter((e) => !e.check.preflight)
  const scoped = required.length ? required : regular.length ? regular : verification.checks
  const outcome = OUTCOME_PRIORITY.find((o) => scoped.some((e) => e.outcome === o)) ?? 'not_run'
  return {
    outcome,
    stale: scoped.some((e) => e.stale),
    overridden: verification.override_applies,
    overrideStale: verification.override !== null && !verification.override_applies,
    total: verification.checks.length,
    required: required.length
  }
}
