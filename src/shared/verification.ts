import type {
  TaskVerificationOverride,
  VerificationCheck,
  VerificationCheckEvaluation,
  VerificationOutcome,
  VerificationOverride,
  VerificationRun
} from './types'

export type { VerificationCheckEvaluation } from './types'

export interface VerificationEvaluationInput {
  checks: VerificationCheck[]
  runs: VerificationRun[]
  overrides: VerificationOverride[]
  /** The revision currently checked out for the board/card. */
  currentSha: string
  /** Whether the current worktree has uncommitted changes. */
  isDirty: boolean
}

/** Latest run wins: id is monotonic in the DB; started_at breaks ties for hand-built input. */
function newestRun(current: VerificationRun | undefined, candidate: VerificationRun): VerificationRun {
  if (!current) return candidate
  if (candidate.id !== current.id) return candidate.id > current.id ? candidate : current
  return candidate.started_at >= current.started_at ? candidate : current
}

/** Latest override wins: creation time first, then id. */
function newestOverride(current: VerificationOverride | undefined, candidate: VerificationOverride): VerificationOverride {
  if (!current) return candidate
  if (candidate.created_at !== current.created_at) return candidate.created_at > current.created_at ? candidate : current
  return candidate.id >= current.id ? candidate : current
}

/**
 * Pure verification evaluator: no filesystem, Git, database or process access. It turns persisted evidence and
 * overrides into per-check status for the current revision. It never invents an outcome and never turns an
 * override into `passed`.
 */
export function evaluateVerification(input: VerificationEvaluationInput): VerificationCheckEvaluation[] {
  const latestRun = new Map<string, VerificationRun>()
  for (const run of input.runs) latestRun.set(run.check_id, newestRun(latestRun.get(run.check_id), run))

  const overridesByCheck = new Map<string, VerificationOverride[]>()
  for (const override of input.overrides) {
    const list = overridesByCheck.get(override.check_id)
    if (list) list.push(override)
    else overridesByCheck.set(override.check_id, [override])
  }

  return input.checks.map((check) => {
    const run = latestRun.get(check.id) ?? null
    // Prefer an override for the current revision; fall back to the newest one so an outdated override can be
    // reported (with override_applies false) rather than silently disappearing.
    const recorded = overridesByCheck.get(check.id) ?? []
    let override: VerificationOverride | null = null
    for (const candidate of recorded) {
      if (candidate.commit_sha === input.currentSha) override = override ? newestOverride(override, candidate) : candidate
    }
    if (!override) for (const candidate of recorded) override = override ? newestOverride(override, candidate) : candidate
    return {
      check,
      run,
      outcome: run?.outcome ?? 'not_run',
      // With no evidence there is nothing to invalidate; otherwise a missing current revision, any mismatch or
      // dirtiness makes it stale.
      stale: run !== null && (!input.currentSha || run.commit_sha !== input.currentSha || input.isDirty || !!run.worktree_dirty),
      override,
      override_applies: override !== null && override.commit_sha === input.currentSha && !input.isDirty
    }
  })
}

/** A task-level override authorizes only the exact clean revision it was recorded for. */
export function taskOverrideApplies(
  override: TaskVerificationOverride | null,
  currentSha: string,
  isDirty: boolean
): boolean {
  return override !== null && override.invalidated_at === null && !!currentSha &&
    override.commit_sha === currentSha && !isDirty
}

/** True when every required regular check has a passing run that still describes the current clean revision. */
export function requiredChecksPass(checks: VerificationCheckEvaluation[]): boolean {
  return checks.every((e) => isPreflightCheck(e.check) || !e.check.required || (e.outcome === 'passed' && !e.stale))
}

/** Missing/legacy `preflight` means a regular correctness check, never an environment gate. */
export function isPreflightCheck(check: Pick<VerificationCheck, 'preflight'>): boolean {
  return check.preflight === true
}

/** Environment gates, in their configured order. */
export function preflightChecks(checks: VerificationCheck[]): VerificationCheck[] {
  return checks.filter(isPreflightCheck)
}

/** Ordinary correctness/finish checks (everything that is not a preflight), in configured order. */
export function regularChecks(checks: VerificationCheck[]): VerificationCheck[] {
  return checks.filter((check) => !isPreflightCheck(check))
}

/** Only regular checks can satisfy the board's correctness/finish gate. A preflight never substitutes for one. */
export function requiredRegularChecks(checks: VerificationCheck[]): VerificationCheck[] {
  return regularChecks(checks).filter((check) => check.required)
}
