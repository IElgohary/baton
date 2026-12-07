import { DatabaseSync } from 'node:sqlite'
import { ADHOC_PROMPT, canonicalTrigger, validateTriggerShape } from '../shared/columns'
import type { Artifact, Attention, InboxItem, Board, BoardData, BoardSummary, BoardVerificationConfig, Column, ColumnVerification, DraftTask, Epic, FanoutGroup, FanoutOutcome, FanoutStatus, FinishMode, PrCommentDraft, PrCommentDraftStatus, Run, SessionEvent, Settings, Task, TaskStatus, TaskVerificationOverride, TaskVerificationOverrideInput, Trigger, VerificationOutcome, VerificationOutput, VerificationOutputInput, VerificationOverride, VerificationOverrideInput, VerificationRun, VerificationRunInput } from '../shared/types'
import { applyPrCommentDraftPatch } from './prs'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS boards (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repo_path TEXT NOT NULL, base_branch TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS columns (
  id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  name TEXT NOT NULL, position INTEGER NOT NULL, is_done INTEGER NOT NULL DEFAULT 0, trigger_json TEXT);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL REFERENCES columns(id), position INTEGER NOT NULL, epic_id INTEGER,
  title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  branch TEXT, worktree_path TEXT, status TEXT NOT NULL DEFAULT 'idle');
CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  column_id INTEGER NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT,
  ok INTEGER, summary TEXT, session_id TEXT, question TEXT);
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  run_id INTEGER NOT NULL, column_id INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (task_id, name));
CREATE TABLE IF NOT EXISTS epics (
  id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#6366f1', draft_json TEXT);
CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  blocked_by_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  PRIMARY KEY (task_id, blocked_by_id));
`
/**
 * Schema upgrades, applied in order. `PRAGMA user_version` records how many have run; each runs once, in a
 * transaction. Append new steps — never edit or reorder old ones. Steps use addColumn (add-if-missing) because
 * databases from before versioning may already have some of these columns.
 */
type Step = (h: { exec: (sql: string) => void; addColumn: (table: string, col: string, def: string) => boolean; all: (sql: string) => Row[] }) => void
const STEPS: Step[] = [
  // 1: columns added during early development
  ({ exec, addColumn }) => {
    addColumn('runs', 'session_id', 'TEXT')
    addColumn('runs', 'question', 'TEXT')
    addColumn('tasks', 'epic_id', 'INTEGER')
    addColumn('boards', 'finish_mode', "TEXT NOT NULL DEFAULT 'merge'")
    addColumn('columns', 'finish_on_enter', 'INTEGER NOT NULL DEFAULT 0')
    for (const c of ['merged_at', 'pr_url', 'finish_error', 'merge_base']) addColumn('tasks', c, 'TEXT')
    // Tasks that already have blockers auto-start once unblocked.
    if (addColumn('tasks', 'auto_start', 'INTEGER NOT NULL DEFAULT 0')) exec('UPDATE tasks SET auto_start = 1 WHERE id IN (SELECT task_id FROM task_deps)')
  },
  // 2: session events in their own table (appending to one text blob rewrote it per streamed chunk)
  ({ exec, all }) => {
    exec(`CREATE TABLE IF NOT EXISTS run_events (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE, event TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS run_events_run ON run_events (run_id, id);`)
    const hasBlob = all('PRAGMA table_info(runs)').some((c) => c.name === 'events')
    if (hasBlob) {
      exec(`WITH RECURSIVE split(run_id, line, rest) AS (
              SELECT id, '', events || char(10) FROM runs WHERE events != ''
              UNION ALL
              SELECT run_id, substr(rest, 1, instr(rest, char(10)) - 1), substr(rest, instr(rest, char(10)) + 1) FROM split WHERE rest != '')
            INSERT INTO run_events (run_id, event) SELECT run_id, line FROM split WHERE line != '';
            UPDATE runs SET events = '';`)
    }
  },
  // 3: the run queue lives in the database (it used to be in memory, so a queued answer was lost on restart)
  ({ addColumn }) => {
    addColumn('tasks', 'queued_at', 'INTEGER')
    addColumn('tasks', 'queued_resume', 'INTEGER NOT NULL DEFAULT 0')
    addColumn('tasks', 'queued_message', 'TEXT')
  },
  // 4: archived cards: hidden from their (done) column and out of its ordering, still resolving dependents
  ({ addColumn }) => { addColumn('tasks', 'archived_at', 'TEXT') },
  // 5: cards with something the user hasn't seen yet (a question, a finished or failed step)
  ({ addColumn }) => { addColumn('tasks', 'attention', 'TEXT') },
  // 6: publish (push the branch) and notify (finish without touching the remote) finish modes
  ({ addColumn }) => {
    addColumn('tasks', 'published_at', 'TEXT')
    addColumn('tasks', 'finished_at', 'TEXT')
  },
  // 7: consecutive automatic onFailure bounces per task
  ({ addColumn }) => { addColumn('tasks', 'failure_bounces', 'INTEGER NOT NULL DEFAULT 0') },
  // 8: per-card harness/model, overriding the column trigger's (NULL = use the column's)
  ({ addColumn }) => { addColumn('tasks', 'harness', 'TEXT'); addColumn('tasks', 'model', 'TEXT') },
  // 9: epics with something the user hasn't seen yet (a question, a state change, or a finished/failed session)
  ({ addColumn }) => { addColumn('epics', 'attention', 'TEXT') },
  // 10: PR number linking a card created from a pull request
  ({ addColumn }) => { addColumn('tasks', 'pr_number', 'INTEGER') },
  // 11: proposed PR comments awaiting review/approval
  ({ addColumn }) => { addColumn('tasks', 'pr_comment_drafts_json', 'TEXT') },
  // 12: persisted user comments on review guide steps
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS review_comments (
      id TEXT PRIMARY KEY,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      step_id TEXT NOT NULL,
      file TEXT,
      line INTEGER,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`)
  },
  // 13: deterministic board verification: config, evidence tied to a revision, and attributed human overrides
  ({ exec, addColumn }) => {
    addColumn('boards', 'verification_required', 'INTEGER NOT NULL DEFAULT 0')
    addColumn('boards', 'verification_checks_json', "TEXT NOT NULL DEFAULT '[]'")
    exec(`CREATE TABLE IF NOT EXISTS verification_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      check_id TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      cmd TEXT NOT NULL,
      args_json TEXT NOT NULL DEFAULT '[]',
      cwd TEXT NOT NULL,
      worktree_dirty INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL,
      exit_code INTEGER,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      ended_at TEXT,
      output_ref TEXT
    );
    CREATE INDEX IF NOT EXISTS verification_runs_board ON verification_runs (board_id, check_id, id);
    CREATE TABLE IF NOT EXISTS verification_outputs (
      output_ref TEXT PRIMARY KEY,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      content TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS verification_outputs_board ON verification_outputs (board_id);
    CREATE TABLE IF NOT EXISTS verification_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      check_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (board_id, check_id, commit_sha)
    );
    CREATE INDEX IF NOT EXISTS verification_overrides_board ON verification_overrides (board_id, check_id);`)
  },
  // 14: opt-in deterministic verification steps on columns, with their own on-success/on-failure routes
  ({ addColumn }) => { addColumn('columns', 'verify_json', 'TEXT') },
  // 15: task-scoped human overrides of the board's verification gate, bound to one clean revision
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS task_verification_overrides (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      actor TEXT NOT NULL,
      reason TEXT NOT NULL,
      commit_sha TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      invalidated_at TEXT,
      UNIQUE (task_id, commit_sha)
    );
    CREATE INDEX IF NOT EXISTS task_verification_overrides_task ON task_verification_overrides (task_id, created_at, id);`)
  },
  // 16: verification evidence is task-scoped: a run belongs to the checkout it verified, never to the whole board
  ({ addColumn, exec }) => {
    // Nullable on purpose: runs recorded before this migration have no trustworthy task attribution.
    addColumn('verification_runs', 'task_id', 'INTEGER')
    exec('CREATE INDEX IF NOT EXISTS verification_runs_task ON verification_runs (task_id, check_id, id)')
  },
  // 17: parallel read-only fan-out groups and the run metadata that ties child sessions to them
  ({ addColumn, exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS fanout_groups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      column_id INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      outcome TEXT,
      expected_count INTEGER NOT NULL,
      combined_summary TEXT,
      last_run_id INTEGER,
      routed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS fanout_groups_task ON fanout_groups (task_id, id);`)
    addColumn('runs', 'fanout_group_id', 'INTEGER')
    addColumn('runs', 'runner_index', 'INTEGER')
    addColumn('runs', 'runner_label', 'TEXT')
    exec('CREATE INDEX IF NOT EXISTS runs_fanout_group ON runs (fanout_group_id)')
  }
]

