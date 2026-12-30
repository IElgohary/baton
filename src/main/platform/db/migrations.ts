import { createHash } from 'node:crypto'
import { STOCK_REVIEW_PROMPT, workflowTemplate } from '../../../shared/board/workflowTemplates'
import { STOCK_BUILD_PROMPT } from '../../../shared/board/workflowTemplates'
import type { SessionEvent } from '../../../shared/execution/types'
import type { Trigger } from '../../../shared/board/types'
import { buildRunSearchText } from '../../../shared/search/text'
import type { Connection, Param, Row } from './connection'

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

/** SHA-256 of the Review PR and QA prompts shipped before migration 44 → their template, stage and runner. */
const OLD_TEMPLATE_PROMPTS: Record<string, [template: string, stage: string, runner: number]> = {
  dc1a6890029bc3bf0fa09060222cecf9c7d9530bcfb25b17817e1c7194a855c1: ['pr-review', 'review', 0],
  d6a85a5fa78e4b67ebce452218d2a48f81ab7fed222e136d5ced12bc0fcac614: ['pr-review', 'review', 1],
  '5e9d5f09c9c833cfcea75ebba47ade5665e55d6db66a1db9c80a0887c6b025a9': ['pr-review', 'review', 2],
  e68da4e0a5a287fd92505885b019ae6e7967f820697f77615a879ad3ed288d86: ['pr-review', 'review', 3],
  '1de89378978213171c3279c1547fc46a88a51ec98224d44e09ce86414c5876bd': ['pr-review', 'draft', 0],
  '62af61e3b8dfb5987b53a60dfe7e1f35ebb80aec95baeef66198d34b50915d53': ['qa', 'write', 0],
  a7a0e0395a9ce15802197762357d0b4e36098a63c75d5fb021da5801870b6fdb: ['qa', 'run', 0]
}

