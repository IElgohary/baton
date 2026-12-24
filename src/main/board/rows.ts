import { canonicalTrigger, validateTriggerShape } from '../../shared/board/columns'
import type { Board, Column, SharedColumnRole, Task, TaskStatus, Workflow } from '../../shared/board/types'
import type { BoardScript, ColumnScript, ColumnVerification, TaskBlocker, VerificationCheck } from '../../shared/verification/types'
import type { Row } from '../platform/db/connection'

/**
 * The task lifecycle: which status may follow which. Only the runner changes statuses (and recover(), after a
 * restart: running → failed). queued = waiting for a free slot (or for its blockers); waiting = paused on a question.
 */
export const NEXT_STATUS: Record<TaskStatus, TaskStatus[]> = {
  idle: ['queued'],
  queued: ['queued', 'running', 'idle', 'blocked'], // started; moved; stopped; or a queued Resume cancelled back to blocked
  running: ['queued', 'idle', 'waiting', 'succeeded', 'failed', 'blocked'], // moved; a session result; or a preflight block
  waiting: ['queued', 'idle', 'failed'], // answered (or run again); moved away; stopped
  succeeded: ['queued'],
  failed: ['queued'],
  // A block is paused, not failed: only an explicit Resume (queued) or a manual move/cancel leaves it.
  blocked: ['queued', 'idle', 'failed']
}

/** SQL: task `x` no longer holds up its dependents — its latest session succeeded, or it sits in a done column. */
export const resolved = (x: string) => `(${x}.status = 'succeeded' OR (SELECT is_done FROM columns WHERE id = ${x}.column_id) = 1)`
/** SQL: a blocker of task `t` that isn't resolved yet. The one definition of "blocked", for the runner and the UI. */
export const UNRESOLVED_BLOCKER = `SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.blocked_by_id WHERE d.task_id = t.id AND NOT ${resolved('b')}`

/** Tasks with their artifact count, attachment count, blockers, and blocked/resolved state. */
export const TASKS = `SELECT t.*, (SELECT count(*) FROM artifacts a WHERE a.task_id = t.id) AS artifacts,
  (SELECT count(*) FROM attachments at WHERE at.task_id = t.id AND at.scope = 'task') AS attachment_count,
  (SELECT group_concat(blocked_by_id) FROM task_deps d WHERE d.task_id = t.id) AS blocked_by,
  EXISTS (${UNRESOLVED_BLOCKER}) AS blocked, ${resolved('t')} AS resolved FROM tasks t`

// Boards keep their scripts as JSON in the row; callers get the parsed config, never the raw column. A missing
// `preflight` (every board created before the field existed) is a regular script, not an environment gate.
export const normalizeChecks = (checks: VerificationCheck[]): VerificationCheck[] =>
  checks.map((check) => ({ ...check, preflight: check.preflight === true }))

export const parseScripts = (scriptsJson: unknown, legacyJson: unknown): BoardScript[] => {
  const parse = (raw: unknown): BoardScript[] => {
    if (typeof raw !== 'string' || !raw) return []
    try { return normalizeChecks(JSON.parse(raw) as VerificationCheck[]) } catch { return [] }
  }
  const scripts = parse(scriptsJson)
  // A legacy database (or a raw legacy write) may only have verification_checks_json populated.
  return scripts.length ? scripts : parse(legacyJson)
}

export const toBoard = ({ verification_checks_json, scripts_json, scripts_required, ...b }: Row): Board => {
  const required = Number(scripts_required ?? b.verification_required ?? 0) ? 1 : 0
  const scripts = parseScripts(scripts_json, verification_checks_json)
  return {
    ...b,
    verification_required: required,
    scripts_required: required,
    scripts,
    verification_checks: scripts
  } as Board
}

export const toTask = ({ pr_comment_drafts_json, queued_attachments_json: _qa, blocker_json, workflow_id, ...r }: Row): Task => ({
  ...r,
  workflow_id: workflow_id == null ? null : Number(workflow_id),
  blocked_by: r.blocked_by ? String(r.blocked_by).split(',').map(Number) : [],
  blocked: !!r.blocked,
  resolved: !!r.resolved,
  blocker: blocker_json ? JSON.parse(blocker_json as string) as TaskBlocker : null,
  pr_comment_drafts: pr_comment_drafts_json ? JSON.parse(pr_comment_drafts_json as string) : null
}) as Task

export const toColumn = ({ trigger_json, verify_json, script_json, workflow_id, shared_role, ...c }: Row): Column => {
  const legacy = verify_json ? JSON.parse(verify_json as string) as ColumnVerification : null
  const script = script_json ? JSON.parse(script_json as string) as ColumnScript : legacy ? { ...legacy } : null
  return {
    ...c,
    workflow_id: workflow_id == null ? null : Number(workflow_id),
    shared_role: (shared_role as SharedColumnRole | null) ?? null,
    // Load-time guard: an invalid persisted trigger (e.g. a full-auto fan-out) can never start.
    // Canonicalizing also repairs older one-runner JSON into the top-level-only shape.
    trigger: trigger_json ? canonicalTrigger(validateTriggerShape(JSON.parse(trigger_json as string))) : null,
    script,
    verify: script ? { onSuccess: script.onSuccess, onFailure: script.onFailure } : null
  } as Column
}

export const toWorkflow = (r: Row): Workflow => ({
  id: Number(r.id),
  board_id: Number(r.board_id),
  name: String(r.name),
  entry_column_id: Number(r.entry_column_id)
})
