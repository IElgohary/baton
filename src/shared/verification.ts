import type {
  VerificationCheck,
  VerificationOutcome,
  VerificationOverride,
  VerificationRun
} from './types'

export interface VerificationEvaluationInput {
  checks: VerificationCheck[]
  runs: VerificationRun[]
  overrides: VerificationOverride[]
  /** The revision currently checked out for the board/card. */
  currentSha: string
  /** Whether the current worktree has uncommitted changes. */
  isDirty: boolean
}

export interface VerificationCheckEvaluation {
  check: VerificationCheck
  /** The newest persisted run for this check, or null when it has never run. */
  run: VerificationRun | null
  /** The run's recorded outcome, or `not_run` when there is no evidence. */
  outcome: VerificationOutcome
  /** True when the evidence does not describe the current clean revision. */
  stale: boolean
  /** The newest recorded human override for this check, if any. */
  override: VerificationOverride | null
  /** True only when the override was recorded for the current revision and the worktree is clean. */
  override_applies: boolean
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
      // With no evidence there is nothing to invalidate; otherwise any mismatch or dirtiness makes it stale.
      stale: run !== null && (run.commit_sha !== input.currentSha || input.isDirty || !!run.worktree_dirty),
      override,
      override_applies: override !== null && override.commit_sha === input.currentSha && !input.isDirty
    }
  })
}
