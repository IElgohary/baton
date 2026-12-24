/**
 * One deterministic command a board can run: verification, formatting, code generation, a PR, or an environment
 * gate. Scripts may have side effects; their evidence is stale whenever the worktree or revision changes.
 */
export interface BoardScript {
  id: string
  name: string
  cmd: string
  args: string[]
  cwd: string
  env: Record<string, string>
  required: boolean
  /**
   * True when this is an environment gate rather than a correctness assertion. Preflights run before script
   * columns and before write-enabled agent columns; a failed preflight is `environment_blocked`. Missing = false.
   */
  preflight?: boolean
  /** Display-only guidance shown when this preflight blocks a card. Baton never executes it. */
  suggestedAction?: string
  timeoutSeconds: number
}

/** Legacy name for a board script. Kept so persisted evidence and older callers stay source-compatible. */
export type VerificationCheck = BoardScript

/** Deliberately distinct outcomes: an override never turns a failure into a pass. */
export type VerificationOutcome = 'passed' | 'failed' | 'environment_blocked' | 'not_run'

export interface BoardScriptConfig {
  scripts_required: number
  scripts: BoardScript[]
}

/** Legacy shape of the board's script configuration. */
export interface BoardVerificationConfig {
  verification_required: number
  verification_checks: VerificationCheck[]
}

/** Persisted evidence of one check run against one revision. */
export interface VerificationRun {
  id: number
  board_id: number
  /** The task whose checkout this run verified. Evidence is never shared between cards. */
  task_id: number
  check_id: string
  commit_sha: string
  cmd: string
  args: string[]
  cwd: string
  /** 1 = the worktree was dirty when the check ran (its evidence is stale). */
  worktree_dirty: number
  outcome: VerificationOutcome
  exit_code: number | null
  started_at: string
  ended_at: string | null
  /** Key into verification_outputs; null when no output was captured. */
  output_ref: string | null
}

export type VerificationRunInput = Omit<VerificationRun, 'id' | 'started_at' | 'ended_at' | 'exit_code' | 'output_ref'> & {
  started_at?: string
  ended_at?: string | null
  exit_code?: number | null
  output_ref?: string | null
}

/** One persisted run with the output captured for it (null when none was recorded). */
export interface VerificationEvidence {
  run: VerificationRun
  output: string | null
}

export interface VerificationOutput {
  output_ref: string
  board_id: number
  content: string
  created_at: string
}

export type VerificationOutputInput = Omit<VerificationOutput, 'created_at'> & { created_at?: string }

/** A human's explicit, attributed decision to waive a check at a revision. Never a `passed` outcome. */
export interface VerificationOverride {
  id: number
  board_id: number
  check_id: string
  actor: string
  reason: string
  commit_sha: string
  created_at: string
}

/** One check's persisted evidence evaluated against the current revision and worktree state. */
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

/** A task's verification status: live revision/worktree state plus every configured check's evaluation. */
export interface TaskVerification {
  taskId: number
  boardId: number
  /** The live revision checked: the worktree HEAD, or the task branch when there is no worktree. */
  currentSha: string
  isDirty: boolean
  checks: VerificationCheckEvaluation[]
  /** The newest task-level human override, or null. Never a check outcome. */
  override: TaskVerificationOverride | null
  /** True only when the override is current for the live clean revision and was not invalidated. */
  override_applies: boolean
}

/** Alias for the API response model, matching the wording used by callers. */
export type TaskVerificationStatus = TaskVerification

export type VerificationOverrideInput = Omit<VerificationOverride, 'id' | 'created_at'> & { created_at?: string }

/** A human's explicit, attributed waiver of the board's verification gate for one task revision. */
export interface TaskVerificationOverride {
  id: number
  task_id: number
  actor: string
  reason: string
  commit_sha: string
  created_at: string
  /** Set once a newer commit or a dirty worktree made this override stale. */
  invalidated_at: string | null
}

export type TaskVerificationOverrideInput = Omit<TaskVerificationOverride, 'id' | 'created_at' | 'invalidated_at'> & {
  created_at?: string
}

export interface ColumnScript {
  /** Selected board script ids. Missing means every non-preflight board script. */
  scriptIds?: string[]
  onSuccess: number | null
  onFailure: number | null
}

/** Legacy name for a script column's routes. */
export interface ColumnVerification {
  onSuccess: number | null
  onFailure: number | null
}

/**
 * A persisted environment blocker. Its equivalence key is (check_id, outcome, commit_sha): the same failing check
 * at the same revision is the same blocker, however many times it is detected.
 */
export interface TaskBlocker {
  check_id: string
  check_name: string
  outcome: VerificationOutcome
  /** The revision the failing check was bound to ('' when the checkout could not be read). */
  commit_sha: string
  exit_code: number | null
  /** The persisted verification run and output that are the canonical evidence. */
  verification_run_id: number | null
  output_ref: string | null
  /** A bounded excerpt for the board card; the full output stays in verification_outputs. */
  evidence: string
  /** Display-only suggestion. Baton never repairs the environment itself. */
  suggested_action: string
  detected_at: string
  occurrence_count: number
  /** True once this distinct blocker has produced its one notification. */
  notified: boolean
}