/**
 * The task lifecycle: which status may follow which. Only the runner changes statuses (and recover(), after a
 * restart: running → failed). queued = waiting for a free slot (or for its blockers); waiting = paused on a question.
 */
const NEXT_STATUS: Record<TaskStatus, TaskStatus[]> = {
  idle: ['queued'],
  queued: ['queued', 'running', 'idle'], // started; or moved to a column without a trigger, or stopped
  running: ['queued', 'idle', 'waiting', 'succeeded', 'failed'], // moved while running; or a session result
  waiting: ['queued', 'idle', 'failed'], // answered (or run again); moved away; stopped
  succeeded: ['queued'],
  failed: ['queued']
}

/** SQL: task `x` no longer holds up its dependents — its latest session succeeded, or it sits in a done column. */
const resolved = (x: string) => `(${x}.status = 'succeeded' OR (SELECT is_done FROM columns WHERE id = ${x}.column_id) = 1)`
/** SQL: a blocker of task `t` that isn't resolved yet. The one definition of "blocked", for the runner and the UI. */
const UNRESOLVED_BLOCKER = `SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.blocked_by_id WHERE d.task_id = t.id AND NOT ${resolved('b')}`

/** Tasks with their artifact count, blockers, and blocked/resolved state. */
const TASKS = `SELECT t.*, (SELECT count(*) FROM artifacts a WHERE a.task_id = t.id) AS artifacts,
  (SELECT group_concat(blocked_by_id) FROM task_deps d WHERE d.task_id = t.id) AS blocked_by,
  EXISTS (${UNRESOLVED_BLOCKER}) AS blocked, ${resolved('t')} AS resolved FROM tasks t`

const DEFAULT_SETTINGS: Settings = {
  maxConcurrency: 3, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 3, binPaths: {},
  notifications: { question: true, done: true, failed: true, finished: true, epic: true }
}

/** Default columns for a new board. Triggers use `harness` (the first registered one). Each ⚡ column sends successes to the next
 * column; a `failBack` column sends failures to the previous one (a failed review goes back to Build). */
