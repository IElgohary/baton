import { DatabaseSync } from 'node:sqlite'
import { ADHOC_PROMPT, canonicalTrigger, validateTriggerShape } from '../shared/columns'
import type { Breakdown, OverviewEpicItem, OverviewItem, OverviewResponse, OverviewSection, OverviewTaskItem, Artifact, Attachment, AttachmentScope, Attention, InboxItem, Board, BoardData, BoardScript, BoardScriptConfig, BoardSummary, BoardVerificationConfig, Column, ColumnScript, ColumnVerification, DraftTask, Epic, FanoutGroup, FanoutOutcome, FanoutStatus, FinishMode, PrCommentDraft, PrCommentDraftStatus, Run, SessionEvent, Settings, SharedColumnRole, Task, TaskBlocker, TaskStatus, TaskVerificationOverride, TaskVerificationOverrideInput, Trigger, VerificationCheck, VerificationEvidence, VerificationOutcome, VerificationOutput, VerificationOutputInput, VerificationOverride, VerificationOverrideInput, VerificationRun, VerificationRunInput, Workflow } from '../shared/types'
import { defaultWorkflow } from '../shared/workflows'
import { deriveEpicStatus } from '../shared/epicStatus'
import { applyPrCommentDraftPatch } from './prs'
import { blockerSummary } from '../shared/blockers'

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
type Step = (h: {
  exec: (sql: string) => void
  addColumn: (table: string, col: string, def: string) => boolean
  all: (sql: string, ...p: (string | number | null)[]) => Row[]
  run: (sql: string, ...p: (string | number | null)[]) => void
}) => void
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
  // 13: file attachments (photos and documents) on tasks, epics, and queued/sent user turns
  ({ exec, addColumn }) => {
    exec(`CREATE TABLE IF NOT EXISTS attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
      epic_id INTEGER REFERENCES epics(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,
      name TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      size INTEGER NOT NULL,
      storage_key TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS attachments_task_scope ON attachments (task_id, scope, id);
    CREATE INDEX IF NOT EXISTS attachments_epic_scope ON attachments (epic_id, scope, id);`)
    addColumn('tasks', 'queued_attachments_json', 'TEXT')
  },
  // 14: notify-mode combined epic worktree (all finished task branches merged into one folder)
  ({ addColumn }) => { addColumn('epics', 'worktree_path', 'TEXT') },
  // 15: deterministic board verification: config, evidence tied to a revision, and attributed human overrides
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
  // 16: opt-in deterministic verification steps on columns, with their own on-success/on-failure routes
  ({ addColumn }) => { addColumn('columns', 'verify_json', 'TEXT') },
  // 17: task-scoped human overrides of the board's verification gate, bound to one clean revision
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
  // 18: verification evidence is task-scoped: a run belongs to the checkout it verified, never to the whole board
  ({ addColumn, exec }) => {
    // Nullable on purpose: runs recorded before this migration have no trustworthy task attribution.
    addColumn('verification_runs', 'task_id', 'INTEGER')
    exec('CREATE INDEX IF NOT EXISTS verification_runs_task ON verification_runs (task_id, check_id, id)')
  },
  // 19: the stock Build prompt shows the latest non-passing verification output
  ({ all, run }) => {
    for (const row of all("SELECT id, trigger_json FROM columns WHERE name = 'Build' AND trigger_json IS NOT NULL")) {
      const trigger = JSON.parse(String(row.trigger_json)) as Trigger
      if (trigger.prompt !== LEGACY_STOCK_BUILD_PROMPT) continue
      // Only the prompt changes: harness, model, permissions and routes are preserved.
      run('UPDATE columns SET trigger_json = ? WHERE id = ?',
        JSON.stringify({ ...trigger, prompt: VERIFICATION_STOCK_BUILD_PROMPT }), Number(row.id))
    }
  },
  // 20: a paused environment block, with its failing check and bounded evidence, persisted on the card
  ({ addColumn }) => { addColumn('tasks', 'blocker_json', 'TEXT') },
  // 21: multiple workflows per board. Backlog and Done stay shared; every other column belongs to one workflow.
  ({ addColumn, exec, all }) => {
    addColumn('columns', 'workflow_id', 'INTEGER')
    addColumn('columns', 'shared_role', 'TEXT')
    addColumn('tasks', 'workflow_id', 'INTEGER')
    exec(`CREATE TABLE IF NOT EXISTS workflows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      entry_column_id INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS workflows_board ON workflows (board_id);`)

    for (const board of all('SELECT id FROM boards')) {
      const boardId = Number(board.id)
      if (all('SELECT 1 FROM workflows WHERE board_id = ?', boardId).length) continue
      const cols = all('SELECT id, name, position, is_done FROM columns WHERE board_id = ? ORDER BY position, id', boardId)
      if (!cols.length) continue
      const byName = (name: string) => cols.find((c) => String(c.name).toLowerCase() === name)
      const done = cols.find((c) => Number(c.is_done) === 1) ?? byName('done')
      const backlog = byName('backlog') ?? cols.find((c) => c.id !== done?.id && !Number(c.is_done)) ?? cols.find((c) => c.id !== done?.id)
      if (backlog) exec(`UPDATE columns SET shared_role = 'backlog', workflow_id = NULL WHERE id = ${Number(backlog.id)}`)
      if (done) exec(`UPDATE columns SET shared_role = 'done', workflow_id = NULL WHERE id = ${Number(done.id)}`)

      const exclusive = cols.filter((c) => c.id !== backlog?.id && c.id !== done?.id)
      let entry = byName('plan') ?? exclusive[0]
      if (!entry) {
        // A board with only shared columns still needs a workflow entry: add a Plan stage at the end.
        const position = Number((all('SELECT COALESCE(MAX(position), -1) AS p FROM columns WHERE board_id = ?', boardId)[0]?.p ?? -1)) + 1
        exec(`INSERT INTO columns (board_id, name, position) VALUES (${boardId}, 'Plan', ${position})`)
        const id = Number(all('SELECT last_insert_rowid() AS id')[0].id)
        entry = { id, name: 'Plan', position, is_done: 0 }
        exclusive.push(entry)
      }
      exec(`INSERT INTO workflows (board_id, name, entry_column_id) VALUES (${boardId}, 'Default', ${Number(entry.id)})`)
      const workflowId = Number(all('SELECT last_insert_rowid() AS id')[0].id)
      for (const c of exclusive) exec(`UPDATE columns SET workflow_id = ${workflowId}, shared_role = NULL WHERE id = ${Number(c.id)}`)
      exec(`UPDATE tasks SET workflow_id = ${workflowId} WHERE board_id = ${boardId} AND workflow_id IS NULL`)
    }
  },
  // 22: parallel read-only fan-out groups and the run metadata that ties child sessions to them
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
  },
  // 23: board verification checks become generic board scripts; verify columns become script columns.
  // Canonical fields are additive: the old JSON columns stay for rollback/debugging, while every read and write
  // uses the script fields. Existing columns are copied without scriptIds, so they keep running every script.
  ({ addColumn, all, run }) => {
    addColumn('boards', 'scripts_required', 'INTEGER NOT NULL DEFAULT 0')
    addColumn('boards', 'scripts_json', "TEXT NOT NULL DEFAULT '[]'")
    addColumn('columns', 'script_json', 'TEXT')
    for (const board of all('SELECT id, verification_required, verification_checks_json, scripts_json FROM boards')) {
      const boardId = Number(board.id)
      const legacy = String(board.verification_checks_json ?? '[]')
      const scripts = String(board.scripts_json ?? '[]')
      const legacyChecks = (() => { try { return JSON.parse(legacy) as unknown[] } catch { return [] } })()
      const currentScripts = (() => { try { return JSON.parse(scripts) as unknown[] } catch { return [] } })()
      // Prefer an already-canonical script list; otherwise seed it from the legacy checks exactly once.
      if (!currentScripts.length && legacyChecks.length) run('UPDATE boards SET scripts_json = ? WHERE id = ?', legacy, boardId)
      run('UPDATE boards SET scripts_required = ? WHERE id = ?', Number(board.verification_required ?? 0) ? 1 : 0, boardId)
    }
    for (const column of all('SELECT id, verify_json, script_json FROM columns WHERE verify_json IS NOT NULL OR script_json IS NOT NULL')) {
      if (column.script_json == null && column.verify_json != null) {
        run('UPDATE columns SET script_json = ? WHERE id = ?', String(column.verify_json), Number(column.id))
      }
    }
    // The stock Build prompt now talks about scripts; custom prompts (including the old alias) stay untouched.
    for (const row of all("SELECT id, trigger_json FROM columns WHERE name = 'Build' AND trigger_json IS NOT NULL")) {
      const trigger = JSON.parse(String(row.trigger_json)) as Trigger
      if (trigger.prompt !== VERIFICATION_STOCK_BUILD_PROMPT) continue
      run('UPDATE columns SET trigger_json = ? WHERE id = ?',
        JSON.stringify({ ...trigger, prompt: STOCK_BUILD_PROMPT }), Number(row.id))
    }
  },
  // 24: board-local task numbers (the global id stays the internal handle) and a per-board counter
  ({ exec, addColumn }) => {
    const added = addColumn('tasks', 'number', 'INTEGER')
    addColumn('boards', 'next_task_number', 'INTEGER NOT NULL DEFAULT 1')
    if (added) {
      // Existing cards are numbered 1..n per board, in creation (id) order. Never rewrite existing numbers.
      exec(`UPDATE tasks SET number = (SELECT count(*) FROM tasks t2 WHERE t2.board_id = tasks.board_id AND t2.id <= tasks.id)`)
      exec(`UPDATE boards SET next_task_number = COALESCE((SELECT max(number) FROM tasks WHERE tasks.board_id = boards.id), 0) + 1`)
    }
    exec('CREATE UNIQUE INDEX IF NOT EXISTS tasks_board_number ON tasks (board_id, number)')
  },
  // 25: the checkout a run finished on (worktree, branch, HEAD)
  ({ addColumn }) => {
    addColumn('runs', 'worktree', 'TEXT')
    addColumn('runs', 'branch', 'TEXT')
    addColumn('runs', 'head_sha', 'TEXT')
  },
  // 26: an automatic Review -> Build bounce resumes the original builder instead of starting fresh
  ({ addColumn }) => { addColumn('tasks', 'queued_correction', 'INTEGER NOT NULL DEFAULT 0') }
]

