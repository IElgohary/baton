import type {
  BoardScript,
  ColumnScript,
  TaskVerificationOverride,
  VerificationCheck,
  VerificationCheckEvaluation,
  VerificationEvidence,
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

/** Script terminology aliases. A script is the same trusted command model as a legacy verification check. */
export const isPreflightScript = isPreflightCheck
export const preflightScripts = preflightChecks
export const regularScripts = regularChecks
export const requiredRegularScripts = requiredRegularChecks

/** The canonical script step of a column, falling back to the legacy `verify` shape. */
export function columnScript(column: { script?: ColumnScript | null; verify?: ColumnScript | null } | null | undefined): ColumnScript | null {
  if (!column) return null
  return column.script ?? column.verify ?? null
}

/**
 * Resolve a script column's selection in board-configured order. A missing `scriptIds` means every non-preflight
 * script (the legacy verify column's behaviour); an explicit list is a subset. Preflights are never column work.
 */
export function resolveScriptSelection(
  scripts: BoardScript[],
  script: Pick<ColumnScript, 'scriptIds'> | null | undefined
): BoardScript[] {
  const regular = regularChecks(scripts)
  if (!script || script.scriptIds === undefined) return regular
  const selected = new Set(script.scriptIds)
  return regular.filter((item) => selected.has(item.id))
}

/** The scripts a script column actually runs, including the board's environment gates before it. */
export function scriptColumnSelection(
  scripts: BoardScript[],
  script: Pick<ColumnScript, 'scriptIds'> | null | undefined
): BoardScript[] {
  return resolveScriptSelection(scripts, script)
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

/** Bounds for the prompt variable: keep each check's tail and the whole summary small enough to be useful. */
export const VERIFICATION_OUTPUT_CHECK_LIMIT = 8_000
export const VERIFICATION_OUTPUT_TOTAL_LIMIT = 32_000
const OUTPUT_TRUNCATED = '… (truncated)\n'
const OUTPUT_NOT_CAPTURED = '(output not captured)'
const OUTPUT_OMITTED = '(output omitted: combined limit reached)'

/** Keep the suffix (where assertions and errors usually are) within `max` characters, marking the cut. */
function outputTail(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= OUTPUT_TRUNCATED.length) return OUTPUT_TRUNCATED.slice(0, max)
  return OUTPUT_TRUNCATED + text.slice(-(max - OUTPUT_TRUNCATED.length))
}

/**
 * Deterministic prompt summary of the latest run per check whose outcome is not `passed`.
 * Evidence is expected to be task-scoped by the caller; a newer passing run replaces an older failure.
 */
export function formatVerificationOutput(input: {
  checks: VerificationCheck[]
  evidence: VerificationEvidence[]
}): string {
  return formatScriptOutput(input)
}

/** Script terminology alias: the deterministic prompt summary of the latest non-passing script evidence. */
export function formatScriptOutput(input: {
  checks: BoardScript[]
  evidence: VerificationEvidence[]
}): string {
  const latest = new Map<string, VerificationEvidence>()
  for (const item of input.evidence) {
    const current = latest.get(item.run.check_id)
    if (!current || newestRun(current.run, item.run) === item.run) latest.set(item.run.check_id, item)
  }

  const checks = new Map(input.checks.map((check) => [check.id, check]))
  // Configured order first, then any stray run ids sorted, so the same evidence always formats identically.
  const checkIds = input.checks.map((check) => check.id)
  for (const id of [...latest.keys()].sort()) if (!checks.has(id)) checkIds.push(id)

  const blocks: string[] = []
  let remaining = VERIFICATION_OUTPUT_TOTAL_LIMIT
  for (const id of checkIds) {
    const item = latest.get(id)
    if (!item || item.run.outcome === 'passed') continue
    const { run } = item
    const name = checks.get(id)?.name || run.check_id
    let output = OUTPUT_NOT_CAPTURED
    if (item.output !== null) {
      const budget = Math.min(VERIFICATION_OUTPUT_CHECK_LIMIT, remaining)
      if (budget <= 0) {
        output = OUTPUT_OMITTED
      } else {
        output = outputTail(item.output, budget)
        remaining -= Math.min(item.output.length, budget)
      }
    }
    blocks.push([
      `Check: ${name} (${run.check_id})`,
      `Command: ${[run.cmd, ...run.args].join(' ')}`,
      `Exit code: ${run.exit_code === null ? 'none' : run.exit_code}`,
      `Outcome: ${run.outcome}`,
      'Output:',
      output
    ].join('\n'))
  }
  return blocks.join('\n\n')
}