function defaultColumns(harness: string): { name: string; is_done?: number; trigger?: Trigger; failBack?: true }[] {
  const t = (permission: Trigger['permission'], prompt: string): Trigger =>
    ({ harness, model: '', permission, prompt, onSuccess: null, onFailure: null })
  return [
    { name: 'Backlog' },
    { name: 'Plan', trigger: t('read',
      'Task: {{task.title}}\n\n{{task.description}}\n\nInvestigate the repository and write a concise, step-by-step implementation plan for this task. Save the full plan as an artifact named plan.md. Ask me if a requirement is unclear.') },
    { name: 'Build', trigger: t('full',
      'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.') },
    { name: 'Review', failBack: true, trigger: t('read',
      'Task: {{task.title}}\n\n{{task.description}}\n\nReview these changes (branch {{branch}} vs {{base}}). Read the surrounding code as needed. ' +
      'Save a structured step-by-step review guide as an artifact named review-guide.json with shape: ' +
      '{"summary":"...","steps":[{"id":"step-1","title":"...","description":"...","files":["path/to/file"],"hunks":[{"file":"path/to/file","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path/to/file","line":10,"severity":"info|warning|issue","body":"..."}]}]}. ' +
      'Also save your findings as an artifact named review.md: bugs, risks and missing pieces, concisely (or "No issues found."). ' +
      'If anything must be fixed before merging, end with [FAILED] and a one-line summary, and the task goes back to Build. ' +
      'Do not fail over style nits or optional suggestions.\n\n{{diff}}') },
    { name: 'Done', is_done: 1 },
    // Where verify cards and one-off tasks wait. Last on purpose: auto-start moves cards to the next ⚡ column to
    // the right of Backlog, which must stay Plan.
    { name: 'Ad-hoc', trigger: t('full', ADHOC_PROMPT) }
  ]
}

type Row = Record<string, unknown>

