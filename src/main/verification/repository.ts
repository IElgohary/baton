import type { TaskVerificationOverride, TaskVerificationOverrideInput, VerificationEvidence, VerificationOutcome, VerificationOutput, VerificationOutputInput, VerificationOverride, VerificationOverrideInput, VerificationRun, VerificationRunInput } from '../../shared/verification/types'
import type { Connection, Row } from '../platform/db/connection'

export function createVerificationRepository(conn: Connection) {
  const { all, get, run, tx } = conn
  const toVerificationRun = ({ args_json, ...r }: Row): VerificationRun => ({
    ...r,
    task_id: Number(r.task_id ?? 0),
    args: args_json ? JSON.parse(args_json as string) : [],
    worktree_dirty: r.worktree_dirty ? 1 : 0,
    exit_code: r.exit_code === null || r.exit_code === undefined ? null : Number(r.exit_code),
    output_ref: (r.output_ref as string | null) ?? null
  }) as VerificationRun

  const toTaskVerificationOverride = (r: Row): TaskVerificationOverride => ({
    id: Number(r.id),
    task_id: Number(r.task_id),
    actor: String(r.actor),
    reason: String(r.reason),
    commit_sha: String(r.commit_sha),
    created_at: String(r.created_at),
    invalidated_at: (r.invalidated_at as string | null) ?? null
  })

  /** After a restart: an unfinished verification is closed as not_run, keeping its evidence. */
  function recoverVerificationRuns() {
    // An interrupted verification has no trustworthy result: close it as not_run, keeping its evidence.
    run("UPDATE verification_runs SET ended_at = datetime('now'), outcome = 'not_run', exit_code = NULL WHERE ended_at IS NULL")
  }

  return {
    recoverVerificationRuns,
    // verification
    /** Persist one check run; returns its id. `started_at` defaults to now. */
    saveVerificationRun(r: VerificationRunInput): number {
      return Number(run(`INSERT INTO verification_runs
        (board_id, task_id, check_id, commit_sha, cmd, args_json, cwd, worktree_dirty, outcome, exit_code, started_at, ended_at, output_ref)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), ?, ?)`,
        r.board_id, r.task_id, r.check_id, r.commit_sha, r.cmd, JSON.stringify(r.args), r.cwd, r.worktree_dirty ? 1 : 0,
        r.outcome, r.exit_code ?? null, r.started_at ?? null, r.ended_at ?? null, r.output_ref ?? null).lastInsertRowid)
    },
    getVerificationRun(id: number): VerificationRun | undefined {
      const r = get<Row>('SELECT * FROM verification_runs WHERE id = ?', id)
      return r && toVerificationRun(r)
    },
    /** Complete a run inserted as `not_run` before execution (also keeps an interrupted run recoverable). */
    updateVerificationRun(id: number, patch: {
      outcome?: VerificationOutcome; exit_code?: number | null; worktree_dirty?: number
      ended_at?: string | null; output_ref?: string | null
    }) {
      for (const [k, v] of Object.entries(patch)) run(`UPDATE verification_runs SET ${k} = ? WHERE id = ?`, v, id)
    },
    /** Newest first. */
    listVerificationRuns: (boardId: number): VerificationRun[] =>
      all<Row>('SELECT * FROM verification_runs WHERE board_id = ? ORDER BY id DESC', boardId).map(toVerificationRun),
    /** Newest first, scoped to the task whose checkout was verified. */
    listTaskVerificationRuns: (taskId: number): VerificationRun[] =>
      all<Row>('SELECT * FROM verification_runs WHERE task_id = ? ORDER BY id DESC', taskId).map(toVerificationRun),
    /** Newest first, task-scoped evidence with its captured output; never includes another card's runs. */
    listTaskVerificationEvidence: (taskId: number): VerificationEvidence[] =>
      all<Row>(`SELECT r.*, o.content AS output_content FROM verification_runs r
        LEFT JOIN verification_outputs o ON o.output_ref = r.output_ref AND o.board_id = r.board_id
        WHERE r.task_id = ? ORDER BY r.id DESC`, taskId).map(({ output_content, ...row }) => ({
        run: toVerificationRun(row),
        output: typeof output_content === 'string' ? output_content : null
      })),
    /** Upsert by output_ref, so output may be stored before or after its run. */
    saveVerificationOutput(o: VerificationOutputInput) {
      run(`INSERT INTO verification_outputs (output_ref, board_id, content, created_at) VALUES (?, ?, ?, COALESCE(?, datetime('now')))
           ON CONFLICT(output_ref) DO UPDATE SET board_id = excluded.board_id, content = excluded.content`,
        o.output_ref, o.board_id, o.content, o.created_at ?? null)
    },
    getVerificationOutput(outputRef: string): VerificationOutput | undefined {
      return get<VerificationOutput>('SELECT * FROM verification_outputs WHERE output_ref = ?', outputRef)
    },
    listVerificationOutputs: (boardId: number): VerificationOutput[] =>
      all<VerificationOutput>('SELECT * FROM verification_outputs WHERE board_id = ? ORDER BY created_at, output_ref', boardId),
    /** Record (or replace) a human override for a check at a revision; returns its id. */
    saveVerificationOverride(o: VerificationOverrideInput): number {
      return tx(() => {
        run(`INSERT INTO verification_overrides (board_id, check_id, actor, reason, commit_sha, created_at)
             VALUES (?, ?, ?, ?, ?, COALESCE(?, datetime('now')))
             ON CONFLICT(board_id, check_id, commit_sha) DO UPDATE SET actor = excluded.actor, reason = excluded.reason, created_at = excluded.created_at`,
          o.board_id, o.check_id, o.actor, o.reason, o.commit_sha, o.created_at ?? null)
        return get<{ id: number }>('SELECT id FROM verification_overrides WHERE board_id = ? AND check_id = ? AND commit_sha = ?',
          o.board_id, o.check_id, o.commit_sha)!.id
      })
    },
    listVerificationOverrides: (boardId: number): VerificationOverride[] =>
      all<VerificationOverride>('SELECT * FROM verification_overrides WHERE board_id = ? ORDER BY created_at, id', boardId),
    /** Clear the override for one check; recorded runs are untouched. */
    clearVerificationOverride: (boardId: number, checkId: string) =>
      void run('DELETE FROM verification_overrides WHERE board_id = ? AND check_id = ?', boardId, checkId),
    /** Record (or replace) a task-level human override for one clean revision; returns the stored override. */
    saveTaskVerificationOverride(o: TaskVerificationOverrideInput): TaskVerificationOverride {
      return tx(() => {
        run(`INSERT INTO task_verification_overrides (task_id, actor, reason, commit_sha, created_at, invalidated_at)
             VALUES (?, ?, ?, ?, COALESCE(?, datetime('now')), NULL)
             ON CONFLICT(task_id, commit_sha) DO UPDATE SET actor = excluded.actor, reason = excluded.reason,
               created_at = excluded.created_at, invalidated_at = NULL`,
          o.task_id, o.actor, o.reason, o.commit_sha, o.created_at ?? null)
        return toTaskVerificationOverride(get<Row>(
          'SELECT * FROM task_verification_overrides WHERE task_id = ? AND commit_sha = ? ORDER BY id DESC LIMIT 1',
          o.task_id, o.commit_sha)!)
      })
    },
    /** The newest task-level override, including one already invalidated. */
    getLatestTaskVerificationOverride(taskId: number): TaskVerificationOverride | undefined {
      const row = get<Row>('SELECT * FROM task_verification_overrides WHERE task_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', taskId)
      return row && toTaskVerificationOverride(row)
    },
    /** Mark an override stale (idempotent); recorded check runs are untouched. */
    invalidateTaskVerificationOverride(id: number, at?: string) {
      run("UPDATE task_verification_overrides SET invalidated_at = COALESCE(invalidated_at, COALESCE(?, datetime('now'))) WHERE id = ?",
        at ?? null, id)
    },
    /** Remove every task-level override for the task. */
    clearTaskVerificationOverrides: (taskId: number) =>
      void run('DELETE FROM task_verification_overrides WHERE task_id = ?', taskId),
    clearTaskVerificationOverride: (taskId: number) =>
      void run('DELETE FROM task_verification_overrides WHERE task_id = ?', taskId),

  }
}

export type VerificationRepository = ReturnType<typeof createVerificationRepository>