/**
 * The task lifecycle: which status may follow which. Only the runner changes statuses (and recover(), after a
 * restart: running → failed). queued = waiting for a free slot (or for its blockers); waiting = paused on a question.
 */
const NEXT_STATUS: Record<TaskStatus, TaskStatus[]> = {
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
const resolved = (x: string) => `(${x}.status = 'succeeded' OR (SELECT is_done FROM columns WHERE id = ${x}.column_id) = 1)`
/** SQL: a blocker of task `t` that isn't resolved yet. The one definition of "blocked", for the runner and the UI. */
const UNRESOLVED_BLOCKER = `SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.blocked_by_id WHERE d.task_id = t.id AND NOT ${resolved('b')}`

/** Tasks with their artifact count, attachment count, blockers, and blocked/resolved state. */
const TASKS = `SELECT t.*, (SELECT count(*) FROM artifacts a WHERE a.task_id = t.id) AS artifacts,
  (SELECT count(*) FROM attachments at WHERE at.task_id = t.id AND at.scope = 'task') AS attachment_count,
  (SELECT group_concat(blocked_by_id) FROM task_deps d WHERE d.task_id = t.id) AS blocked_by,
  EXISTS (${UNRESOLVED_BLOCKER}) AS blocked, ${resolved('t')} AS resolved FROM tasks t`

const DEFAULT_SETTINGS: Settings = {
  maxConcurrency: 3, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 3, binPaths: {}, remoteAccess: false,
  notifications: { question: true, done: true, failed: true, finished: true, epic: true, blocked: true }
}

/** The Build prompt shipped before verification output was available; the migration recognizes exactly this text. */
export const LEGACY_STOCK_BUILD_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.'

/** The verification-era stock Build prompt (still recognized and upgraded by the script migration). */
export const VERIFICATION_STOCK_BUILD_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nLatest non-passing verification checks (empty when the last checks passed):\n{{verification.output}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.'

/** The stock Build prompt, including the latest non-passing script evidence for this card. */
export const STOCK_BUILD_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nLatest non-passing scripts (empty when the last scripts passed):\n{{script.output}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.'

/** Default columns for a new board. Triggers use `harness` (the first registered one). Each ⚡ column sends successes to the next
 * column; a `failBack` column sends failures to the previous one (a failed review goes back to Build). */
function defaultColumns(harness: string): { name: string; is_done?: number; trigger?: Trigger; failBack?: true; shared_role?: SharedColumnRole }[] {
  const t = (permission: Trigger['permission'], prompt: string): Trigger =>
    ({ harness, model: '', permission, prompt, onSuccess: null, onFailure: null })
  return [
    { name: 'Backlog', shared_role: 'backlog' },
    { name: 'Plan', trigger: t('read',
      'Task: {{task.title}}\n\n{{task.description}}\n\nInvestigate the repository and write a concise, step-by-step implementation plan for this task. Save the full plan as an artifact named plan.md. Ask me if a requirement is unclear.') },
    { name: 'Build', trigger: t('full', STOCK_BUILD_PROMPT) },
    { name: 'Review', failBack: true, trigger: t('read',
      'Task: {{task.title}}\n\n{{task.description}}\n\nReview these changes (branch {{branch}} vs {{base}}). Read the surrounding code as needed. ' +
      'Save a structured step-by-step review guide as an artifact named review-guide.json with shape: ' +
      '{"summary":"...","steps":[{"id":"step-1","title":"...","description":"...","files":["path/to/file"],"hunks":[{"file":"path/to/file","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path/to/file","line":10,"severity":"info|warning|issue","body":"..."}]}]}. ' +
      'Also save your findings as an artifact named review.md: bugs, risks and missing pieces, concisely (or "No issues found."). ' +
      'If anything must be fixed before merging, end with [FAILED] and a one-line summary, and the task goes back to Build. ' +
      'Do not fail over style nits or optional suggestions.\n\n{{diff}}') },
    { name: 'Done', is_done: 1, shared_role: 'done' },
    // Where verify cards and one-off tasks wait. Last on purpose: auto-start moves cards to the next ⚡ column to
    // the right of Backlog, which must stay Plan.
    { name: 'Ad-hoc', trigger: t('full', ADHOC_PROMPT) }
  ]
}

type Row = Record<string, unknown>

export interface StoredAttachment extends Attachment {
  storage_key: string
}

export function createDb(file: string) {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
  db.exec(SCHEMA)
  {
    const all = (sql: string, ...p: (string | number | null)[]) => db.prepare(sql).all(...p) as Row[]
    const addColumn = (table: string, col: string, def: string) => {
      if (all(`PRAGMA table_info(${table})`).some((c) => c.name === col)) return false
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`)
      return true
    }
    const exec = (sql: string) => db.exec(sql)
    const run = (sql: string, ...p: (string | number | null)[]) => { db.prepare(sql).run(...p) }
    for (let v = Number((db.prepare('PRAGMA user_version').get() as Row).user_version); v < STEPS.length; v++) {
      db.exec('BEGIN')
      try { STEPS[v]({ exec, addColumn, all, run }); db.exec(`PRAGMA user_version = ${v + 1}`); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e }
    }
  }

  /** Reset on-success/on-failure routes that point at deleted columns to "stay". */
  function clearDanglingRoutes() {
    const exists = new Set((db.prepare('SELECT id FROM columns').all() as { id: number }[]).map((r) => r.id))
    const fixRoute = (route: number | null | undefined) => (route && exists.has(route) ? route : null)
    for (const c of db.prepare('SELECT id, trigger_json, verify_json, script_json FROM columns WHERE trigger_json IS NOT NULL OR verify_json IS NOT NULL OR script_json IS NOT NULL').all() as { id: number; trigger_json: string | null; verify_json: string | null; script_json: string | null }[]) {
      if (c.trigger_json) {
        const t = JSON.parse(c.trigger_json) as Trigger
        const fixed = { ...t, onSuccess: fixRoute(t.onSuccess), onFailure: fixRoute(t.onFailure) }
        if (fixed.onSuccess !== t.onSuccess || fixed.onFailure !== t.onFailure)
          db.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?').run(JSON.stringify(fixed), c.id)
      }
      if (c.script_json || c.verify_json) {
        const v = JSON.parse(String(c.script_json ?? c.verify_json)) as ColumnScript
        const fixed = { ...v, onSuccess: fixRoute(v.onSuccess), onFailure: fixRoute(v.onFailure) }
        if (fixed.onSuccess !== v.onSuccess || fixed.onFailure !== v.onFailure) {
          const alias = { onSuccess: fixed.onSuccess, onFailure: fixed.onFailure }
          db.prepare('UPDATE columns SET script_json = ?, verify_json = ? WHERE id = ?').run(JSON.stringify(fixed), JSON.stringify(alias), c.id)
        }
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
  // Boards keep their scripts as JSON in the row; callers get the parsed config, never the raw column. A missing
  // `preflight` (every board created before the field existed) is a regular script, not an environment gate.
  const normalizeChecks = (checks: VerificationCheck[]): VerificationCheck[] =>
    checks.map((check) => ({ ...check, preflight: check.preflight === true }))
  const parseScripts = (scriptsJson: unknown, legacyJson: unknown): BoardScript[] => {
    const parse = (raw: unknown): BoardScript[] => {
      if (typeof raw !== 'string' || !raw) return []
      try { return normalizeChecks(JSON.parse(raw) as VerificationCheck[]) } catch { return [] }
    }
    const scripts = parse(scriptsJson)
    // A legacy database (or a raw legacy write) may only have verification_checks_json populated.
    return scripts.length ? scripts : parse(legacyJson)
  }
  const toBoard = ({ verification_checks_json, scripts_json, scripts_required, ...b }: Row): Board => {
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
  const toAttachment = ({ storage_key: _sk, ...a }: StoredAttachment): Attachment => a
  const toStoredAttachment = (r: Row): StoredAttachment => r as unknown as StoredAttachment
  const toTask = ({ pr_comment_drafts_json, queued_attachments_json: _qa, blocker_json, workflow_id, ...r }: Row): Task => ({
    ...r,
    workflow_id: workflow_id == null ? null : Number(workflow_id),
    blocked_by: r.blocked_by ? String(r.blocked_by).split(',').map(Number) : [],
    blocked: !!r.blocked,
    resolved: !!r.resolved,
    blocker: blocker_json ? JSON.parse(blocker_json as string) as TaskBlocker : null,
    pr_comment_drafts: pr_comment_drafts_json ? JSON.parse(pr_comment_drafts_json as string) : null
  }) as Task
  const toEpic = ({ draft_json, ...e }: Row): Epic => ({
    ...e,
    attention: (e.attention as Attention | null) ?? null,
    worktree_path: (e.worktree_path as string | null) ?? null,
    draft: draft_json ? JSON.parse(draft_json as string) : null
  }) as Epic
  const blockersOf = (taskId: number) =>
    all<{ blocked_by_id: number }>('SELECT blocked_by_id FROM task_deps WHERE task_id = ?', taskId).map((r) => r.blocked_by_id)
  const toColumn = ({ trigger_json, verify_json, script_json, workflow_id, shared_role, ...c }: Row): Column => {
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
  const toWorkflow = (r: Row): Workflow => ({
    id: Number(r.id),
    board_id: Number(r.board_id),
    name: String(r.name),
    entry_column_id: Number(r.entry_column_id)
  })
  const workflowsOf = (boardId: number) => all<Row>(
    `SELECT w.* FROM workflows w LEFT JOIN columns c ON c.id = w.entry_column_id
     WHERE w.board_id = ? ORDER BY COALESCE(c.position, 2147483647), w.id`, boardId).map(toWorkflow)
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
  /** Take the board's next task number; the counter only moves forward, so a deleted number is never reused. */
  const takeNumber = (boardId: number) => {
    const row = get<{ next_task_number: number }>('SELECT next_task_number FROM boards WHERE id = ?', boardId)
    if (!row) throw new Error(`Board ${boardId} not found`)
    run('UPDATE boards SET next_task_number = ? WHERE id = ?', row.next_task_number + 1, boardId)
    return row.next_task_number
  }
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
  /** A board with its columns, tasks and epics, exactly as getBoard returns it. */
  const boardData = (id: number): BoardData => {
    const row = get<Row>('SELECT * FROM boards WHERE id = ?', id)
    if (!row) throw new Error(`Board ${id} not found`)
    return {
      board: toBoard(row),
      columns: all<Row>('SELECT * FROM columns WHERE board_id = ? ORDER BY position', id).map(toColumn),
      tasks: all<Row>(`${TASKS} WHERE t.board_id = ? ORDER BY t.column_id, t.position`, id).map(toTask),
      epics: all<Row>('SELECT * FROM epics WHERE board_id = ? ORDER BY id', id).map(toEpic),
      workflows: workflowsOf(id)
    }
  }
  /** Cards and epics wanting attention, across boards: questions, then failures, then the rest. */
  const inboxItems = () => all<InboxItem>(`SELECT * FROM (
      SELECT 'task' AS kind, t.id, t.board_id, b.name AS board_name, t.title, t.attention, c.name AS column_name, t.number,
        CASE t.attention
          WHEN 'question' THEN (SELECT r.question FROM runs r WHERE r.task_id = t.id AND r.question IS NOT NULL ORDER BY r.id DESC LIMIT 1)
          WHEN 'failed' THEN (SELECT r.summary FROM runs r WHERE r.task_id = t.id ORDER BY r.id DESC LIMIT 1)
        END AS detail, t.blocker_json
      FROM tasks t JOIN boards b ON b.id = t.board_id JOIN columns c ON c.id = t.column_id
      WHERE t.attention IS NOT NULL AND t.archived_at IS NULL
      UNION ALL
      SELECT 'epic', e.id, e.board_id, b.name, e.title, e.attention, NULL, NULL, NULL, NULL
      FROM epics e JOIN boards b ON b.id = e.board_id WHERE e.attention IS NOT NULL)
    ORDER BY CASE attention WHEN 'question' THEN 0 WHEN 'blocked' THEN 1 WHEN 'failed' THEN 2 ELSE 3 END, board_id, kind DESC, id DESC`)
    .map(({ blocker_json, ...item }: InboxItem & { blocker_json?: string | null }): InboxItem => {
      if (item.attention !== 'blocked' || !blocker_json) return item
      try { return { ...item, detail: blockerSummary(JSON.parse(blocker_json) as TaskBlocker) } } catch { return item }
    })
  /** A card's Overview row, with its column, attention detail and every session (metadata only). */
  const taskItem = (task: Task, data: BoardData): Omit<OverviewTaskItem, 'section'> => {
    const runs = all<Row>('SELECT * FROM runs WHERE task_id = ? ORDER BY id DESC', task.id).map(toRun)
    // Same detail the inbox shows: the newest pending question, or the latest session's summary.
    const detail = task.attention === 'question'
      ? (runs.find((r) => r.question !== null)?.question ?? null)
      : task.attention === 'failed' ? (runs[0]?.summary ?? null) : null
    return {
      kind: 'task',
      id: task.id,
      board: data.board,
      title: task.title,
      column: data.columns.find((c) => c.id === task.column_id) ?? null,
      attention: task.attention,
      detail,
      live: task.status === 'running' || runs.some((r) => r.ended_at === null),
      status: task.status,
      task,
      runs
    }
  }
  /** Done/total from the board's tasks: archived work still counts, matching deriveEpicStatus. */
  const epicProgress = (epicId: number, data: BoardData) => {
    const doneColumnIds = new Set(data.columns.filter((c) => c.is_done === 1).map((c) => c.id))
    const tasks = data.tasks.filter((t) => t.epic_id === epicId)
    return { total: tasks.length, done: tasks.filter((t) => doneColumnIds.has(t.column_id)).length }
  }
  const NO_BREAKDOWN: Breakdown = { running: false, events: [], error: null, question: null }
  /** An epic's Overview row. Its status uses the same rules as the board (deriveEpicStatus). */
  const epicItem = (epic: Epic, data: BoardData, breakdownOf: (epicId: number) => Breakdown): Omit<OverviewEpicItem, 'section'> => {
    const breakdown = breakdownOf(epic.id)
    return {
      kind: 'epic',
      id: epic.id,
      board: data.board,
      title: epic.title,
      column: null,
      attention: epic.attention,
      detail: null, // an epic's detail lives in its in-memory session (merged by the API)
      live: breakdown.running || breakdown.question !== null,
      status: deriveEpicStatus(epic.id, data.columns, data.tasks),
      ...epicProgress(epic.id, data),
      epic,
      breakdown
    }
  }
  type OverviewCandidate = Omit<OverviewTaskItem, 'section'> | Omit<OverviewEpicItem, 'section'>
  const SECTION_ORDER: OverviewSection[] = ['needs', 'failed', 'finished', 'running', 'active']
  /** Attention wins over running/active; only the remaining running cards and live epics reach the fallbacks. */
  const sectionOf = (item: OverviewCandidate): OverviewSection => {
    if (item.attention === 'question' || item.attention === 'blocked') return 'needs'
    if (item.attention === 'failed') return 'failed'
    if (item.attention === 'done') return 'finished'
    return item.kind === 'task' ? 'running' : 'active'
  }
  const place = (item: OverviewCandidate): OverviewItem => {
    const section = sectionOf(item)
    return item.kind === 'task' ? { ...item, section } : { ...item, section }
  }
  const mustWorkflow = (id: number) => {
    const row = get<Row>('SELECT * FROM workflows WHERE id = ?', id)
    if (!row) throw new Error(`Workflow ${id} not found`)
    return toWorkflow(row)
  }
  const workflowName = (boardId: number, name: string, exceptId?: number) => {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('A workflow needs a name')
    const clash = all<{ id: number }>('SELECT id FROM workflows WHERE board_id = ? AND lower(name) = lower(?)', boardId, trimmed)
      .find((w) => w.id !== exceptId)
    if (clash) throw new Error(`A workflow named "${trimmed}" already exists on this board`)
    return trimmed
  }
  const workflowEntry = (workflowId: number) => {
    const workflow = mustWorkflow(workflowId)
    const column = get<Row>('SELECT * FROM columns WHERE id = ?', Number(workflow.entry_column_id))
    if (!column) throw new Error(`Workflow ${workflowId} has no entry column`)
    return toColumn(column)
  }
  /** A route may stay in the same lane or reach a shared column; it may never jump into another lane. */
  const validRoute = (from: Column, route: number | null, kind: string) => {
    if (route === null) return
    const target = get<Row>('SELECT * FROM columns WHERE id = ?', route)
    if (!target || Number(target.board_id) !== from.board_id) throw new Error(`${kind} route ${route} is not a column on this board`)
    const targetWorkflow = target.workflow_id == null ? null : Number(target.workflow_id)
    // A shared column may route anywhere on its board; an exclusive stage may only stay in its lane or reach shared.
    if (from.workflow_id != null && targetWorkflow !== null && targetWorkflow !== from.workflow_id) {
      throw new Error(`${kind} route ${route} belongs to another workflow`)
    }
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
    inbox: () => inboxItems(),
    getBoard: (id: number) => boardData(id),
    /**
     * The unified Overview: attention rows, running/queued cards and in_progress (or live-session) epics from every
     * board, each in exactly one section, plus the board data needed to derive epic status and progress.
     * `epicBreakdown` reports an epic's in-memory session (kept in memory, so the caller supplies it).
     */
    overview(epicBreakdown: (epicId: number) => Breakdown = () => NO_BREAKDOWN): OverviewResponse {
      const boards = all<{ id: number }>('SELECT id FROM boards ORDER BY id').map((r) => boardData(r.id))
      const byId = new Map(boards.map((b) => [b.board.id, b]))
      // Keyed by kind and id: an item is listed once, in the section its attention earns first.
      const candidates = new Map<string, OverviewCandidate>()
      const put = (item: OverviewCandidate) => {
        const key = `${item.kind}:${item.id}`
        if (!candidates.has(key)) candidates.set(key, item)
      }
      for (const row of inboxItems()) {
        const data = byId.get(row.board_id)
        if (!data) continue
        if (row.kind === 'task') {
          const task = data.tasks.find((t) => t.id === row.id)
          if (task) put({ ...taskItem(task, data), detail: row.detail })
        } else {
          const epic = data.epics.find((e) => e.id === row.id)
          if (epic) put(epicItem(epic, data, epicBreakdown))
        }
      }
      for (const data of boards) {
        for (const task of data.tasks) {
          if (task.status !== 'running' && task.status !== 'queued') continue
          if (task.attention !== null || task.archived_at !== null) continue // already listed (or archived)
          put(taskItem(task, data))
        }
        for (const epic of data.epics) {
          if (candidates.has(`epic:${epic.id}`)) continue // already listed with its attention section
          const item = epicItem(epic, data, epicBreakdown)
          if (item.status !== 'in_progress' && !item.live) continue
          put(item)
        }
      }
      const items = [...candidates.values()]
        .map(place)
        .sort((a, b) => SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section)
          || a.board.id - b.board.id || a.id - b.id)
      return { items, boards }
    },
    createBoard(name: string, repoPath: string, baseBranch: string, defaultHarness: string, finishMode: FinishMode = 'merge'): number {
      return tx(() => {
        const id = Number(run('INSERT INTO boards (name, repo_path, base_branch, finish_mode) VALUES (?, ?, ?, ?)',
          name, repoPath, baseBranch, finishMode).lastInsertRowid)
        const cols = defaultColumns(defaultHarness)
        // The done column finishes cards that reach it.
        const ids = cols.map((c, i) => Number(run('INSERT INTO columns (board_id, name, position, is_done, finish_on_enter, shared_role) VALUES (?, ?, ?, ?, ?, ?)',
          id, c.name, i, c.is_done ?? 0, c.is_done ?? 0, c.shared_role ?? null).lastInsertRowid))
        // One default workflow owns every non-shared stage; its entry is Plan (or the first exclusive column).
        const planIndex = cols.findIndex((c) => !c.shared_role && c.name === 'Plan')
        const entryIndex = planIndex >= 0 ? planIndex : Math.max(0, cols.findIndex((c) => !c.shared_role))
        const entry = ids[entryIndex]
        const workflowId = Number(run('INSERT INTO workflows (board_id, name, entry_column_id) VALUES (?, ?, ?)',
          id, 'Default', entry).lastInsertRowid)
        cols.forEach((c, i) => {
          if (!c.shared_role) run('UPDATE columns SET workflow_id = ? WHERE id = ?', workflowId, ids[i])
        })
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
    getScriptConfig(boardId: number): BoardScriptConfig {
      const row = get<{ verification_required: number; scripts_required: number; scripts_json: string; verification_checks_json: string }>(
        'SELECT verification_required, scripts_required, scripts_json, verification_checks_json FROM boards WHERE id = ?', boardId)
      return {
        scripts_required: Number(row?.scripts_required ?? row?.verification_required ?? 0) ? 1 : 0,
        scripts: parseScripts(row?.scripts_json, row?.verification_checks_json)
      }
    },
    setScriptConfig(boardId: number, config: BoardScriptConfig) {
      tx(() => {
        if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
        const required = config.scripts_required ? 1 : 0
        const scripts = normalizeChecks(config.scripts)
        run('UPDATE boards SET scripts_required = ?, verification_required = ?, scripts_json = ?, verification_checks_json = ? WHERE id = ?',
          required, required, JSON.stringify(scripts), JSON.stringify(scripts), boardId)
      })
    },
    getVerificationConfig(boardId: number): BoardVerificationConfig {
      const config = this.getScriptConfig(boardId)
      return { verification_required: config.scripts_required, verification_checks: config.scripts }
    },
    setVerificationConfig(boardId: number, config: BoardVerificationConfig) {
      this.setScriptConfig(boardId, {
        scripts_required: config.verification_required,
        scripts: config.verification_checks
      })
    },
    deleteBoard: (id: number) => tx(() => {
      run('DELETE FROM tasks WHERE board_id = ?', id) // tasks reference columns; delete them first
      run('DELETE FROM boards WHERE id = ?', id)
    }),

    // workflows
    listWorkflows: (boardId: number): Workflow[] => workflowsOf(boardId),
    getWorkflow(id: number): Workflow | undefined {
      const row = get<Row>('SELECT * FROM workflows WHERE id = ?', id)
      return row && toWorkflow(row)
    },
    getDefaultWorkflow(boardId: number): Workflow | undefined {
      return defaultWorkflow(workflowsOf(boardId), all<Row>('SELECT id, position FROM columns WHERE board_id = ?', boardId).map((c) => ({ id: Number(c.id), position: Number(c.position) })))
    },
    workflowEntryColumn: (workflowId: number): Column | undefined => {
      const workflow = get<Row>('SELECT * FROM workflows WHERE id = ?', workflowId)
      if (!workflow) return undefined
      const column = get<Row>('SELECT * FROM columns WHERE id = ?', Number(workflow.entry_column_id))
      return column && toColumn(column)
    },
    /** Create a workflow and its first exclusive stage atomically. */
    createWorkflow(boardId: number, name: string, entryColumnName: string): Workflow {
      return tx(() => {
        if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
        const cleanName = workflowName(boardId, name)
        const entryName = entryColumnName.trim() || cleanName
        const pos = columnIds(boardId).length
        const entryId = Number(run('INSERT INTO columns (board_id, name, position) VALUES (?, ?, ?)', boardId, entryName, pos).lastInsertRowid)
        const id = Number(run('INSERT INTO workflows (board_id, name, entry_column_id) VALUES (?, ?, ?)', boardId, cleanName, entryId).lastInsertRowid)
        run('UPDATE columns SET workflow_id = ?, shared_role = NULL WHERE id = ?', id, entryId)
        return mustWorkflow(id)
      })
    },
    updateWorkflow(id: number, patch: { name?: string; entry_column_id?: number }) {
      const workflow = mustWorkflow(id)
      const name = patch.name !== undefined ? workflowName(workflow.board_id, patch.name, id) : workflow.name
      let entry = workflow.entry_column_id
      if (patch.entry_column_id !== undefined) {
        const column = get<Row>('SELECT * FROM columns WHERE id = ?', patch.entry_column_id)
        if (!column || Number(column.board_id) !== workflow.board_id) throw new Error('The entry column is not on this board')
        if (column.workflow_id == null || Number(column.workflow_id) !== id) throw new Error('The entry column must belong to this workflow')
        entry = patch.entry_column_id
      }
      run('UPDATE workflows SET name = ?, entry_column_id = ? WHERE id = ?', name, entry, id)
    },
    /** Refuse to orphan columns or cards: move/delete them first. */
    deleteWorkflow(id: number) {
      const workflow = mustWorkflow(id)
      if (get('SELECT 1 FROM columns WHERE workflow_id = ?', id)) throw new Error('Move or delete this workflow\'s columns first')
      if (get('SELECT 1 FROM tasks WHERE workflow_id = ?', id)) throw new Error('Move or delete this workflow\'s cards first')
      run('DELETE FROM workflows WHERE id = ?', id)
      return workflow
    },
    assignTaskWorkflow(taskId: number, workflowId: number | null) {
      const task = mustTask(taskId)
      if (workflowId !== null) {
        const workflow = mustWorkflow(workflowId)
        if (workflow.board_id !== task.board_id) throw new Error('Workflow is on another board')
      }
      run('UPDATE tasks SET workflow_id = ? WHERE id = ?', workflowId, taskId)
    },

    // columns
    getColumn(id: number): Column | undefined {
      const r = get<Row>('SELECT * FROM columns WHERE id = ?', id)
      return r && toColumn(r)
    },
    /** A new stage belongs to `workflowId`, or to the board's default workflow when omitted. */
    addColumn(boardId: number, name: string, workflowId?: number | null): number {
      let owner = workflowId
      if (owner === undefined) owner = this.getDefaultWorkflow(boardId)?.id ?? null
      if (owner !== null) {
        const workflow = mustWorkflow(owner)
        if (workflow.board_id !== boardId) throw new Error('Workflow is not on this board')
      }
      const pos = columnIds(boardId).length
      return Number(run('INSERT INTO columns (board_id, name, position, workflow_id) VALUES (?, ?, ?, ?)', boardId, name, pos, owner ?? null).lastInsertRowid)
    },
    /** Copy a stage (and its execution mode/routes) into the same lane, just after it. */
    duplicateColumn(id: number): number {
      const source = this.getColumn(id)
      if (!source) throw new Error(`Column ${id} not found`)
      return tx(() => {
        const ids = columnIds(source.board_id)
        const index = ids.indexOf(id)
        const script = source.script ?? source.verify
        const newId = Number(run(`INSERT INTO columns (board_id, name, position, is_done, finish_on_enter, trigger_json, verify_json, script_json, workflow_id, shared_role)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, source.board_id, `${source.name} copy`, ids.length, source.is_done, source.finish_on_enter,
          source.trigger ? JSON.stringify(source.trigger) : null,
          script ? JSON.stringify({ onSuccess: script.onSuccess, onFailure: script.onFailure }) : null,
          script ? JSON.stringify(script) : null,
          source.workflow_id ?? null, null).lastInsertRowid)
        ids.splice(index + 1, 0, newId)
        renumber('columns', ids)
        return newId
      })
    },
    updateColumn(id: number, patch: {
      name?: string; is_done?: number; finish_on_enter?: number; trigger?: Trigger | null
      script?: ColumnScript | null; verify?: ColumnVerification | null
    }) {
      const raw = get<Row>('SELECT * FROM columns WHERE id = ?', id)
      if (!raw) throw new Error(`Column ${id} not found`)
      const current = toColumn(raw)
      // Validate the final state, not the individual writes: a mode switch is atomic even when the patch sets both.
      const trigger = patch.trigger !== undefined ? patch.trigger : current.trigger
      if (trigger) validateTriggerShape(trigger) // never persist a full-auto fan-out, even from an internal caller
      const script = patch.script !== undefined
        ? patch.script
        : patch.verify !== undefined
          ? (patch.verify ? { ...patch.verify } : null)
          : current.script
      const finishOnEnter = patch.finish_on_enter !== undefined ? (patch.finish_on_enter ? 1 : 0) : current.finish_on_enter
      if (trigger && script) throw new Error('A column cannot both run an agent and a script')
      if (script && finishOnEnter) throw new Error('A script column cannot finish cards on entry')
      if (trigger) {
        validRoute(current, trigger.onSuccess, 'Agent')
        validRoute(current, trigger.onFailure, 'Agent')
      }
      if (script) {
        validRoute(current, script.onSuccess, 'Script')
        validRoute(current, script.onFailure, 'Script')
      }
      if (patch.name !== undefined) run('UPDATE columns SET name = ? WHERE id = ?', patch.name, id)
      if (patch.is_done !== undefined) run('UPDATE columns SET is_done = ? WHERE id = ?', patch.is_done ? 1 : 0, id)
      if (patch.finish_on_enter !== undefined) run('UPDATE columns SET finish_on_enter = ? WHERE id = ?', patch.finish_on_enter ? 1 : 0, id)
      if (patch.trigger !== undefined)
        run('UPDATE columns SET trigger_json = ? WHERE id = ?', patch.trigger ? JSON.stringify(canonicalTrigger(patch.trigger)) : null, id)
      if (patch.script !== undefined || patch.verify !== undefined) {
        const alias = script ? { onSuccess: script.onSuccess, onFailure: script.onFailure } : null
        run('UPDATE columns SET script_json = ?, verify_json = ? WHERE id = ?',
          script ? JSON.stringify(script) : null, alias ? JSON.stringify(alias) : null, id)
      }
    },
    deleteColumn(id: number) {
      if (get('SELECT 1 FROM tasks WHERE column_id = ?', id)) throw new Error('Move or delete the tasks in this column first (archived ones too)')
      const shared = get<Row>('SELECT shared_role FROM columns WHERE id = ?', id)
      if (shared?.shared_role) throw new Error('Backlog and Done are shared by every workflow and cannot be deleted')
      tx(() => {
        const col = get<Row>('SELECT * FROM columns WHERE id = ?', id)
        run('DELETE FROM columns WHERE id = ?', id)
        if (col) {
          const boardId = Number(col.board_id)
          renumber('columns', columnIds(boardId))
          const workflow = col.workflow_id == null ? undefined : get<Row>('SELECT * FROM workflows WHERE id = ?', Number(col.workflow_id))
          if (workflow && Number(workflow.entry_column_id) === id) {
            const next = get<Row>('SELECT id FROM columns WHERE workflow_id = ? ORDER BY position, id LIMIT 1', Number(col.workflow_id))
            if (next) run('UPDATE workflows SET entry_column_id = ? WHERE id = ?', Number(next.id), Number(col.workflow_id))
            else if (!get('SELECT 1 FROM tasks WHERE workflow_id = ?', Number(col.workflow_id))) run('DELETE FROM workflows WHERE id = ?', Number(col.workflow_id))
            else throw new Error('Move this workflow\'s cards out before deleting its last column')
          }
        }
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
    createTask(boardId: number, columnId: number, title: string, description = '', workflowId?: number | null): number {
      const column = get<Row>('SELECT * FROM columns WHERE id = ?', columnId)
      if (!column || Number(column.board_id) !== boardId) throw new Error('Column is not on this board')
      let owner = workflowId !== undefined ? workflowId : (column.workflow_id == null ? this.getDefaultWorkflow(boardId)?.id ?? null : Number(column.workflow_id))
      if (owner !== null) {
        const workflow = mustWorkflow(owner)
        if (workflow.board_id !== boardId) throw new Error('Workflow is on another board')
      } else owner = null
      return tx(() => {
        const number = takeNumber(boardId)
        return Number(run('INSERT INTO tasks (board_id, column_id, position, title, description, workflow_id, number) VALUES (?, ?, ?, ?, ?, ?, ?)',
          boardId, columnId, taskIds(columnId).length, title, description, owner, number).lastInsertRowid)
      })
    },
    updateTask(id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null; branch?: string }) {
      if (patch.title !== undefined) run('UPDATE tasks SET title = ? WHERE id = ?', patch.title, id)
      if (patch.description !== undefined) run('UPDATE tasks SET description = ? WHERE id = ?', patch.description, id)
      if (patch.branch !== undefined) run('UPDATE tasks SET branch = ? WHERE id = ?', patch.branch, id)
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
       WHERE t.auto_start = 1 AND c.trigger_json IS NULL AND c.verify_json IS NULL AND c.script_json IS NULL AND c.is_done = 0 AND t.status NOT IN ('queued', 'running', 'waiting', 'blocked')
         AND NOT EXISTS (${UNRESOLVED_BLOCKER})
       ORDER BY t.id`).map((r) => r.id),
    /**
     * First column to the right of `position` that has a runnable stage (an agent trigger or verification).
     * With a workflow, only that lane's stages (and shared columns) are considered: never another lane.
     */
    nextTriggerColumn(boardId: number, position: number, workflowId?: number | null): Column | undefined {
      const r = workflowId == null
        ? get<Row>('SELECT * FROM columns WHERE board_id = ? AND position > ? AND (trigger_json IS NOT NULL OR verify_json IS NOT NULL OR script_json IS NOT NULL) ORDER BY position LIMIT 1',
          boardId, position)
        : get<Row>(`SELECT * FROM columns WHERE board_id = ? AND position > ? AND (workflow_id = ? OR shared_role IS NOT NULL)
            AND (trigger_json IS NOT NULL OR verify_json IS NOT NULL OR script_json IS NOT NULL) ORDER BY position LIMIT 1`, boardId, position, workflowId)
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
    setEpicState(id: number, patch: { attention?: Attention | null; worktree_path?: string | null }) {
      if (patch.attention !== undefined) run('UPDATE epics SET attention = ? WHERE id = ?', patch.attention, id)
      if (patch.worktree_path !== undefined) run('UPDATE epics SET worktree_path = ? WHERE id = ?', patch.worktree_path, id)
    },
    /** Approve a breakdown: create its tasks (first column or a chosen workflow's entry, in order) with their dependencies. */
    createTasksFromDraft(epicId: number, draft: DraftTask[], workflowId?: number | null): number[] {
      /** Draft index `b` is a valid blocker of task `i`: an earlier task in the draft. */
      const earlier = (b: number, i: number) => Number.isInteger(b) && b >= 0 && b < i
      return tx(() => {
        const epic = get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', epicId)
        if (!epic) throw new Error(`Epic ${epicId} not found`)
        let chosen: number | null = workflowId ?? null
        if (chosen !== null) {
          const workflow = mustWorkflow(chosen)
          if (workflow.board_id !== epic.board_id) throw new Error('Workflow is on another board')
        }
        // The first column with neither an agent nor verification (Backlog): a leading ⚡/verification column
        // (Ad-hoc) would start them all at once. A chosen workflow starts in its entry stage instead.
        const first = chosen !== null
          ? workflowEntry(chosen).id
          : get<{ id: number }>('SELECT id FROM columns WHERE board_id = ? AND trigger_json IS NULL AND verify_json IS NULL AND script_json IS NULL AND is_done = 0 ORDER BY position LIMIT 1',
            epic.board_id)?.id ?? columnIds(epic.board_id)[0]
        if (first === undefined) throw new Error('The board has no columns')
        if (chosen === null) {
          const col = get<Row>('SELECT workflow_id FROM columns WHERE id = ?', first)
          chosen = col?.workflow_id == null ? this.getDefaultWorkflow(epic.board_id)?.id ?? null : Number(col.workflow_id)
        }
        const firstNumber = draft.length ? takeNumber(epic.board_id) : 0
        const ids = draft.map((t, i) => Number(run(
          'INSERT INTO tasks (board_id, epic_id, column_id, position, title, description, auto_start, workflow_id, number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          epic.board_id, epicId, first, taskIds(first).length, t.title, t.description,
          t.blockedBy.some((b) => earlier(b, i)) ? 1 : 0, chosen, firstNumber + i).lastInsertRowid))
        if (draft.length > 0) run('UPDATE boards SET next_task_number = ? WHERE id = ?', firstNumber + draft.length, epic.board_id)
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
      auto_start?: number; attention?: Attention | null; failure_bounces?: number; blocker?: TaskBlocker | null
    }) {
      for (const [k, v] of Object.entries(patch)) {
        const column = k === 'blocker' ? 'blocker_json' : k
        run(`UPDATE tasks SET ${column} = ? WHERE id = ?`, k === 'blocker' && v !== null ? JSON.stringify(v) : v as string | number | null, id)
      }
    },
    findTaskByPr(boardId: number, prNumber: number): Task | undefined {
      const row = get<{ id: number }>('SELECT * FROM tasks WHERE board_id = ? AND pr_number = ? LIMIT 1', boardId, prNumber)
      return row ? this.getTask(row.id) : undefined
    },
    /** The card already working on `branch`, if any (a PR can exist before the card recorded its number). */
    findTaskByBranch(boardId: number, branch: string): Task | undefined {
      if (!branch) return undefined
      const row = get<{ id: number }>('SELECT * FROM tasks WHERE board_id = ? AND branch = ? LIMIT 1', boardId, branch)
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
    /** Move a task to `columnId` at `index`; returns the column it came from. Updates its workflow atomically. */
    moveTask(id: number, columnId: number, index: number, workflowId?: number | null): number {
      return tx(() => {
        const t = mustTask(id)
        const targetRow = get<Row>('SELECT * FROM columns WHERE id = ?', columnId)
        if (!targetRow || Number(targetRow.board_id) !== t.board_id) throw new Error('Target column is not on this board')
        const target = toColumn(targetRow)
        const source = get<Row>('SELECT * FROM columns WHERE id = ?', t.column_id)
        const sourceRole = source ? (source.shared_role as SharedColumnRole | null) : null
        let owner = workflowId
        if (owner !== undefined && owner !== null) {
          const workflow = mustWorkflow(owner)
          if (workflow.board_id !== t.board_id) throw new Error('Workflow is on another board')
        } else if (owner === undefined) {
          if (target.workflow_id != null && (sourceRole === 'backlog' || t.workflow_id == null)) owner = target.workflow_id
          else owner = t.workflow_id ?? target.workflow_id ?? this.getDefaultWorkflow(t.board_id)?.id ?? null
        } else owner = null
        if (t.column_id !== columnId) renumber('tasks', taskIds(t.column_id).filter((x) => x !== id))
        const ids = taskIds(columnId).filter((x) => x !== id)
        ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id)
        run('UPDATE tasks SET column_id = ?, workflow_id = ?, archived_at = NULL WHERE id = ?', columnId, owner, id) // moving restores an archived card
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
          WHERE column_id = ? AND archived_at IS NULL AND status NOT IN ('queued', 'running', 'waiting', 'blocked')`, columnId).changes)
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
    /** Append one session event; drops it (and warns) if the run no longer exists. Returns whether it was persisted. */
    appendEvent: (id: number, e: SessionEvent): boolean => {
      // `INSERT ... SELECT ... WHERE EXISTS` is atomic and never trips the FK when the run is gone.
      const info = run('INSERT INTO run_events (run_id, event) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM runs WHERE id = ?)',
        id, JSON.stringify(e), id)
      if (Number(info.changes) === 0) {
        console.warn(`appendEvent: dropped session event for missing run ${id}`)
        return false
      }
      return true
    },
    /** Ids of the attachments already sent in a run's user turns. */
    sentAttachmentIds: (runId: number): number[] => all<{ id: number }>(
      `SELECT DISTINCT json_extract(j.value, '$.id') AS id FROM run_events e, json_each(e.event, '$.attachments') j
       WHERE e.run_id = ? AND json_extract(e.event, '$.kind') = 'user'`, runId).map((r) => r.id),
    /** A session's transcript (kept off Run: listing runs must stay cheap however long the transcripts get). */
    runEvents: (id: number): SessionEvent[] =>
      all<{ event: string }>('SELECT event FROM run_events WHERE run_id = ? ORDER BY id', id).map((e) => JSON.parse(e.event) as SessionEvent),
    finishRun(id: number, ok: boolean, summary: string, identity?: Pick<Run, 'worktree' | 'branch' | 'head_sha'>) {
      if (identity) {
        run("UPDATE runs SET ended_at = datetime('now'), ok = ?, summary = ?, worktree = ?, branch = ?, head_sha = ? WHERE id = ?",
          ok ? 1 : 0, summary, identity.worktree, identity.branch, identity.head_sha, id)
      } else {
        run("UPDATE runs SET ended_at = datetime('now'), ok = ?, summary = ? WHERE id = ?", ok ? 1 : 0, summary, id)
      }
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

    // attachments
    addAttachment(a: {
      task_id: number | null
      epic_id: number | null
      scope: AttachmentScope
      name: string
      mime_type: string
      size: number
      storage_key: string
    }): StoredAttachment {
      const id = Number(run(
        'INSERT INTO attachments (task_id, epic_id, scope, name, mime_type, size, storage_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
        a.task_id, a.epic_id, a.scope, a.name, a.mime_type, a.size, a.storage_key
      ).lastInsertRowid)
      return toStoredAttachment(get<Row>('SELECT * FROM attachments WHERE id = ?', id)!)
    },
    getAttachment(id: number): StoredAttachment | undefined {
      const r = get<Row>('SELECT * FROM attachments WHERE id = ?', id)
      return r && toStoredAttachment(r)
    },
    listTaskAttachments: (taskId: number): StoredAttachment[] =>
      all<Row>("SELECT * FROM attachments WHERE task_id = ? AND scope = 'task' ORDER BY id", taskId).map(toStoredAttachment),
    listEpicAttachments: (epicId: number): StoredAttachment[] =>
      all<Row>("SELECT * FROM attachments WHERE epic_id = ? AND scope = 'epic' ORDER BY id", epicId).map(toStoredAttachment),
    listAttachmentsByIds(ids: number[]): StoredAttachment[] {
      const unique = [...new Set(ids)]
      if (!unique.length) return []
      const rows = all<Row>(`SELECT * FROM attachments WHERE id IN (${unique.map(() => '?').join(',')})`, ...unique).map(toStoredAttachment)
      const byId = new Map(rows.map((r) => [r.id, r]))
      return unique.map((id) => byId.get(id)).filter((r): r is StoredAttachment => Boolean(r))
    },
    /** Promote staged attachments to 'message' for a specific task or epic, verifying ownership. */
    promoteAttachments(ids: number[], target: { taskId?: number; epicId?: number }): StoredAttachment[] {
      const unique = [...new Set(ids)]
      if (!unique.length) return []
      return tx(() => {
        const items = unique.map((id) => {
          const r = get<Row>('SELECT * FROM attachments WHERE id = ?', id)
          if (!r) throw new Error(`Attachment ${id} not found`)
          const a = toStoredAttachment(r)
          if (target.taskId !== undefined && a.task_id !== target.taskId) throw new Error('Attachment does not belong to this task')
          if (target.epicId !== undefined && a.epic_id !== target.epicId) throw new Error('Attachment does not belong to this epic')
          if (a.scope === 'staged') run("UPDATE attachments SET scope = 'message' WHERE id = ?", a.id)
          return { ...a, scope: a.scope === 'staged' ? 'message' as const : a.scope }
        })
        return items
      })
    },
    deleteAttachment(id: number): StoredAttachment | undefined {
      const r = get<Row>('SELECT * FROM attachments WHERE id = ?', id)
      if (!r) return undefined
      run('DELETE FROM attachments WHERE id = ?', id)
      return toStoredAttachment(r)
    },
    deleteStagedAttachments(): StoredAttachment[] {
      return tx(() => {
        const rows = all<Row>("SELECT * FROM attachments WHERE scope = 'staged'").map(toStoredAttachment)
        run("DELETE FROM attachments WHERE scope = 'staged'")
        return rows
      })
    },
    toPublicAttachment: toAttachment,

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
        // A running card with a persisted blocker was interrupted during a Resume preflight: stay paused there.
        run("UPDATE tasks SET status = 'blocked', attention = 'blocked' WHERE status = 'running' AND blocker_json IS NOT NULL")
        run("UPDATE tasks SET status = 'failed' WHERE status = 'running' AND blocker_json IS NULL")
      })
    },

    // queue: tasks with status 'queued', first in first out
    /** `resume`: continue the column's last session; `message`: its first turn (the user's answer); `correction`: an automatic builder retry. */
    enqueue(taskId: number, resume: boolean, message: string | null = null, attachmentIds: number[] = [], correction = false) {
      mustTask(taskId) // every status may be queued (see NEXT_STATUS)
      run(`UPDATE tasks SET status = 'queued', attention = NULL, queued_at = (SELECT COALESCE(MAX(queued_at), 0) + 1 FROM tasks),
           queued_resume = ?, queued_message = ?, queued_attachments_json = ?, queued_correction = ? WHERE id = ?`,
        resume ? 1 : 0, message, attachmentIds.length ? JSON.stringify(attachmentIds) : null, correction ? 1 : 0, taskId)
    },
    queued: () => all<{ id: number; queued_resume: number; queued_message: string | null; queued_attachments_json: string | null; queued_correction: number }>(
      "SELECT id, queued_resume, queued_message, queued_attachments_json, queued_correction FROM tasks WHERE status = 'queued' ORDER BY queued_at, id"
    ).map((r) => ({
      taskId: r.id,
      resume: r.queued_resume === 1,
      message: r.queued_message ?? undefined,
      ...(r.queued_correction ? { correction: true } : {}),
      ...(r.queued_attachments_json ? { attachmentIds: JSON.parse(r.queued_attachments_json) as number[] } : {})
    })),
    /** Stop waiting queued work for good: back to idle and drop the cancelled intent (answer/correction). */
    cancelQueued(taskId: number) {
      mustTask(taskId)
      run(`UPDATE tasks SET status = 'idle', queued_at = NULL, queued_resume = 0, queued_message = NULL, queued_correction = 0, queued_attachments_json = NULL
           WHERE id = ? AND status = 'queued'`, taskId)
    }
  }
}

export type Db = ReturnType<typeof createDb>