// Customized stock Review prompts retain the distinctive opening and artifact instructions.
const backfillCustomReviewRoles: Step = ({ all, run }) => {
  for (const row of all('SELECT id, name, review_role, trigger_json FROM columns WHERE trigger_json IS NOT NULL')) {
    if (row.review_role === 'review' || row.review_role === 'pr-review') continue
    let trigger: Trigger
    try { trigger = JSON.parse(String(row.trigger_json)) as Trigger } catch { continue }
    if (typeof trigger.prompt !== 'string') continue
    const prompt = trigger.prompt
    const stockReview = prompt.includes('Review these changes (branch {{branch}} vs {{base}}). Read the surrounding code as needed.') &&
      prompt.includes('findings as an artifact named review.md')
    const savedReview = row.name === 'Review' && trigger.permission === 'read' &&
      trigger.onFailure != null && !trigger.runners?.length
    const prReview = trigger.runners?.some((runner) => runner.prompt.includes('The card names a pull request.'))
      || (prompt.includes('{{artifact.correctness_review.md}}') && prompt.includes('{{artifact.conventions_review.md}}'))
    if (prReview) run("UPDATE columns SET review_role = 'pr-review' WHERE id = ?", Number(row.id))
    else if (stockReview || savedReview) run("UPDATE columns SET review_role = 'review' WHERE id = ?", Number(row.id))
  }
}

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
  ({ addColumn }) => { addColumn('tasks', 'queued_correction', 'INTEGER NOT NULL DEFAULT 0') },
  // 27: usage observations, attributed to a ticket, epic or PR review surface. Attribution is deliberately not a
  // foreign key: epic sessions have no task/run, and usage history must survive archiving or deleting a card.
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS usage_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schema_version INTEGER NOT NULL DEFAULT 1,
      event_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      session_id TEXT,
      run_id INTEGER,
      attempt INTEGER NOT NULL CHECK (attempt > 0),
      attribution_kind TEXT NOT NULL CHECK (attribution_kind IN ('ticket_chat', 'epic_session', 'pr_review')),
      board_id INTEGER NOT NULL CHECK (board_id > 0),
      task_id INTEGER CHECK (task_id IS NULL OR task_id > 0),
      epic_id INTEGER CHECK (epic_id IS NULL OR epic_id > 0),
      ticket_trigger TEXT CHECK (ticket_trigger IS NULL OR ticket_trigger IN ('column_trigger', 'run_again', 'answer', 'follow_up', 'new_session')),
      epic_mode TEXT CHECK (epic_mode IS NULL OR epic_mode IN ('brainstorm', 'breakdown')),
      pr_number INTEGER CHECK (pr_number IS NULL OR pr_number > 0),
      pr_url TEXT,
      provider TEXT,
      requested_model TEXT,
      resolved_model TEXT,
      semantics TEXT NOT NULL CHECK (semantics IN ('cumulative', 'incremental')),
      billing_basis TEXT NOT NULL CHECK (billing_basis IN ('subscription', 'metered', 'unknown')),
      harness_id TEXT NOT NULL,
      harness_version TEXT,
      observed_at TEXT NOT NULL,
      session_started_at TEXT,
      collected_at TEXT NOT NULL,
      duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
      collection_status TEXT NOT NULL CHECK (collection_status IN ('active', 'not_started', 'disabled', 'unknown')),
      coverage TEXT NOT NULL CHECK (coverage IN ('collected', 'pre_collection', 'partial')),
      recorded_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK (
        (attribution_kind = 'ticket_chat' AND task_id IS NOT NULL AND ticket_trigger IS NOT NULL
          AND epic_mode IS NULL AND pr_number IS NULL AND pr_url IS NULL)
        OR (attribution_kind = 'epic_session' AND epic_id IS NOT NULL AND epic_mode IS NOT NULL
          AND task_id IS NULL AND ticket_trigger IS NULL AND pr_number IS NULL AND pr_url IS NULL)
        OR (attribution_kind = 'pr_review' AND task_id IS NOT NULL AND pr_number IS NOT NULL
          AND epic_id IS NULL AND ticket_trigger IS NULL AND epic_mode IS NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS usage_observations_event ON usage_observations (event_id);
    CREATE INDEX IF NOT EXISTS usage_observations_ticket ON usage_observations (task_id, observed_at);
    CREATE INDEX IF NOT EXISTS usage_observations_epic ON usage_observations (epic_id, observed_at);
    CREATE INDEX IF NOT EXISTS usage_observations_pr ON usage_observations (board_id, pr_number, observed_at);
    CREATE INDEX IF NOT EXISTS usage_observations_board ON usage_observations (board_id, observed_at);
    CREATE INDEX IF NOT EXISTS usage_observations_session ON usage_observations (session_id, attempt, observed_at);
    CREATE INDEX IF NOT EXISTS usage_observations_observed ON usage_observations (observed_at);`)
  },
  // 28: reported token categories and charges, kept separate from the contribution that is counted. An absent row
  // means "the harness did not report it"; a reported zero is a real row with zero reported and counted amounts.
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS usage_token_counts (
      observation_id INTEGER NOT NULL REFERENCES usage_observations(id) ON DELETE CASCADE,
      category TEXT NOT NULL CHECK (category IN ('input', 'output', 'cache_read', 'cache_write', 'reasoning')),
      reported_count INTEGER NOT NULL CHECK (reported_count >= 0),
      counted_count INTEGER NOT NULL CHECK (counted_count >= 0),
      PRIMARY KEY (observation_id, category)
    );
    CREATE INDEX IF NOT EXISTS usage_token_counts_category ON usage_token_counts (category);
    CREATE TABLE IF NOT EXISTS usage_charges (
      observation_id INTEGER PRIMARY KEY REFERENCES usage_observations(id) ON DELETE CASCADE,
      reported_amount REAL NOT NULL CHECK (reported_amount >= 0),
      currency TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('harness', 'rate_card')),
      counted_amount REAL NOT NULL CHECK (counted_amount >= 0)
    )`)
  },
  // 29: installation-wide collection start and the cumulative baselines needed to count only new usage. The
  // checkpoint is keyed by session (or by the event for a standalone observation) and survives attempts/restarts.
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS usage_collection_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      status TEXT NOT NULL CHECK (status IN ('active', 'not_started', 'disabled', 'unknown')),
      started_at TEXT,
      CHECK (status != 'active' OR started_at IS NOT NULL)
    );
    INSERT OR IGNORE INTO usage_collection_state (id, status, started_at) VALUES (1, 'not_started', NULL);
    CREATE TABLE IF NOT EXISTS usage_cumulative_checkpoints (
      scope_key TEXT PRIMARY KEY,
      scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'event')),
      session_id TEXT,
      last_event_id TEXT NOT NULL,
      last_attempt INTEGER NOT NULL CHECK (last_attempt > 0),
      last_observed_at TEXT NOT NULL,
      input_baseline INTEGER CHECK (input_baseline IS NULL OR input_baseline >= 0),
      output_baseline INTEGER CHECK (output_baseline IS NULL OR output_baseline >= 0),
      cache_read_baseline INTEGER CHECK (cache_read_baseline IS NULL OR cache_read_baseline >= 0),
      cache_write_baseline INTEGER CHECK (cache_write_baseline IS NULL OR cache_write_baseline >= 0),
      reasoning_baseline INTEGER CHECK (reasoning_baseline IS NULL OR reasoning_baseline >= 0),
      charge_baseline_amount REAL CHECK (charge_baseline_amount IS NULL OR charge_baseline_amount >= 0),
      charge_baseline_currency TEXT,
      charge_baseline_source TEXT CHECK (charge_baseline_source IS NULL OR charge_baseline_source IN ('harness', 'rate_card')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      CHECK ((scope_kind = 'session' AND session_id IS NOT NULL) OR (scope_kind = 'event' AND session_id IS NULL)),
      CHECK (
        (charge_baseline_amount IS NULL AND charge_baseline_currency IS NULL AND charge_baseline_source IS NULL)
        OR (charge_baseline_amount IS NOT NULL AND charge_baseline_currency IS NOT NULL AND charge_baseline_source IS NOT NULL)
      )
    );
    CREATE INDEX IF NOT EXISTS usage_cumulative_checkpoints_session ON usage_cumulative_checkpoints (session_id);
    CREATE INDEX IF NOT EXISTS usage_cumulative_checkpoints_observed ON usage_cumulative_checkpoints (last_observed_at)`)
  },
  // 30: durability for attempts, model-scoped cumulative baselines and queued-work attribution.
  // - attempts: a resumed/replayed process must get the next attempt, even after an application restart.
  // - model_key: a model change gets its own cumulative baseline instead of resetting/overcharging the old one.
  // - queued_trigger: attribution survives a restart while the task is still queued.
  ({ exec, addColumn, all, run }) => {
    addColumn('usage_cumulative_checkpoints', 'model_key', 'TEXT')
    addColumn('tasks', 'queued_trigger', 'TEXT')
    exec(`CREATE TABLE IF NOT EXISTS usage_session_attempts (
      session_id TEXT PRIMARY KEY,
      last_attempt INTEGER NOT NULL CHECK (last_attempt > 0),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`)
    // Checkpoints written before this step are keyed by session/event only. Rewrite them to include the model of
    // their latest observation, so the new lookup finds the baseline instead of starting over.
    const quote = (value: string) => `'${value.replace(/'/g, "''")}'`
    for (const row of all('SELECT scope_key, scope_kind, session_id, last_event_id FROM usage_cumulative_checkpoints')) {
      const scopeKey = row.scope_key as string
      if (scopeKey.includes('#model:')) continue
      const match = row.scope_kind === 'session'
        ? all(`SELECT COALESCE(resolved_model, requested_model) AS model FROM usage_observations
               WHERE session_id = ${quote(row.session_id as string)} ORDER BY observed_at DESC, id DESC LIMIT 1`)[0]
        : all(`SELECT COALESCE(resolved_model, requested_model) AS model FROM usage_observations
               WHERE event_id = ${quote(row.last_event_id as string)} ORDER BY observed_at DESC, id DESC LIMIT 1`)[0]
      const model = (match?.model as string | null | undefined) ?? null
      run('UPDATE usage_cumulative_checkpoints SET model_key = ?, scope_key = ? WHERE scope_key = ?',
        model, `${scopeKey}#model:${model ?? ''}`, scopeKey)
    }
  },
  // 31: independently verified per-request provider charges, never inferred from token prices.
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS verified_usage_charges (
      observation_id INTEGER PRIMARY KEY REFERENCES usage_observations(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      provider_request_id TEXT NOT NULL UNIQUE,
      amount REAL NOT NULL CHECK (amount >= 0),
      currency TEXT NOT NULL,
      verified_at TEXT NOT NULL
    )`)
  },
  // 32: FTS5 trigram search index over tasks, folded run conversations, saved artifacts, and epics
  ({ exec, all, run }) => {
    const epicBodySql = (colPrefix: string) =>
      `${colPrefix}description || CASE WHEN json_valid(${colPrefix}draft_json) THEN char(10) || COALESCE((SELECT group_concat(COALESCE(json_extract(value, '$.title'), '') || char(10) || COALESCE(json_extract(value, '$.description'), ''), char(10)) FROM json_each(${colPrefix}draft_json)), '') ELSE '' END`

    exec(`
      CREATE TABLE IF NOT EXISTS run_search (
        run_id INTEGER PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
        board_id INTEGER NOT NULL,
        task_id INTEGER NOT NULL,
        content TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS run_search_task ON run_search (task_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        title,
        body,
        ctx,
        kind UNINDEXED,
        board_id UNINDEXED,
        task_id UNINDEXED,
        epic_id UNINDEXED,
        target_id UNINDEXED,
        tokenize = 'trigram'
      );

      CREATE TRIGGER IF NOT EXISTS tasks_fts_ai AFTER INSERT ON tasks BEGIN
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (NEW.id * 4, NEW.title, NEW.description, '', 'task', NEW.board_id, NEW.id, NULL, NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS tasks_fts_au AFTER UPDATE OF title, description ON tasks BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.id * 4;
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (NEW.id * 4, NEW.title, NEW.description, '', 'task', NEW.board_id, NEW.id, NULL, NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS tasks_fts_title_ctx_au AFTER UPDATE OF title ON tasks WHEN NEW.title IS NOT OLD.title BEGIN
        DELETE FROM search_fts WHERE rowid IN (SELECT id * 4 + 2 FROM artifacts WHERE task_id = NEW.id);
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        SELECT a.id * 4 + 2, a.name, a.content, NEW.title, 'artifact', NEW.board_id, a.task_id, NULL, a.id
        FROM artifacts a WHERE a.task_id = NEW.id;
        DELETE FROM search_fts WHERE rowid IN (SELECT run_id * 4 + 1 FROM run_search WHERE task_id = NEW.id);
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        SELECT rs.run_id * 4 + 1, '', rs.content, NEW.title, 'run', NEW.board_id, rs.task_id, NULL, rs.run_id
        FROM run_search rs WHERE rs.task_id = NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS tasks_fts_ad AFTER DELETE ON tasks BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.id * 4;
      END;

      CREATE TRIGGER IF NOT EXISTS run_search_fts_ai AFTER INSERT ON run_search BEGIN
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (NEW.run_id * 4 + 1, '', NEW.content, COALESCE((SELECT title FROM tasks WHERE id = NEW.task_id), ''), 'run', NEW.board_id, NEW.task_id, NULL, NEW.run_id);
      END;
      CREATE TRIGGER IF NOT EXISTS run_search_fts_au AFTER UPDATE OF content ON run_search BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.run_id * 4 + 1;
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (NEW.run_id * 4 + 1, '', NEW.content, COALESCE((SELECT title FROM tasks WHERE id = NEW.task_id), ''), 'run', NEW.board_id, NEW.task_id, NULL, NEW.run_id);
      END;
      CREATE TRIGGER IF NOT EXISTS run_search_fts_ad AFTER DELETE ON run_search BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.run_id * 4 + 1;
      END;

      CREATE TRIGGER IF NOT EXISTS artifacts_fts_ai AFTER INSERT ON artifacts BEGIN
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (
          NEW.id * 4 + 2, NEW.name, NEW.content,
          COALESCE((SELECT title FROM tasks WHERE id = NEW.task_id), ''),
          'artifact', (SELECT board_id FROM tasks WHERE id = NEW.task_id), NEW.task_id, NULL, NEW.id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS artifacts_fts_au AFTER UPDATE OF name, content ON artifacts BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.id * 4 + 2;
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (
          NEW.id * 4 + 2, NEW.name, NEW.content,
          COALESCE((SELECT title FROM tasks WHERE id = NEW.task_id), ''),
          'artifact', (SELECT board_id FROM tasks WHERE id = NEW.task_id), NEW.task_id, NULL, NEW.id
        );
      END;
      CREATE TRIGGER IF NOT EXISTS artifacts_fts_ad AFTER DELETE ON artifacts BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.id * 4 + 2;
      END;

      CREATE TRIGGER IF NOT EXISTS epics_fts_ai AFTER INSERT ON epics BEGIN
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (NEW.id * 4 + 3, NEW.title, ${epicBodySql('NEW.')}, '', 'epic', NEW.board_id, NULL, NEW.id, NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS epics_fts_au AFTER UPDATE OF title, description, draft_json ON epics BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.id * 4 + 3;
        INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
        VALUES (NEW.id * 4 + 3, NEW.title, ${epicBodySql('NEW.')}, '', 'epic', NEW.board_id, NULL, NEW.id, NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS epics_fts_ad AFTER DELETE ON epics BEGIN
        DELETE FROM search_fts WHERE rowid = OLD.id * 4 + 3;
      END;

      DELETE FROM search_fts;
      DELETE FROM run_search;

      INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
      SELECT id * 4, title, description, '', 'task', board_id, id, NULL, id FROM tasks;

      INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
      SELECT a.id * 4 + 2, a.name, a.content, t.title, 'artifact', t.board_id, a.task_id, NULL, a.id
      FROM artifacts a JOIN tasks t ON t.id = a.task_id;

      INSERT INTO search_fts (rowid, title, body, ctx, kind, board_id, task_id, epic_id, target_id)
      SELECT id * 4 + 3, title, ${epicBodySql('')}, '', 'epic', board_id, NULL, id, id FROM epics;
    `)

    for (const r of all('SELECT r.id, r.task_id, r.summary, r.question, t.board_id FROM runs r JOIN tasks t ON t.id = r.task_id')) {
      const runId = Number(r.id)
      const events: SessionEvent[] = []
      for (const ev of all('SELECT event FROM run_events WHERE run_id = ? ORDER BY id', runId)) {
        try { events.push(JSON.parse(String(ev.event)) as SessionEvent) } catch { /* skip malformed legacy line */ }
      }
      const content = buildRunSearchText(events, r.summary as string | null, r.question as string | null)
      if (content) {
        run('INSERT INTO run_search (run_id, board_id, task_id, content) VALUES (?, ?, ?, ?)',
          runId, Number(r.board_id), Number(r.task_id), content)
      }
    }
  },
  // Epic context cards are ordinary tasks with an opt-in for the expanded agent prompt.
  ({ addColumn }) => { addColumn('tasks', 'uses_epic_context', 'INTEGER NOT NULL DEFAULT 0') },
  ({ addColumn }) => { addColumn('tasks', 'epic_base_sha', 'TEXT') },
  // 35: a review may finish without enough evidence for a verdict.
  ({ addColumn }) => { addColumn('runs', 'outcome', 'TEXT') },
  // 36: reserve the Review role column. Saved prompts stay verbatim; stock text is refreshed at delivery.
  ({ addColumn }) => { addColumn('columns', 'review_role', 'TEXT') },
  // 37: persist Review purpose independently of the mutable stage name.
  ({ addColumn, all, run }) => {
    addColumn('columns', 'review_role', 'TEXT')
    for (const row of all('SELECT id, review_role, trigger_json FROM columns WHERE trigger_json IS NOT NULL')) {
      if (row.review_role) continue
      let trigger: Trigger
      try { trigger = JSON.parse(String(row.trigger_json)) as Trigger } catch { continue }
      if (typeof trigger.prompt !== 'string') continue
      // Compatibility for stock workflows saved before stage roles existed; never infer from the display name.
      if (trigger.prompt === STOCK_REVIEW_PROMPT || trigger.prompt === PREVIOUS_STOCK_REVIEW_PROMPT || trigger.prompt === LEGACY_STOCK_REVIEW_PROMPT) {
        run("UPDATE columns SET review_role = 'review' WHERE id = ?", Number(row.id))
      } else if (trigger.prompt.includes('The card names a pull request.') &&
        (trigger.runners?.length ?? 0) > 1 && trigger.runners?.every((r) => r.prompt.includes('The card names a pull request.'))) {
        run("UPDATE columns SET review_role = 'pr-review' WHERE id = ?", Number(row.id))
      }
    }
  },
  // 38: recognize customized stock Review prompts without rewriting them.
  backfillCustomReviewRoles,
  // 39: persist Build purpose, reconciling the branch that used 36 for Build.
  (step) => {
    const { addColumn, all, run } = step
    if (!addColumn('columns', 'build_role', 'TEXT')) {
      // The Build branch already applied this migration at 36 and skipped the Review backfill.
      backfillCustomReviewRoles(step)
    }
    if (!addColumn('runs', 'build_role', 'TEXT')) return
    for (const row of all('SELECT id, trigger_json FROM columns WHERE trigger_json IS NOT NULL')) {
      let trigger: Trigger
      try { trigger = JSON.parse(String(row.trigger_json)) as Trigger } catch { continue }
      if (trigger.prompt === STOCK_BUILD_PROMPT || trigger.prompt === VERIFICATION_STOCK_BUILD_PROMPT || trigger.prompt === LEGACY_STOCK_BUILD_PROMPT)
        run("UPDATE columns SET build_role = 'build' WHERE id = ?", Number(row.id))
    }
    run("UPDATE runs SET build_role = 'build' WHERE column_id IN (SELECT id FROM columns WHERE build_role = 'build')")
  },
  // 40: databases from the handoff branches used versions 33–37 before upstream's epic context landed.
  ({ addColumn }) => {
    addColumn('tasks', 'uses_epic_context', 'INTEGER NOT NULL DEFAULT 0')
    addColumn('tasks', 'epic_base_sha', 'TEXT')
  },
  // 41: recognize customized Build stages on boards that predate explicit stage settings.
  (step) => {
    const { all, run } = step
    backfillCustomReviewRoles(step)
    const columns = all('SELECT id, name, review_role, build_role, trigger_json FROM columns WHERE trigger_json IS NOT NULL')
      .flatMap((row) => {
        try { return [{ row, trigger: JSON.parse(String(row.trigger_json)) as Trigger }] }
        catch { return [] }
      })
    const correctionTargets = new Set(columns.filter(({ row }) => row.review_role === 'review').map(({ trigger }) => trigger.onFailure))
    for (const { row, trigger } of columns) {
      if (row.review_role || trigger.permission !== 'full' || row.build_role) continue
      if (row.name !== 'Build' && !correctionTargets.has(Number(row.id))) continue
      run("UPDATE columns SET build_role = 'build' WHERE id = ?", Number(row.id))
      run("UPDATE runs SET build_role = 'build' WHERE column_id = ? AND fanout_group_id IS NULL", Number(row.id))
    }
  },
  // 42: every full-auto step supplies Build evidence now, whatever its name; include the work it already did.
  ({ all, run }) => {
    for (const row of all('SELECT id, trigger_json FROM columns WHERE trigger_json IS NOT NULL AND review_role IS NULL')) {
      let trigger: Trigger
      try { trigger = JSON.parse(String(row.trigger_json)) as Trigger } catch { continue }
      if (trigger.permission === 'full') run("UPDATE runs SET build_role = 'build' WHERE column_id = ? AND fanout_group_id IS NULL", Number(row.id))
    }
  },
  // 43: notify only. Finishing no longer merges, pushes or opens PRs, so work delivered that way counts as finished,
  // and so do Done cards whose delivery failed (their branch is kept). Verification failures still need the user.
  ({ run }) => {
    const inDone = 'column_id IN (SELECT id FROM columns WHERE is_done = 1)'
    run("UPDATE boards SET finish_mode = 'notify'")
    run(`UPDATE tasks SET finished_at = COALESCE(merged_at, published_at, datetime('now')) WHERE finished_at IS NULL
      AND (merged_at IS NOT NULL OR published_at IS NOT NULL OR (pr_url IS NOT NULL AND pr_number IS NULL AND ${inDone}))`)
    run(`UPDATE tasks SET finish_error = NULL, finished_at = COALESCE(finished_at, datetime('now'))
      WHERE finish_error IS NOT NULL AND finish_error NOT LIKE 'Required verification%' AND branch IS NOT NULL
      AND NOT (uses_epic_context = 1 AND merge_base IS NULL) AND ${inDone}`)
  },
  // 44: a workflow remembers its AGENTS.md card, and unedited Review PR / QA prompts get their fixed text. The old
  // texts are recognized by hash. A review with a failure route keeps its prompt: it still sends defects there.
  ({ addColumn, all, run }) => {
    addColumn('workflows', 'guidance_task_id', 'INTEGER REFERENCES tasks(id) ON DELETE SET NULL')
    const fixed = (p: string) => {
      const [id, stage, runner] = OLD_TEMPLATE_PROMPTS[createHash('sha256').update(p).digest('hex')] ?? []
      return workflowTemplate(id ?? '')?.stages.find((s) => s.key === stage)?.agent?.runners[runner!]?.prompt ?? p
    }
    for (const row of all('SELECT id, review_role, trigger_json FROM columns WHERE trigger_json IS NOT NULL')) {
      let trigger: Trigger
      try { trigger = JSON.parse(String(row.trigger_json)) as Trigger } catch { continue }
      if (typeof trigger.prompt !== 'string' || (row.review_role === 'pr-review' && trigger.onFailure)) continue
      const next = { ...trigger, prompt: fixed(trigger.prompt), ...(trigger.runners ? { runners: trigger.runners.map((r) => ({ ...r, prompt: fixed(r.prompt) })) } : {}) }
      if (JSON.stringify(next) !== JSON.stringify(trigger)) run('UPDATE columns SET trigger_json = ? WHERE id = ?', JSON.stringify(next), Number(row.id))
    }
  },
  // epic sessions: persist epic conversations and their artifacts
  ({ exec }) => exec(`CREATE TABLE IF NOT EXISTS epic_sessions (id INTEGER PRIMARY KEY AUTOINCREMENT, epic_id INTEGER NOT NULL REFERENCES epics(id) ON DELETE CASCADE, mode TEXT NOT NULL CHECK (mode IN ('chat','brainstorm','breakdown')), harness_id TEXT NOT NULL, model TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT);
    CREATE TABLE IF NOT EXISTS epic_session_events (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES epic_sessions(id) ON DELETE CASCADE, event TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS epic_session_artifacts (id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES epic_sessions(id) ON DELETE CASCADE, name TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE INDEX IF NOT EXISTS epic_sessions_epic ON epic_sessions(epic_id, id);
    CREATE INDEX IF NOT EXISTS epic_session_events_session ON epic_session_events(session_id, id);`),
  // epic artifacts: remember how far the epic artifact history has consumed the durable transcript.
  ({ exec }) => exec(`CREATE TABLE IF NOT EXISTS epic_session_artifact_checkpoints (
    session_id INTEGER PRIMARY KEY REFERENCES epic_sessions(id) ON DELETE CASCADE,
    event_id INTEGER NOT NULL DEFAULT 0
  )`),
  // epic design: append-only versioned technical design documents for epics
  ({ exec }) => exec(`CREATE TABLE IF NOT EXISTS epic_design_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    epic_id INTEGER NOT NULL REFERENCES epics(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    content TEXT NOT NULL,
    author TEXT NOT NULL CHECK (author IN ('user','agent')),
    change_note TEXT NOT NULL DEFAULT '',
    session_id INTEGER REFERENCES epic_sessions(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (epic_id, version)
  )`),
  // added Claude Code harnesses: each is tied to its own config directory
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS added_harnesses (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )`)
  },
  // 49: card browser tabs, restored on first use of the card's browser
  ({ exec }) => exec(`
    CREATE TABLE IF NOT EXISTS browser_tabs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      url TEXT NOT NULL,
      title TEXT,
      last_active_at TEXT
    );
    CREATE INDEX IF NOT EXISTS browser_tabs_task ON browser_tabs(task_id, position);
  `),
  // 50: documents an epic's chat sessions saved besides epic.md, tasks.json and design.md (an audit, research notes…)
  ({ exec }) => exec(`
    CREATE TABLE IF NOT EXISTS epic_artifacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, epic_id INTEGER NOT NULL REFERENCES epics(id) ON DELETE CASCADE,
      name TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (epic_id, name));
  `),
  // 51: reasoning effort. Columns keep theirs inside the trigger JSON; cards and runs get a column each.
  // NULL on a card means inherit; '' on a run means the harness default.
  ({ addColumn }) => {
    addColumn('tasks', 'effort', 'TEXT')
    addColumn('runs', 'effort', "TEXT NOT NULL DEFAULT ''")
  },
  // 52: sampling temperature. Columns keep theirs inside the trigger JSON; cards and runs get a column each.
  // NULL on a card means inherit; NULL on a run means the harness/model default.
  ({ addColumn }) => {
    addColumn('tasks', 'temperature', 'REAL')
    addColumn('runs', 'temperature', 'REAL')
  }
]




/** The Build prompt shipped before verification output was available; the migration recognizes exactly this text. */
export const LEGACY_STOCK_BUILD_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.'

/** The verification-era stock Build prompt (still recognized and upgraded by the script migration). */
export const VERIFICATION_STOCK_BUILD_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nPlan (artifact plan.md, may be empty):\n{{artifact.plan.md}}\n\nNotes from the previous step:\n{{prev.summary}}\n\nLatest non-passing verification checks (empty when the last checks passed):\n{{verification.output}}\n\nFindings from the last review (artifact review.md, empty before the first review):\n{{artifact.review.md}}\n\nImplement the task in this repository. If there are review findings, fix them. Commit your changes with a clear message, then summarize what you changed.'

/** Exact stock Review prompt before the evidence variable. */
export const LEGACY_STOCK_REVIEW_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nReview these changes (branch {{branch}} vs {{base}}). Read the surrounding code as needed. ' +
  'Save a structured step-by-step review guide as an artifact named review-guide.json with shape: ' +
  '{"summary":"...","steps":[{"id":"step-1","title":"...","description":"...","files":["path/to/file"],"hunks":[{"file":"path/to/file","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path/to/file","line":10,"severity":"info|warning|issue","body":"..."}]}]}. ' +
  'Also save your findings as an artifact named review.md: bugs, risks and missing pieces, concisely (or "No issues found."). ' +
  'If anything must be fixed before merging, end with [FAILED] and a one-line summary, and the task goes back to Build. ' +
  'Do not fail over style nits or optional suggestions. You cannot run commands in this session. Do not try to run tests, servers or browsers. Judge whether checks ran from evidence: ' +
  'script output, run reports or artifacts in the diff, and the summary of the previous step. Never fail a card only because you could not run something yourself.\n\n{{diff}}'

/** Exact evidence-era stock Review prompt shipped immediately before the evidence handoff wording update. */
export const PREVIOUS_STOCK_REVIEW_PROMPT = 'Task: {{task.title}}\n\n{{task.description}}\n\nReview these changes (branch {{branch}} vs {{base}}). Read the surrounding code as needed. ' +
  'Verification evidence (Baton-recorded Script results and agent-reported Build summaries/artifacts; check their provenance and freshness):\n{{review.evidence}}\n\n' +
  'Save a structured step-by-step review guide as an artifact named review-guide.json with shape: ' +
  '{"summary":"...","steps":[{"id":"step-1","title":"...","description":"...","files":["path/to/file"],"hunks":[{"file":"path/to/file","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path/to/file","line":10,"severity":"info|warning|issue","body":"..."}]}]}. ' +
  'Also save your findings as an artifact named review.md: bugs, risks and missing pieces, concisely (or "No issues found."). ' +
  'If anything must be fixed before merging, end with [FAILED] and a one-line summary, and the task goes back to Build. ' +
  'Do not fail over style nits or optional suggestions. ' +
  'You cannot run commands in this session. Do not try to run tests, servers or browsers. Judge whether checks ran from evidence: ' +
  'script output, run reports or artifacts in the diff, and the summary of the previous step. Never fail a card only because you could not run something yourself.\n\n{{diff}}'

/**
 * Brings the database to the current schema version. A new file gets SCHEMA, then every step in order; `user_version`
 * records how many steps have run, so each step runs once. Each step runs in its own transaction.
 */
export function migrate(conn: Connection): void {
  conn.exec(SCHEMA)
  const all = (sql: string, ...p: Param[]) => conn.all<Row>(sql, ...p)
  const exec = (sql: string) => conn.exec(sql)
  const run = (sql: string, ...p: Param[]) => { conn.run(sql, ...p) }
  const version = () => Number(conn.get<Row>('PRAGMA user_version')?.user_version)
  const addColumn = (table: string, col: string, def: string) => {
    if (all(`PRAGMA table_info(${table})`).some((c) => c.name === col)) return false
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`)
    return true
  }
  // Analytics preview builds used versions 13–17 before upstream used those numbers.
  // Replay upstream's idempotent migrations before continuing with the combined schema.
  const analyticsPreview = version() >= 13 && version() <= 17 &&
    all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_observations'").length > 0 &&
    all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").length === 0
  if (analyticsPreview) {
    conn.exec('BEGIN')
    try {
      for (let v = 12; v < 26; v++) STEPS[v]({ exec, addColumn, all, run })
      conn.exec('PRAGMA user_version = 26; COMMIT')
    } catch (e) { conn.exec('ROLLBACK'); throw e }
  }
  for (let v = version(); v < STEPS.length; v++) {
    conn.exec('BEGIN')
    try { STEPS[v]({ exec, addColumn, all, run }); conn.exec(`PRAGMA user_version = ${v + 1}`); conn.exec('COMMIT') } catch (e) { conn.exec('ROLLBACK'); throw e }
  }
}
