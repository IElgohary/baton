import type { Artifact, FanoutGroup, FanoutOutcome, FanoutStatus, Run, SessionEvent } from '../../shared/execution/types'
import { buildRunSearchText } from '../../shared/search/text'
import type { Connection, Row } from '../platform/db/connection'
import type { BoardRepository } from '../board'

export interface BrowserTabRow {
  id: number
  task_id: number
  position: number
  url: string
  title: string | null
  last_active_at: string | null
}
export function createExecutionRepository(conn: Connection, deps: { getTask: BoardRepository['getTask'] }) {
  const { all, get, run, tx } = conn
  const toFanoutGroup = (r: Row): FanoutGroup => ({
    ...r,
    outcome: (r.outcome as FanoutOutcome | null) ?? null,
    combined_summary: (r.combined_summary as string | null) ?? null,
    last_run_id: r.last_run_id == null ? null : Number(r.last_run_id),
    routed_at: (r.routed_at as string | null) ?? null,
    finished_at: (r.finished_at as string | null) ?? null
  }) as FanoutGroup

  /** Refresh a run's folded FTS conversation row on turn boundaries (zero writes during token streaming). */
  function syncRunSearch(runId: number) {
    const r = get<{ task_id: number; summary: string | null; question: string | null; board_id: number }>(
      'SELECT r.task_id, r.summary, r.question, t.board_id FROM runs r JOIN tasks t ON t.id = r.task_id WHERE r.id = ?',
      runId
    )
    if (!r) return
    const events = all<{ event: string }>('SELECT event FROM run_events WHERE run_id = ? ORDER BY id', runId)
      .map((x) => JSON.parse(x.event) as SessionEvent)
    const content = buildRunSearchText(events, r.summary, r.question)
    const prev = get<{ content: string }>('SELECT content FROM run_search WHERE run_id = ?', runId)
    if (!content) {
      if (prev) run('DELETE FROM run_search WHERE run_id = ?', runId)
      return
    }
    if (prev?.content === content) return
    run(
      `INSERT INTO run_search (run_id, board_id, task_id, content) VALUES (?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET content = excluded.content`,
      runId, r.board_id, r.task_id, content
    )
  }

  // Drops legacy columns (the old events blob, log, prompt).
  const toRun = ({ events: _blob, log: _log, prompt: _prompt, ...r }: Row): Run => r as unknown as Run

  /** After a restart: fan-out groups and runs that were cut off are closed. Sessions paused on a question stay open. */
  function recoverRuns() {
    // A group interrupted mid-run has no trustworthy fan-in result. Never route it after restart.
    run("UPDATE fanout_groups SET status = 'interrupted', outcome = 'failed', finished_at = datetime('now') WHERE status = 'running' AND routed_at IS NULL")
    // Sessions paused on a question stay open: the answer resumes them.
    run("UPDATE runs SET ended_at = datetime('now'), ok = 0, summary = 'Interrupted (app closed)' WHERE ended_at IS NULL AND question IS NULL")
  }

  return {

    // card browsers
    isLiveBrowserTask: (id: number) => !!get('SELECT id FROM tasks WHERE id = ? AND archived_at IS NULL', id),
    listBrowserTabs: (taskId: number) =>
      all<BrowserTabRow>('SELECT * FROM browser_tabs WHERE task_id = ? ORDER BY position, id', taskId),
    browserTaskIds: () => all<{ task_id: number }>('SELECT DISTINCT task_id FROM browser_tabs').map((row) => row.task_id),
    insertBrowserTab: (taskId: number, position: number) =>
      Number(run('INSERT INTO browser_tabs (task_id, position, url) VALUES (?, ?, ?)',
        taskId, position, 'about:blank').lastInsertRowid),
    updateBrowserTab: (tab: BrowserTabRow) => {
      run('UPDATE browser_tabs SET url = ?, title = ?, last_active_at = ? WHERE id = ?',
        tab.url, tab.title, tab.last_active_at, tab.id)
    },
    deleteBrowserTab: (id: number) => { run('DELETE FROM browser_tabs WHERE id = ?', id) },
    deleteBrowserTabs: (taskId: number) => { run('DELETE FROM browser_tabs WHERE task_id = ?', taskId) },
    recoverRuns,
    // fan-out groups
    createFanoutGroup(r: Pick<FanoutGroup, 'task_id' | 'column_id' | 'expected_count'>): number {
      return Number(run('INSERT INTO fanout_groups (task_id, column_id, expected_count) VALUES (?, ?, ?)',
        r.task_id, r.column_id, r.expected_count).lastInsertRowid)
    },
    getFanoutGroup(id: number): FanoutGroup | undefined {
      const r = get<Row>('SELECT * FROM fanout_groups WHERE id = ?', id)
      return r && toFanoutGroup(r)
    },
    listFanoutRuns: (groupId: number): Run[] =>
      all<Row>('SELECT * FROM runs WHERE fanout_group_id = ? ORDER BY runner_index, id', groupId).map(toRun),
    setFanoutGroup(id: number, patch: { status?: FanoutStatus; outcome?: FanoutOutcome | null; combined_summary?: string | null; finished_at?: string | null }) {
      for (const [k, v] of Object.entries(patch)) run(`UPDATE fanout_groups SET ${k} = ? WHERE id = ?`, v, id)
    },
    /** Cancel a group and make sure no late child completion can route it. */
    cancelFanoutGroup(id: number) {
      run(`UPDATE fanout_groups SET status = 'cancelled', routed_at = COALESCE(routed_at, datetime('now')),
        finished_at = COALESCE(finished_at, datetime('now')) WHERE id = ?`, id)
    },
    /**
     * Persist the fan-in result and claim its single route in one transaction. Returns false when another
     * completion (or a cancellation) already claimed it.
     */
    finalizeFanoutGroup(id: number, o: { status: 'succeeded' | 'failed'; outcome: FanoutOutcome; combined_summary: string }): boolean {
      return tx(() => {
        const row = get<Row>('SELECT status, routed_at FROM fanout_groups WHERE id = ?', id)
        // Only a live group may claim the route. A cancelled or restart-interrupted group is already terminal,
        // so a late child completion (or an old runner after recovery) can never route it.
        if (!row || row.routed_at || (row.status !== 'running' && row.status !== 'waiting')) return false
        const changed = run(`UPDATE fanout_groups SET status = ?, outcome = ?, combined_summary = ?,
          finished_at = datetime('now'), routed_at = datetime('now')
          WHERE id = ? AND routed_at IS NULL AND status IN ('running', 'waiting')`, o.status, o.outcome, o.combined_summary, id)
        return Number(changed.changes) === 1
      })
    },

    // runs
    createRun(r: Pick<Run, 'task_id' | 'column_id' | 'harness' | 'model'> & Partial<Pick<Run, 'effort' | 'temperature' | 'fanout_group_id' | 'runner_index' | 'runner_label' | 'build_role'>>): number {
      // prompt '' keeps older DBs (prompt NOT NULL, no default) working
      const id = Number(run("INSERT INTO runs (task_id, column_id, harness, model, prompt, effort, temperature, fanout_group_id, runner_index, runner_label, build_role) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, ?)",
        r.task_id, r.column_id, r.harness, r.model, r.effort ?? '', r.temperature ?? null, r.fanout_group_id ?? null, r.runner_index ?? null, r.runner_label ?? null, r.build_role ?? null).lastInsertRowid)
      if (r.fanout_group_id != null) {
        run('UPDATE fanout_groups SET last_run_id = ? WHERE id = ? AND (last_run_id IS NULL OR last_run_id < ?)', id, r.fanout_group_id, id)
      }
      return id
    },
    /** Reopen a finished session so "Run again" continues it. */
    reopenRun: (id: number) => void run('UPDATE runs SET ended_at = NULL, ok = NULL, summary = NULL, outcome = NULL WHERE id = ?', id),
    setRunSession: (id: number, sessionId: string) => void run('UPDATE runs SET session_id = ? WHERE id = ?', sessionId, id),
    /** Record the effort a resumed run continues with ('' = harness default). */
    setRunEffort: (id: number, effort: string) => void run('UPDATE runs SET effort = ? WHERE id = ?', effort, id),
    /** Append one session event; drops it (and warns) if the run no longer exists. Returns whether it was persisted. */
    appendEvent: (id: number, e: SessionEvent): boolean => {
      // `INSERT ... SELECT ... WHERE EXISTS` is atomic and never trips the FK when the run is gone.
      const info = run('INSERT INTO run_events (run_id, event) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ?)',
        id, JSON.stringify(e), id)
      if (Number(info.changes) === 0) {
        console.warn(`appendEvent: dropped session event for missing run ${id}`)
        return false
      }
      if (e.kind === 'user' || e.kind === 'turn_end' || e.kind === 'question') syncRunSearch(id)
      return true
    },
    /** Ids of the attachments already sent in a run's user turns. */
    sentAttachmentIds: (runId: number): number[] => all<{ id: number }>(
      `SELECT DISTINCT json_extract(j.value, '$.id') AS id FROM run_events e, json_each(e.event, '$.attachments') j
       WHERE e.run_id = ? AND json_extract(e.event, '$.kind') = 'user'`, runId).map((r) => r.id),
    /** A session's transcript (kept off Run: listing runs must stay cheap however long the transcripts get). */
    runEvents: (id: number): SessionEvent[] =>
      all<{ event: string }>('SELECT event FROM run_events WHERE run_id = ? ORDER BY id', id).map((e) => JSON.parse(e.event) as SessionEvent),
    finishRun(id: number, ok: boolean, summary: string, identity?: Pick<Run, 'worktree' | 'branch' | 'head_sha'>, outcome?: Run['outcome']) {
      if (identity) {
        run("UPDATE runs SET ended_at = datetime('now'), ok = ?, summary = ?, outcome = ?, worktree = ?, branch = ?, head_sha = ? WHERE id = ?",
          ok ? 1 : 0, summary, outcome ?? (ok ? 'done' : 'failed'), identity.worktree, identity.branch, identity.head_sha, id)
      } else {
        run("UPDATE runs SET ended_at = datetime('now'), ok = ?, summary = ?, outcome = ? WHERE id = ?", ok ? 1 : 0, summary, outcome ?? (ok ? 'done' : 'failed'), id)
      }
      syncRunSearch(id)
    },
    listRuns: (taskId: number): Run[] =>
      all<Row>('SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC', taskId).map(toRun),
    /** Latest session of a task in a column (for "Run again"). */
    lastRun(taskId: number, columnId: number): Run | undefined {
      const r = get<Row>('SELECT * FROM runs WHERE task_id = ? AND column_id = ? ORDER BY id DESC LIMIT 1', taskId, columnId)
      return r && toRun(r)
    },
    /** Pause/unpause a session on a question for the user. */
    setRunQuestion(id: number, question: string | null) {
      run('UPDATE runs SET question = ? WHERE id = ?', question, id)
      if (question !== null) syncRunSearch(id)
    },
    getRun(id: number): Run | undefined {
      const r = get<Row>('SELECT * FROM runs WHERE id = ?', id)
      return r && toRun(r)
    },
    /** The oldest session currently paused on a question (fan-out answers resume them one at a time). */
    pendingRun(taskId: number): Run | undefined {
      const r = get<Row>('SELECT * FROM runs WHERE task_id = ? AND question IS NOT NULL AND ended_at IS NULL ORDER BY id LIMIT 1', taskId)
      return r && toRun(r)
    },
    /** Close sessions that are open but not running (paused on a question). */
    closeOpenRuns(taskId: number, summary: string) {
      run("UPDATE runs SET ended_at = datetime('now'), ok = 0, summary = ?, question = NULL WHERE task_id = ? AND ended_at IS NULL",
        summary, taskId)
    },

    // artifacts
    saveArtifact(a: Pick<Artifact, 'task_id' | 'run_id' | 'column_id' | 'name' | 'content'>) {
      run(`INSERT INTO artifacts (task_id, run_id, column_id, name, content) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(task_id, name) DO UPDATE SET content = excluded.content, run_id = excluded.run_id,
             column_id = excluded.column_id, updated_at = datetime('now')`,
        a.task_id, a.run_id, a.column_id, a.name, a.content)
    },
    /** The last commit a session left on the card's branch: finds its work after the user merged and deleted the branch. */
    lastHeadSha: (taskId: number, branch: string): string | null =>
      get<{ head_sha: string }>('SELECT head_sha FROM runs WHERE task_id = ? AND branch = ? AND head_sha IS NOT NULL ORDER BY id DESC LIMIT 1', taskId, branch)?.head_sha ?? null,
    listArtifacts: (taskId: number) => all<Artifact>('SELECT * FROM artifacts WHERE task_id = ? ORDER BY name', taskId),
    /** Save an artifact that isn't tied to a session run (e.g. a generated review guide); reuses the task's latest run. */
    upsertArtifact(taskId: number, name: string, content: string) {
      const task = deps.getTask(taskId)
      const runId = get<{ id: number }>('SELECT id FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId)?.id ??
        Number(run("INSERT INTO runs (task_id, column_id, harness, model, prompt) VALUES (?, ?, ?, ?, '')",
          taskId, task.column_id, task.harness ?? '', task.model ?? '').lastInsertRowid)
      run(`INSERT INTO artifacts (task_id, run_id, column_id, name, content) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(task_id, name) DO UPDATE SET content = excluded.content, run_id = excluded.run_id,
             column_id = excluded.column_id, updated_at = datetime('now')`,
        taskId, runId, task.column_id, name, content)
    },

    lastSummary(taskId: number): string {
      // A completed fan-out contributes its combined (labelled) summary on success and failure, so a failed
      // reviewer's notes reach the next step. Ordinary failed runs are still ignored, as before.
      return get<{ summary: string }>(`SELECT summary FROM (
          SELECT combined_summary AS summary, COALESCE(last_run_id, id) AS ord FROM fanout_groups
            WHERE task_id = ? AND combined_summary IS NOT NULL AND status IN ('succeeded', 'failed')
          UNION ALL
          SELECT summary, id AS ord FROM runs
            WHERE task_id = ? AND ok = 1 AND fanout_group_id IS NULL AND summary IS NOT NULL
        ) ORDER BY ord DESC LIMIT 1`, taskId, taskId)?.summary ?? ''
    },
  }
}

export type ExecutionRepository = ReturnType<typeof createExecutionRepository>