export function createDb(file: string) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
  db.exec(SCHEMA)
  {
    const all = (sql: string) => db.prepare(sql).all() as Row[]
    const addColumn = (table: string, col: string, def: string) => {
      if (all(`PRAGMA table_info(${table})`).some((c) => c.name === col)) return false
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`)
      return true
    }
    const exec = (sql: string) => db.exec(sql)
    for (let v = Number((db.prepare('PRAGMA user_version').get() as Row).user_version); v < STEPS.length; v++) {
      db.exec('BEGIN')
      try { STEPS[v]({ exec, addColumn, all }); db.exec(`PRAGMA user_version = ${v + 1}`); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e }
    }
  }

  /** Reset on-success/on-failure routes that point at deleted columns to "stay". */
  function clearDanglingRoutes() {
    const exists = new Set((db.prepare('SELECT id FROM columns').all() as { id: number }[]).map((r) => r.id))
    const fixRoute = (route: number | null | undefined) => (route && exists.has(route) ? route : null)
    for (const c of db.prepare('SELECT id, trigger_json, verify_json FROM columns WHERE trigger_json IS NOT NULL OR verify_json IS NOT NULL').all() as { id: number; trigger_json: string | null; verify_json: string | null }[]) {
      if (c.trigger_json) {
        const t = JSON.parse(c.trigger_json) as Trigger
        const fixed = { ...t, onSuccess: fixRoute(t.onSuccess), onFailure: fixRoute(t.onFailure) }
        if (fixed.onSuccess !== t.onSuccess || fixed.onFailure !== t.onFailure)
          db.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?').run(JSON.stringify(fixed), c.id)
      }
      if (c.verify_json) {
        const v = JSON.parse(c.verify_json) as ColumnVerification
        const fixed = { ...v, onSuccess: fixRoute(v.onSuccess), onFailure: fixRoute(v.onFailure) }
        if (fixed.onSuccess !== v.onSuccess || fixed.onFailure !== v.onFailure)
          db.prepare('UPDATE columns SET verify_json = ? WHERE id = ?').run(JSON.stringify(fixed), c.id)
      }
    }
  }
  clearDanglingRoutes() // DBs from builds that left them behind

  const all = <T>(sql: string, ...p: (string | number | null)[]) => db.prepare(sql).all(...p) as T[]
  const get = <T>(sql: string, ...p: (string | number | null)[]) => db.prepare(sql).get(...p) as T | undefined
  const run = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).run(...p)
  const tx = <T>(fn: () => T): T => {
    db.exec('BEGIN')
    try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
  }
  // Drops legacy columns (the old events blob, log, prompt).
  const toRun = ({ events: _blob, log: _log, prompt: _prompt, ...r }: Row): Run => r as unknown as Run
  // Boards keep their checks as JSON in the row; callers get the parsed config, never the raw column.
  const toBoard = ({ verification_checks_json, ...b }: Row): Board => ({
    ...b,
    verification_required: Number(b.verification_required ?? 0),
    verification_checks: verification_checks_json ? JSON.parse(verification_checks_json as string) : []
  }) as Board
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
  const toTask = ({ pr_comment_drafts_json, ...r }: Row): Task => ({
    ...r,
    blocked_by: r.blocked_by ? String(r.blocked_by).split(',').map(Number) : [],
    blocked: !!r.blocked,
    resolved: !!r.resolved,
    pr_comment_drafts: pr_comment_drafts_json ? JSON.parse(pr_comment_drafts_json as string) : null
  }) as Task
  const toEpic = ({ draft_json, ...e }: Row): Epic => ({
    ...e,
    attention: (e.attention as Attention | null) ?? null,
    draft: draft_json ? JSON.parse(draft_json as string) : null
  }) as Epic
  const blockersOf = (taskId: number) =>
    all<{ blocked_by_id: number }>('SELECT blocked_by_id FROM task_deps WHERE task_id = ?', taskId).map((r) => r.blocked_by_id)
  const toColumn = ({ trigger_json, verify_json, ...c }: Row): Column =>
    ({
      ...c,
      // Load-time guard: an invalid persisted trigger (e.g. a full-auto fan-out) can never start.
      // Canonicalizing also repairs older one-runner JSON into the top-level-only shape.
      trigger: trigger_json ? canonicalTrigger(validateTriggerShape(JSON.parse(trigger_json as string))) : null,
      verify: verify_json ? JSON.parse(verify_json as string) : null
    }) as Column
  const toFanoutGroup = (r: Row): FanoutGroup => ({
    ...r,
    outcome: (r.outcome as FanoutOutcome | null) ?? null,
    combined_summary: (r.combined_summary as string | null) ?? null,
    last_run_id: r.last_run_id == null ? null : Number(r.last_run_id),
    routed_at: (r.routed_at as string | null) ?? null,
    finished_at: (r.finished_at as string | null) ?? null
  }) as FanoutGroup
  const renumber = (table: 'columns' | 'tasks', ids: number[]) =>
    ids.forEach((id, i) => run(`UPDATE ${table} SET position = ? WHERE id = ?`, i, id))
  /** The column's cards in order. Archived cards aren't in the ordering (the board hides them). */
  const taskIds = (columnId: number) =>
    all<{ id: number }>('SELECT id FROM tasks WHERE column_id = ? AND archived_at IS NULL ORDER BY position', columnId).map((r) => r.id)
  const columnIds = (boardId: number) =>
    all<{ id: number }>('SELECT id FROM columns WHERE board_id = ? ORDER BY position', boardId).map((r) => r.id)
  const mustTask = (id: number) => {
    const t = get<Row>(`${TASKS} WHERE t.id = ?`, id)
    if (!t) throw new Error(`Task ${id} not found`)
    return toTask(t)
  }

  return {
    close: () => db.close(),

    // settings
    getSettings(): Settings {
      const row = get<{ value: string }>("SELECT value FROM settings WHERE key = 'app'")
      const saved: Partial<Settings> = row ? JSON.parse(row.value) : {}
      return { ...DEFAULT_SETTINGS, ...saved, notifications: { ...DEFAULT_SETTINGS.notifications, ...saved.notifications } }
    },
    /** Missing keys fall back to the defaults. */
    saveSettings(s: Partial<Settings>) {
      run("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        JSON.stringify(s))
    },

    // boards
    listBoards: (): BoardSummary[] => all<Row>(`SELECT b.*,
      (SELECT count(*) FROM tasks t WHERE t.board_id = b.id AND t.attention IS NOT NULL AND t.archived_at IS NULL) +
      (SELECT count(*) FROM epics e WHERE e.board_id = b.id AND e.attention IS NOT NULL) AS attention,
      (SELECT count(*) FROM tasks t WHERE t.board_id = b.id AND t.attention = 'question' AND t.archived_at IS NULL) +
      (SELECT count(*) FROM epics e WHERE e.board_id = b.id AND e.attention = 'question') AS questions
      FROM boards b ORDER BY b.id`).map((r) => toBoard(r) as BoardSummary),
    /** Cards and epics wanting the user's attention, across boards: questions, then failures, then the rest. */
    inbox: () => all<InboxItem>(`SELECT * FROM (
        SELECT 'task' AS kind, t.id, t.board_id, b.name AS board_name, t.title, t.attention, c.name AS column_name,
          CASE t.attention
            WHEN 'question' THEN (SELECT r.question FROM runs r WHERE r.task_id = t.id AND r.question IS NOT NULL ORDER BY r.id DESC LIMIT 1)
            WHEN 'failed' THEN (SELECT r.summary FROM runs r WHERE r.task_id = t.id ORDER BY r.id DESC LIMIT 1)
          END AS detail
        FROM tasks t JOIN boards b ON b.id = t.board_id JOIN columns c ON c.id = t.column_id
        WHERE t.attention IS NOT NULL AND t.archived_at IS NULL
        UNION ALL
        SELECT 'epic', e.id, e.board_id, b.name, e.title, e.attention, NULL, NULL
        FROM epics e JOIN boards b ON b.id = e.board_id WHERE e.attention IS NOT NULL)
      ORDER BY CASE attention WHEN 'question' THEN 0 WHEN 'failed' THEN 1 ELSE 2 END, board_id, kind DESC, id DESC`),
    getBoard(id: number): BoardData {
      const row = get<Row>('SELECT * FROM boards WHERE id = ?', id)
      if (!row) throw new Error(`Board ${id} not found`)
      return {
        board: toBoard(row),
        columns: all<Row>('SELECT * FROM columns WHERE board_id = ? ORDER BY position', id).map(toColumn),
        tasks: all<Row>(`${TASKS} WHERE t.board_id = ? ORDER BY t.column_id, t.position`, id).map(toTask),
        epics: all<Row>('SELECT * FROM epics WHERE board_id = ? ORDER BY id', id).map(toEpic)
      }
    },
    createBoard(name: string, repoPath: string, baseBranch: string, defaultHarness: string, finishMode: FinishMode = 'merge'): number {
      return tx(() => {
        const id = Number(run('INSERT INTO boards (name, repo_path, base_branch, finish_mode) VALUES (?, ?, ?, ?)',
          name, repoPath, baseBranch, finishMode).lastInsertRowid)
        const cols = defaultColumns(defaultHarness)
        // The done column finishes cards that reach it.
        const ids = cols.map((c, i) => Number(run('INSERT INTO columns (board_id, name, position, is_done, finish_on_enter) VALUES (?, ?, ?, ?, ?)',
          id, c.name, i, c.is_done ?? 0, c.is_done ?? 0).lastInsertRowid))
        // Chain the pipeline: on success, each ⚡ column moves the card to the next column (… → Review → Done); a failed Review goes back to Build.
        cols.forEach((c, i) => {
          if (c.trigger) run('UPDATE columns SET trigger_json = ? WHERE id = ?',
            JSON.stringify({ ...c.trigger, onSuccess: ids[i + 1] ?? null, onFailure: c.failBack ? ids[i - 1] : null }), ids[i])
        })
        return id
      })
    },
    renameBoard: (id: number, name: string) => void run('UPDATE boards SET name = ? WHERE id = ?', name, id),
    updateBoardBase: (id: number, branch: string) => void run('UPDATE boards SET base_branch = ? WHERE id = ?', branch, id),
    setFinishMode: (id: number, mode: FinishMode) => void run('UPDATE boards SET finish_mode = ? WHERE id = ?', mode, id),
    getVerificationConfig(boardId: number): BoardVerificationConfig {
      const row = get<{ verification_required: number; verification_checks_json: string }>(
        'SELECT verification_required, verification_checks_json FROM boards WHERE id = ?', boardId)
      return {
        verification_required: Number(row?.verification_required ?? 0),
        verification_checks: row?.verification_checks_json ? JSON.parse(row.verification_checks_json) : []
      }
    },
    setVerificationConfig(boardId: number, config: BoardVerificationConfig) {
      tx(() => {
        if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
        run('UPDATE boards SET verification_required = ?, verification_checks_json = ? WHERE id = ?',
          config.verification_required ? 1 : 0, JSON.stringify(config.verification_checks), boardId)
      })
    },
    deleteBoard: (id: number) => tx(() => {
      run('DELETE FROM tasks WHERE board_id = ?', id) // tasks reference columns; delete them first
      run('DELETE FROM boards WHERE id = ?', id)
    }),

    // columns
    getColumn(id: number): Column | undefined {
      const r = get<Row>('SELECT * FROM columns WHERE id = ?', id)
      return r && toColumn(r)
    },
    addColumn(boardId: number, name: string): number {
      const pos = columnIds(boardId).length
      return Number(run('INSERT INTO columns (board_id, name, position) VALUES (?, ?, ?)', boardId, name, pos).lastInsertRowid)
    },
    updateColumn(id: number, patch: { name?: string; is_done?: number; finish_on_enter?: number; trigger?: Trigger | null; verify?: ColumnVerification | null }) {
      const raw = get<Row>('SELECT * FROM columns WHERE id = ?', id)
      if (!raw) throw new Error(`Column ${id} not found`)
      const current = toColumn(raw)
      // Validate the final state, not the individual writes: a mode switch is atomic even when the patch sets both.
      const trigger = patch.trigger !== undefined ? patch.trigger : current.trigger
      if (trigger) validateTriggerShape(trigger) // never persist a full-auto fan-out, even from an internal caller
      const verify = patch.verify !== undefined ? patch.verify : current.verify
      const finishOnEnter = patch.finish_on_enter !== undefined ? (patch.finish_on_enter ? 1 : 0) : current.finish_on_enter
      if (trigger && verify) throw new Error('A column cannot both run an agent and verification')
      if (verify && finishOnEnter) throw new Error('A verification column cannot finish cards on entry')
      if (verify) {
        for (const route of [verify.onSuccess, verify.onFailure]) {
          if (route !== null && !get('SELECT 1 FROM columns WHERE id = ? AND board_id = ?', route, current.board_id)) {
            throw new Error(`Verification route ${route} is not a column on this board`)
          }
        }
      }
      if (patch.name !== undefined) run('UPDATE columns SET name = ? WHERE id = ?', patch.name, id)
      if (patch.is_done !== undefined) run('UPDATE columns SET is_done = ? WHERE id = ?', patch.is_done ? 1 : 0, id)
      if (patch.finish_on_enter !== undefined) run('UPDATE columns SET finish_on_enter = ? WHERE id = ?', patch.finish_on_enter ? 1 : 0, id)
      if (patch.trigger !== undefined)
        run('UPDATE columns SET trigger_json = ? WHERE id = ?', patch.trigger ? JSON.stringify(canonicalTrigger(patch.trigger)) : null, id)
      if (patch.verify !== undefined)
        run('UPDATE columns SET verify_json = ? WHERE id = ?', patch.verify ? JSON.stringify(patch.verify) : null, id)
    },
    deleteColumn(id: number) {
      if (get('SELECT 1 FROM tasks WHERE column_id = ?', id)) throw new Error('Move or delete the tasks in this column first (archived ones too)')
      tx(() => {
        const col = get<{ board_id: number }>('SELECT board_id FROM columns WHERE id = ?', id)
        run('DELETE FROM columns WHERE id = ?', id)
        if (col) renumber('columns', columnIds(col.board_id))
        clearDanglingRoutes() // other columns may route to the deleted one
      })
    },
    moveColumn(id: number, toIndex: number) {
      tx(() => {
        const col = get<{ board_id: number }>('SELECT board_id FROM columns WHERE id = ?', id)
        if (!col) throw new Error(`Column ${id} not found`)
        const ids = columnIds(col.board_id).filter((x) => x !== id)
        ids.splice(Math.max(0, Math.min(toIndex, ids.length)), 0, id)
        renumber('columns', ids)
      })
    },

    // tasks
    getTask: mustTask,
    createTask(boardId: number, columnId: number, title: string, description = ''): number {
      if (get<{ board_id: number }>('SELECT board_id FROM columns WHERE id = ?', columnId)?.board_id !== boardId)
        throw new Error('Column is not on this board')
      return Number(run('INSERT INTO tasks (board_id, column_id, position, title, description) VALUES (?, ?, ?, ?, ?)',
        boardId, columnId, taskIds(columnId).length, title, description).lastInsertRowid)
    },
    updateTask(id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null }) {
      if (patch.title !== undefined) run('UPDATE tasks SET title = ? WHERE id = ?', patch.title, id)
      if (patch.description !== undefined) run('UPDATE tasks SET description = ? WHERE id = ?', patch.description, id)
      if (patch.harness !== undefined) run('UPDATE tasks SET harness = ? WHERE id = ?', patch.harness, id)
      if (patch.model !== undefined) run('UPDATE tasks SET model = ? WHERE id = ?', patch.model, id)
      if (patch.epic_id !== undefined) {
        if (patch.epic_id !== null && get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', patch.epic_id)?.board_id !== mustTask(id).board_id)
          throw new Error('Epic is not on this board')
        run('UPDATE tasks SET epic_id = ? WHERE id = ?', patch.epic_id, id)
      }
    },

    // dependencies
    /** Replace a task's blockers. Refuses other boards and cycles. */
    setBlockers(taskId: number, ids: number[]) {
      const t = mustTask(taskId)
      const unique = [...new Set(ids)]
      for (const b of unique) {
        if (b === taskId) throw new Error('A task cannot block itself')
        if (mustTask(b).board_id !== t.board_id) throw new Error('Blocker is on another board')
        // Cycle: taskId must not be reachable from b by following blocked_by edges.
        const seen = new Set<number>()
        const stack = [b]
        while (stack.length) {
          const x = stack.pop()!
          if (x === taskId) throw new Error(`"${mustTask(b).title}" already depends on this task`)
          if (!seen.has(x)) { seen.add(x); stack.push(...blockersOf(x)) }
        }
      }
      tx(() => {
        run('DELETE FROM task_deps WHERE task_id = ?', taskId)
        for (const b of unique) run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', taskId, b)
        run('UPDATE tasks SET auto_start = ? WHERE id = ?', unique.length ? 1 : 0, taskId) // a blocked task starts when unblocked
      })
    },
    /** True while any blocker is unresolved. */
    isBlocked: (taskId: number) => !!get(`SELECT 1 FROM tasks t WHERE t.id = ? AND EXISTS (${UNRESOLVED_BLOCKER})`, taskId),
    /**
     * Auto-start tasks ready to go: no unresolved blocker, parked in a column with neither an agent nor
     * verification (not a done column), and not already queued/running/waiting.
     */
    readyToAdvance: () => all<{ id: number }>(
      `SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id
       WHERE t.auto_start = 1 AND c.trigger_json IS NULL AND c.verify_json IS NULL AND c.is_done = 0 AND t.status NOT IN ('queued', 'running', 'waiting')
         AND NOT EXISTS (${UNRESOLVED_BLOCKER})
       ORDER BY t.id`).map((r) => r.id),
    /** First column to the right of `position` that has a runnable stage (an agent trigger or verification). */
    nextTriggerColumn(boardId: number, position: number): Column | undefined {
      const r = get<Row>('SELECT * FROM columns WHERE board_id = ? AND position > ? AND (trigger_json IS NOT NULL OR verify_json IS NOT NULL) ORDER BY position LIMIT 1',
        boardId, position)
      return r && toColumn(r)
    },

    // epics
    getEpic(id: number): Epic | undefined {
      const r = get<Row>('SELECT * FROM epics WHERE id = ?', id)
      return r && toEpic(r)
    },
    createEpic(boardId: number, title: string, description: string, color: string): number {
      return Number(run('INSERT INTO epics (board_id, title, description, color) VALUES (?, ?, ?, ?)',
        boardId, title, description, color).lastInsertRowid)
    },
    updateEpic(id: number, patch: { title?: string; description?: string; color?: string }) {
      if (patch.title !== undefined) run('UPDATE epics SET title = ? WHERE id = ?', patch.title, id)
      if (patch.description !== undefined) run('UPDATE epics SET description = ? WHERE id = ?', patch.description, id)
      if (patch.color !== undefined) run('UPDATE epics SET color = ? WHERE id = ?', patch.color, id)
    },
    /** Tasks stay on the board, without an epic. */
    deleteEpic: (id: number) => tx(() => {
      run('UPDATE tasks SET epic_id = NULL WHERE epic_id = ?', id)
      run('DELETE FROM epics WHERE id = ?', id)
    }),
    setEpicDraft: (id: number, draft: DraftTask[] | null) =>
      void run('UPDATE epics SET draft_json = ? WHERE id = ?', draft ? JSON.stringify(draft) : null, id),
    setEpicState(id: number, patch: { attention?: Attention | null }) {
      if (patch.attention !== undefined) run('UPDATE epics SET attention = ? WHERE id = ?', patch.attention, id)
    },
    /** Approve a breakdown: create its tasks (first column, in order) with their dependencies. Returns the new ids. */
    createTasksFromDraft(epicId: number, draft: DraftTask[]): number[] {
      /** Draft index `b` is a valid blocker of task `i`: an earlier task in the draft. */
      const earlier = (b: number, i: number) => Number.isInteger(b) && b >= 0 && b < i
      return tx(() => {
        const epic = get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', epicId)
        if (!epic) throw new Error(`Epic ${epicId} not found`)
        // The first column with neither an agent nor verification (Backlog): a leading ⚡/verification column
        // (Ad-hoc) would start them all at once.
        const first = get<{ id: number }>('SELECT id FROM columns WHERE board_id = ? AND trigger_json IS NULL AND verify_json IS NULL AND is_done = 0 ORDER BY position LIMIT 1',
          epic.board_id)?.id ?? columnIds(epic.board_id)[0]
        if (first === undefined) throw new Error('The board has no columns')
        const ids = draft.map((t, i) => Number(run(
          'INSERT INTO tasks (board_id, epic_id, column_id, position, title, description, auto_start) VALUES (?, ?, ?, ?, ?, ?, ?)',
          epic.board_id, epicId, first, taskIds(first).length, t.title, t.description,
          t.blockedBy.some((b) => earlier(b, i)) ? 1 : 0).lastInsertRowid))
        draft.forEach((t, i) => {
          for (const b of new Set(t.blockedBy)) {
            if (earlier(b, i)) run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', ids[i], ids[b])
          }
        })
        run('UPDATE epics SET draft_json = NULL WHERE id = ?', epicId)
        return ids
      })
    },
    // Internal fields, written by the runner and the finisher.
    /** Change a task's status; throws on a change the lifecycle doesn't allow (a bug). */
    setStatus(id: number, to: TaskStatus) {
      const from = mustTask(id).status
      if (!NEXT_STATUS[from].includes(to)) throw new Error(`Task ${id}: status can't change ${from} → ${to}`)
      run('UPDATE tasks SET status = ? WHERE id = ?', to, id)
    },
    setTaskState(id: number, patch: {
      branch?: string; worktree_path?: string | null
      merged_at?: string | null; merge_base?: string | null; pr_url?: string | null; pr_number?: number | null; finish_error?: string | null
      published_at?: string | null; finished_at?: string | null
      auto_start?: number; attention?: Attention | null; failure_bounces?: number
    }) {
      for (const [k, v] of Object.entries(patch)) run(`UPDATE tasks SET ${k} = ? WHERE id = ?`, v, id)
    },
    findTaskByPr(boardId: number, prNumber: number): Task | undefined {
      const row = get<{ id: number }>('SELECT * FROM tasks WHERE board_id = ? AND pr_number = ? LIMIT 1', boardId, prNumber)
      return row ? this.getTask(row.id) : undefined
    },
    setPrCommentDrafts(taskId: number, drafts: PrCommentDraft[] | null) {
      mustTask(taskId)
      run('UPDATE tasks SET pr_comment_drafts_json = ? WHERE id = ?', drafts && drafts.length > 0 ? JSON.stringify(drafts) : null, taskId)
    },
    updatePrCommentDraft(taskId: number, draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }): PrCommentDraft[] {
      const task = mustTask(taskId)
      const current = task.pr_comment_drafts ?? []
      const next = applyPrCommentDraftPatch(current, draftId, patch)
      run('UPDATE tasks SET pr_comment_drafts_json = ? WHERE id = ?', next.length > 0 ? JSON.stringify(next) : null, taskId)
      return next
    },
    deleteTask(id: number) {
      tx(() => {
        const t = mustTask(id)
        run('DELETE FROM tasks WHERE id = ?', id)
        renumber('tasks', taskIds(t.column_id))
      })
    },
    /** Move a task to `columnId` at `index`; returns the column it came from. */
    moveTask(id: number, columnId: number, index: number): number {
      return tx(() => {
        const t = mustTask(id)
        const target = get<{ board_id: number }>('SELECT board_id FROM columns WHERE id = ?', columnId)
        if (!target || target.board_id !== t.board_id) throw new Error('Target column is not on this board')
        if (t.column_id !== columnId) renumber('tasks', taskIds(t.column_id).filter((x) => x !== id))
        const ids = taskIds(columnId).filter((x) => x !== id)
        ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id)
        run('UPDATE tasks SET column_id = ?, archived_at = NULL WHERE id = ?', columnId, id) // moving restores an archived card
        renumber('tasks', ids)
        return t.column_id
      })
    },

    /** Archive a done column's cards (not ones with a session queued, running or waiting). Returns how many. */
    archiveDone(columnId: number): number {
      return tx(() => {
        const col = get<{ is_done: number }>('SELECT is_done FROM columns WHERE id = ?', columnId)
        if (!col?.is_done) throw new Error('Only a done column can be archived')
        const n = Number(run(`UPDATE tasks SET archived_at = datetime('now'), attention = NULL
          WHERE column_id = ? AND archived_at IS NULL AND status NOT IN ('queued', 'running', 'waiting')`, columnId).changes)
        renumber('tasks', taskIds(columnId))
        return n
      })
    },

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
    createRun(r: Pick<Run, 'task_id' | 'column_id' | 'harness' | 'model'> & Partial<Pick<Run, 'fanout_group_id' | 'runner_index' | 'runner_label'>>): number {
      // prompt '' keeps older DBs (prompt NOT NULL, no default) working
      const id = Number(run("INSERT INTO runs (task_id, column_id, harness, model, prompt, fanout_group_id, runner_index, runner_label) VALUES (?, ?, ?, ?, '', ?, ?, ?)",
        r.task_id, r.column_id, r.harness, r.model, r.fanout_group_id ?? null, r.runner_index ?? null, r.runner_label ?? null).lastInsertRowid)
      if (r.fanout_group_id != null) {
        run('UPDATE fanout_groups SET last_run_id = ? WHERE id = ? AND (last_run_id IS NULL OR last_run_id < ?)', id, r.fanout_group_id, id)
      }
      return id
    },
    /** Reopen a finished session so "Run again" continues it. */
    reopenRun: (id: number) => void run('UPDATE runs SET ended_at = NULL, ok = NULL, summary = NULL WHERE id = ?', id),
    setRunSession: (id: number, sessionId: string) => void run('UPDATE runs SET session_id = ? WHERE id = ?', sessionId, id),
    appendEvent: (id: number, e: SessionEvent) => void run('INSERT INTO run_events (run_id, event) VALUES (?, ?)', id, JSON.stringify(e)),
    /** A session's transcript (kept off Run: listing runs must stay cheap however long the transcripts get). */
    runEvents: (id: number): SessionEvent[] =>
      all<{ event: string }>('SELECT event FROM run_events WHERE run_id = ? ORDER BY id', id).map((e) => JSON.parse(e.event) as SessionEvent),
    finishRun(id: number, ok: boolean, summary: string) {
      run("UPDATE runs SET ended_at = datetime('now'), ok = ?, summary = ? WHERE id = ?", ok ? 1 : 0, summary, id)
    },
    listRuns: (taskId: number): Run[] =>
      all<Row>('SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC', taskId).map(toRun),
    /** Latest session of a task in a column (for "Run again"). */
    lastRun(taskId: number, columnId: number): Run | undefined {
      const r = get<Row>('SELECT * FROM runs WHERE task_id = ? AND column_id = ? ORDER BY id DESC LIMIT 1', taskId, columnId)
      return r && toRun(r)
    },
    /** Pause/unpause a session on a question for the user. */
    setRunQuestion: (id: number, question: string | null) => void run('UPDATE runs SET question = ? WHERE id = ?', question, id),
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
    listArtifacts: (taskId: number) => all<Artifact>('SELECT * FROM artifacts WHERE task_id = ? ORDER BY name', taskId),
    /** Save an artifact that isn't tied to a session run (e.g. a generated review guide); reuses the task's latest run. */
    upsertArtifact(taskId: number, name: string, content: string) {
      const task = mustTask(taskId)
      const runId = get<{ id: number }>('SELECT id FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId)?.id ??
        Number(run("INSERT INTO runs (task_id, column_id, harness, model, prompt) VALUES (?, ?, ?, ?, '')",
          taskId, task.column_id, task.harness ?? '', task.model ?? '').lastInsertRowid)
      run(`INSERT INTO artifacts (task_id, run_id, column_id, name, content) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(task_id, name) DO UPDATE SET content = excluded.content, run_id = excluded.run_id,
             column_id = excluded.column_id, updated_at = datetime('now')`,
        taskId, runId, task.column_id, name, content)
    },

    listReviewComments(taskId: number) {
      return all<{
        id: string
        task_id: number
        step_id: string
        file: string | null
        line: number | null
        body: string
        created_at: string
      }>('SELECT * FROM review_comments WHERE task_id = ? ORDER BY created_at, id', taskId).map((r) => ({
        id: r.id,
        author: 'user' as const,
        stepId: r.step_id,
        file: r.file ?? undefined,
        line: r.line ?? undefined,
        body: r.body,
        createdAt: r.created_at
      }))
    },
    addReviewComment(taskId: number, stepId: string, body: string, file?: string, line?: number) {
      mustTask(taskId)
      const id = `uc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      run(
        'INSERT INTO review_comments (id, task_id, step_id, file, line, body) VALUES (?, ?, ?, ?, ?, ?)',
        id,
        taskId,
        stepId,
        file ?? null,
        line ?? null,
        body
      )
      return get<{
        id: string
        task_id: number
        step_id: string
        file: string | null
        line: number | null
        body: string
        created_at: string
      }>('SELECT * FROM review_comments WHERE id = ?', id)!
    },
    deleteReviewComment(id: string) {
      run('DELETE FROM review_comments WHERE id = ?', id)
    },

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
    /** After a restart: close runs that were cut off. Queued tasks stay queued. */
    recover() {
      tx(() => {
        // A group interrupted mid-run has no trustworthy fan-in result. Never route it after restart.
        run("UPDATE fanout_groups SET status = 'interrupted', outcome = 'failed', finished_at = datetime('now') WHERE status = 'running' AND routed_at IS NULL")
        // Sessions paused on a question stay open: the answer resumes them.
        run("UPDATE runs SET ended_at = datetime('now'), ok = 0, summary = 'Interrupted (app closed)' WHERE ended_at IS NULL AND question IS NULL")
        // An interrupted verification has no trustworthy result: close it as not_run, keeping its evidence.
        run("UPDATE verification_runs SET ended_at = datetime('now'), outcome = 'not_run', exit_code = NULL WHERE ended_at IS NULL")
        run("UPDATE tasks SET status = 'failed' WHERE status = 'running'")
      })
    },

    // queue: tasks with status 'queued', first in first out
    /** `resume`: continue the column's last session; `message`: its first turn (the user's answer). */
    enqueue(taskId: number, resume: boolean, message: string | null = null) {
      mustTask(taskId) // every status may be queued (see NEXT_STATUS)
      run(`UPDATE tasks SET status = 'queued', attention = NULL, queued_at = (SELECT COALESCE(MAX(queued_at), 0) + 1 FROM tasks),
           queued_resume = ?, queued_message = ? WHERE id = ?`, resume ? 1 : 0, message, taskId)
    },
    queued: () => all<{ id: number; queued_resume: number; queued_message: string | null }>(
      "SELECT id, queued_resume, queued_message FROM tasks WHERE status = 'queued' ORDER BY queued_at, id"
    ).map((r) => ({ taskId: r.id, resume: r.queued_resume === 1, message: r.queued_message ?? undefined }))
  }
}

export type Db = ReturnType<typeof createDb>
