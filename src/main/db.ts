import { STOCK_BUILD_PROMPT, STOCK_PLAN_PROMPT, STOCK_REVIEW_PROMPT, workflowTemplate } from '../shared/workflowTemplates'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import {
  ANALYTICS_ACTIVITY_KINDS,
  TOKEN_CATEGORIES,
  classifyCoverage,
  countersReset,
  deltaTokens,
  emptyAnalyticsRollup,
  emptyTokenCounts,
  modelKey,
  observationDedupeKey,
  validateAnalyticsQuery,
  validateAnalyticsScope,
  type ActivityAttribution,
  type AnalyticsActivityKind,
  type AnalyticsActivityRollup,
  type AnalyticsGroup,
  type AnalyticsGrouping,
  type AnalyticsMoneyTotal,
  type AnalyticsPreCollection,
  type AnalyticsQuery,
  type AnalyticsResult,
  type AnalyticsRollup,
  type AnalyticsScope,
  type BillingBasis,
  type Charge,
  type ChargeSource,
  type CollectionStatusKind,
  type Coverage,
  type EpicSessionMode,
  type HarnessIdentity,
  type ModelIdentity,
  type ObservationTimestamps,
  type TicketChatTrigger,
  type TokenCategory,
  type TokenCounts,
  type UsageObservation,
  type UsageSemantics
} from '../shared/analytics'
import { priceUsage, type PricingCoverage, type PricingCatalog } from '../shared/pricing'
import { ADHOC_PROMPT, canonicalTrigger, validateTriggerShape } from '../shared/columns'
import type { Breakdown, OverviewEpicItem, OverviewItem, OverviewResponse, OverviewSection, OverviewTaskItem, Artifact, EpicArtifact, Attachment, AttachmentScope, Attention, InboxItem, Board, BoardData, BoardScript, BoardScriptConfig, BoardSummary, BoardVerificationConfig, Column, ColumnScript, ColumnVerification, DraftTask, Epic, EpicDesignVersion, EpicDesignVersionMeta, EpicSearchResult, FanoutGroup, FanoutOutcome, FanoutStatus, PrCommentDraft, PrCommentDraftStatus, Run, SaveEpicDesignInput, SearchOptions, SearchResult, SearchSubHit, SessionEvent, Settings, SharedColumnRole, Task, TaskBlocker, TaskSearchResult, TaskStatus, TaskVerificationOverride, TaskVerificationOverrideInput, Trigger, VerificationCheck, VerificationEvidence, VerificationOutcome, VerificationOutput, VerificationOutputInput, VerificationOverride, VerificationOverrideInput, VerificationRun, VerificationRunInput, Workflow } from '../shared/types'
import { defaultWorkflow } from '../shared/workflows'
import { deriveEpicStatus, isTaskDone } from '../shared/epicStatus'
import { applyPrCommentDraftPatch } from './prs'
import { createArtifactTurn, type SessionArtifact } from './sessionArtifacts'
import { MARK_START, buildRunSearchText, formatFtsSnippet, highlightTerms, makeHighlightedExcerpt, parseSearchQuery, toFtsPhrase, toLikeContains } from './search'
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
export interface BrowserTabRow {
  id: number
  task_id: number
  position: number
  url: string
  title: string | null
  last_active_at: string | null
}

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
  }
]

export interface AddedHarnessRow {
  id: string
  type: string
  name: string
  created_at: number
}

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

/** SQL: task `x` no longer holds up its dependents — its latest session succeeded, or it sits in a done column —
 *  unless its finish failed. */
const resolved = (x: string) => `(${x}.finish_error IS NULL AND (${x}.status = 'succeeded' OR (SELECT is_done FROM columns WHERE id = ${x}.column_id) = 1))`
/** SQL: a blocker of task `t` that isn't resolved yet. The one definition of "blocked", for the runner and the UI. */
const UNRESOLVED_BLOCKER = `SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.blocked_by_id WHERE d.task_id = t.id AND NOT ${resolved('b')}`

/** Tasks with their artifact count, attachment count, blockers, and blocked/resolved state. */
const TASKS = `SELECT t.*, (SELECT count(*) FROM artifacts a WHERE a.task_id = t.id) AS artifacts,
  (SELECT count(*) FROM attachments at WHERE at.task_id = t.id AND at.scope = 'task') AS attachment_count,
  (SELECT group_concat(blocked_by_id) FROM task_deps d WHERE d.task_id = t.id) AS blocked_by,
  EXISTS (${UNRESOLVED_BLOCKER}) AS blocked, ${resolved('t')} AS resolved FROM tasks t`

const DEFAULT_SETTINGS: Settings = {
  maxConcurrency: 4, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 3, binPaths: {}, billingModes: {}, remoteAccess: false, browserEnabled: true,
  notifications: { question: true, done: true, failed: true, finished: true, epic: true, blocked: true }
}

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

export { STOCK_BUILD_PROMPT }

/** Default columns for a new board. Triggers use `harness` (the first registered one). Each ⚡ column sends successes to the next
 * column; a `failBack` column sends failures to the previous one (a failed review goes back to Build). */
function defaultColumns(harness: string): { name: string; is_done?: number; trigger?: Trigger; failBack?: true; shared_role?: SharedColumnRole; review_role?: 'review' | 'pr-review'; build_role?: 'build' }[] {
  const t = (permission: Trigger['permission'], prompt: string): Trigger =>
    ({ harness, model: '', permission, prompt, onSuccess: null, onFailure: null })
  return [
    { name: 'Backlog', shared_role: 'backlog' },
    { name: 'Plan', trigger: t('read', STOCK_PLAN_PROMPT) },
    { name: 'Build', build_role: 'build', trigger: t('full', STOCK_BUILD_PROMPT) },
    { name: 'Review', failBack: true, review_role: 'review', trigger: t('read', STOCK_REVIEW_PROMPT) },
    { name: 'Done', is_done: 1, shared_role: 'done' },
    // Where verify cards and one-off tasks wait. Last on purpose: auto-start moves cards to the next ⚡ column to
    // the right of Backlog, which must stay Plan.
    { name: 'Ad-hoc', trigger: t('full', ADHOC_PROMPT) }
  ]
}

type Row = Record<string, unknown>

/** One stage of a workflow created in one go: its agent (routes resolved by createWorkflowWithStages) or none. */
export interface WorkflowStageSpec {
  name: string
  role?: 'review' | 'pr-review' | 'build'
  trigger: Omit<Trigger, 'onSuccess' | 'onFailure'> | null
  onSuccess: number | 'done' | null
  onFailure: number | 'done' | null
}

export interface StoredAttachment extends Attachment {
  storage_key: string
}

/** A stored observation plus the contribution this write was allowed to count. */
export interface StoredUsageObservation extends UsageObservation {
  id: number
  dedupeKey: string
  /** Counted contribution per reported category; `null` where the category was not reported. */
  countedTokens: TokenCounts
  /** The counted contribution, separate from the harness-reported `charge`. */
  countedCharge: Charge
  verifiedCharge: { amount: number; currency: string } | null
}

export interface UsageRecordResult {
  observation: StoredUsageObservation
  /** False for an exact replay (the stored observation is returned unchanged). */
  inserted: boolean
  /** True for an exact replay or a repeated cumulative total that contributes nothing new. */
  duplicate: boolean
  countedTokens: TokenCounts
  countedCharge: Charge
}

export interface UsageObservationFilter {
  boardId?: number
  taskId?: number
  epicId?: number
  prNumber?: number
  sessionId?: string
  eventId?: string
  attempt?: number
  /** Restrict one attribution surface (`ticket_chat`, `epic_session` or `pr_review`). */
  attributionKind?: AnalyticsActivityKind
  /** Inclusive lower bound on `observed_at` (ISO instant). */
  observedFrom?: string
  /** Exclusive upper bound on `observed_at` (ISO instant). */
  observedUntil?: string
  /** Exact harness id. */
  harnessId?: string
  /** Exact resolved model id; no requested-model fallback. */
  resolvedModel?: string
}

export interface UsageCollectionRecord {
  status: CollectionStatusKind
  startedAt: string | null
}

export interface UsageCheckpoint {
  scopeKey: string
  scopeKind: 'session' | 'event'
  sessionId: string | null
  lastEventId: string
  lastAttempt: number
  lastObservedAt: string
  /** Model the cumulative baseline belongs to (resolved model, else requested model); `null` when unknown. */
  modelKey: string | null
  tokens: TokenCounts
  charge: Charge
}

/* ---------------------------------------------------------------------------------------------------------
 * Analytics accumulation
 *
 * Money is accumulated in integer nano-units so totals and drill-down groups reconcile exactly, regardless of
 * the order observations are added. Currencies are never added together.
 * ------------------------------------------------------------------------------------------------------ */

const MONEY_SCALE = 1_000_000_000
type MoneySum = Map<string, number>

type MutableRollup = Omit<AnalyticsRollup, 'reportedCharges' | 'piReportedCosts' | 'verifiedCharges' | 'estimates' | 'googleApiEstimates'> & {
  reportedCharges: MoneySum
  piReportedCosts: MoneySum
  verifiedCharges: MoneySum
  estimates: MoneySum
  googleApiEstimates: MoneySum
}

type MutableGroup = Omit<AnalyticsGroup, 'totals'> & { totals: MutableRollup }

interface ObservationContribution {
  estimate: { amount: number; currency: string } | null
  googleApiEstimate: { amount: number; currency: string } | null
  pricingCoverage: PricingCoverage | null
}

function emptyRollup(): MutableRollup {
  const rollup = emptyAnalyticsRollup()
  return { ...rollup, reportedCharges: new Map(), piReportedCosts: new Map(), verifiedCharges: new Map(), estimates: new Map(), googleApiEstimates: new Map() }
}

function toNano(amount: number): number {
  return Number.isFinite(amount) ? Math.round(amount * MONEY_SCALE) : 0
}

function fromNano(amount: number): number {
  const value = amount / MONEY_SCALE
  return Object.is(value, -0) ? 0 : value
}

function addMoney(sum: MoneySum, currency: string, amount: number): void {
  sum.set(currency, (sum.get(currency) ?? 0) + toNano(amount))
}

function moneyTotals(sum: MoneySum): AnalyticsMoneyTotal[] {
  return [...sum.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ currency, amount: fromNano(amount) }))
}

function finalizeRollup(rollup: MutableRollup): AnalyticsRollup {
  return { ...rollup, reportedCharges: moneyTotals(rollup.reportedCharges), piReportedCosts: moneyTotals(rollup.piReportedCosts), verifiedCharges: moneyTotals(rollup.verifiedCharges), estimates: moneyTotals(rollup.estimates), googleApiEstimates: moneyTotals(rollup.googleApiEstimates) }
}

/**
 * Price one observation using its own resolved model and observed date. The counted contribution (never the
 * cumulative reported total) is priced. Pre-collection rows are context only and are not priced at all.
 */
function priceObservation(observation: StoredUsageObservation, catalog?: PricingCatalog): ObservationContribution {
  if (observation.collection.coverage === 'pre_collection') return { estimate: null, googleApiEstimate: null, pricingCoverage: null }
  const googleComparison = observation.model.provider?.toLowerCase() === 'google' && observation.billingBasis !== 'subscription'
  const result = priceUsage({
    model: observation.model,
    tokens: observation.countedTokens,
    // Calculate a list-price comparison for Google without claiming it is a provider bill.
    billingBasis: googleComparison ? 'subscription' : observation.billingBasis,
    observedAt: observation.timestamps.observedAt,
    reportedCharge: observation.countedCharge
  }, catalog)
  return {
    estimate: googleComparison || result.estimate === null ? null : { amount: result.estimate.amount, currency: result.estimate.currency },
    googleApiEstimate: googleComparison && result.estimate !== null ? { amount: result.estimate.amount, currency: result.estimate.currency } : null,
    pricingCoverage: result.coverage
  }
}

function addObservation(rollup: MutableRollup, observation: StoredUsageObservation, contribution: ObservationContribution): void {
  rollup.observations++
  if (observation.collection.coverage === 'pre_collection') {
    rollup.preCollectionObservations++
    return // context only: never part of collected totals
  }
  if (observation.collection.coverage === 'partial') rollup.partialObservations++
  else rollup.collectedObservations++

  for (const category of TOKEN_CATEGORIES) {
    const reported = observation.tokens[category]
    const coverage = rollup.tokenCoverage[category]
    if (reported === null) coverage.absent++
    else {
      coverage.observations++
      if (reported === 0) coverage.reportedZeros++
    }
    rollup.tokens[category] += observation.countedTokens[category] ?? 0
  }

  rollup.billingCounts[observation.billingBasis]++
  if (observation.verifiedCharge && observation.collection.coverage === 'collected') {
    addMoney(rollup.verifiedCharges, observation.verifiedCharge.currency, observation.verifiedCharge.amount)
    rollup.verifiedChargeCount++
  }
  const charge = observation.countedCharge
  if (charge === null) {
    rollup.chargeCoverage.absent++
  } else {
    rollup.chargeCoverage.reported++
    if (charge.amount === 0) rollup.chargeCoverage.reportedZeros++
    addMoney(rollup.reportedCharges, charge.currency, charge.amount)
    if (observation.harness.id === 'pi') addMoney(rollup.piReportedCosts, charge.currency, charge.amount)
  }

  if (contribution.pricingCoverage !== null) rollup.costCoverage[contribution.pricingCoverage]++
  if (contribution.estimate !== null) {
    addMoney(rollup.estimates, contribution.estimate.currency, contribution.estimate.amount)
  }
  if (contribution.googleApiEstimate !== null) {
    addMoney(rollup.googleApiEstimates, contribution.googleApiEstimate.currency, contribution.googleApiEstimate.amount)
  }
}

function groupKey(grouping: AnalyticsGrouping, observation: StoredUsageObservation): string {
  const a = observation.attribution
  switch (grouping) {
    case 'model_day':
      return JSON.stringify([observation.timestamps.observedAt.slice(0, 10), observation.model.resolvedModel])
    case 'run':
      return observation.identity.runId === null ? 'unknown' : String(observation.identity.runId)
    case 'day':
      return /^\d{4}-\d{2}-\d{2}/.test(observation.timestamps.observedAt)
        ? observation.timestamps.observedAt.slice(0, 10)
        : 'unknown'
    case 'harness':
      return observation.harness.id === '' ? 'unknown' : observation.harness.id
    case 'resolved_model':
      return observation.model.resolvedModel ?? 'unknown'
    case 'activity_type':
      return a.kind
    case 'ticket':
      return a.kind === 'epic_session' ? 'unknown' : String(a.taskId)
    case 'epic':
      return a.kind === 'pr_review' || a.epicId === null ? 'unknown' : String(a.epicId)
    case 'pr_review':
      return a.kind === 'pr_review' ? `${a.boardId}:${a.prNumber}` : 'unknown'
  }
}

function groupDescriptor(
  grouping: AnalyticsGrouping,
  observation: StoredUsageObservation,
  taskTitles: Map<number, string>,
  epicTitles: Map<number, string>
): Omit<AnalyticsGroup, 'totals'> {
  const a = observation.attribution
  const taskId = a.kind === 'epic_session' ? null : a.taskId
  const epicId = a.kind === 'ticket_chat' ? a.epicId : a.kind === 'epic_session' ? a.epicId : null
  const day = /^\d{4}-\d{2}-\d{2}/.test(observation.timestamps.observedAt)
    ? observation.timestamps.observedAt.slice(0, 10)
    : null
  return {
    groupBy: grouping,
    key: groupKey(grouping, observation),
    day: grouping === 'day' || grouping === 'model_day' ? day : null,
    harness: grouping === 'harness' ? (observation.harness.id === '' ? null : observation.harness.id) : null,
    resolvedModel: grouping === 'resolved_model' || grouping === 'model_day' ? observation.model.resolvedModel : null,
    activity: grouping === 'activity_type' ? a.kind : null,
    ticketId: grouping === 'ticket' || grouping === 'pr_review' ? taskId : null,
    boardId: (grouping === 'ticket' || grouping === 'pr_review') && taskId !== null ? a.boardId : null,
    ticketTitle: taskId === null ? null : (taskTitles.get(taskId) ?? null),
    epicId: grouping === 'epic' ? epicId : null,
    epicTitle: epicId === null ? null : (epicTitles.get(epicId) ?? null),
    prNumber: grouping === 'pr_review' && a.kind === 'pr_review' ? a.prNumber : null,
    prUrl: grouping === 'pr_review' && a.kind === 'pr_review' ? a.prUrl : null
  }
}

export function createDb(file: string, pricingCatalog?: () => PricingCatalog) {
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
    // Analytics preview builds used versions 13–17 before upstream used those numbers.
    // Replay upstream's idempotent migrations before continuing with the combined schema.
    const version = Number((db.prepare('PRAGMA user_version').get() as Row).user_version)
    const analyticsPreview = version >= 13 && version <= 17 &&
      all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'usage_observations'").length > 0 &&
      all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").length === 0
    if (analyticsPreview) {
      db.exec('BEGIN')
      try {
        for (let v = 12; v < 26; v++) STEPS[v]({ exec, addColumn, all, run })
        db.exec('PRAGMA user_version = 26; COMMIT')
      } catch (e) { db.exec('ROLLBACK'); throw e }
    }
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
  const addEpicSessionArtifact = (id: number, name: string, content: string) => void run(
    'INSERT INTO epic_session_artifacts (session_id, name, content) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM epic_sessions WHERE id = ?)',
    id, name, content, id)
  const commitEpicSessionArtifacts = (id: number, artifacts: SessionArtifact[]) => {
    for (const { name, content } of artifacts) {
      if (name === 'epic.md' || name === 'tasks.json' || name === 'design.md') addEpicSessionArtifact(id, name, content)
    }
    run(`UPDATE epic_session_artifact_checkpoints
      SET event_id = (SELECT COALESCE(MAX(id), 0) FROM epic_session_events WHERE session_id = ?)
      WHERE session_id = ?`, id, id)
  }
  tx(() => {
    // The transcript is written before artifact reconciliation, so even a force-quit can leave recoverable saves.
    const pending = all<{ session_id: number; event_id: number }>(`
      SELECT c.session_id, c.event_id FROM epic_session_artifact_checkpoints c
      JOIN epic_sessions s ON s.id = c.session_id
      WHERE s.status IN ('running', 'stopped', 'failed') AND EXISTS (
        SELECT 1 FROM epic_session_events e WHERE e.session_id = c.session_id AND e.id > c.event_id
      )`)
    for (const { session_id, event_id } of pending) {
      const artifacts: SessionArtifact[] = []
      let turn = createArtifactTurn()
      for (const { event } of all<{ event: string }>(
        'SELECT event FROM epic_session_events WHERE session_id = ? AND id > ? ORDER BY id', session_id, event_id)) {
        const parsed = JSON.parse(event) as SessionEvent
        if (parsed.kind === 'turn_end') {
          artifacts.push(...turn.artifacts(parsed.response))
          turn = createArtifactTurn()
        } else turn.record(parsed)
      }
      commitEpicSessionArtifacts(session_id, artifacts.concat(turn.artifacts()))
    }
    run("UPDATE epics SET attention = NULL WHERE attention = 'question' AND id IN (SELECT epic_id FROM epic_sessions WHERE status IN ('running', 'question'))")
    run("UPDATE epic_sessions SET status = 'stopped', ended_at = datetime('now') WHERE status IN ('running', 'question')")
  })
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
  const toTask = ({ pr_comment_drafts_json, queued_attachments_json: _qa, blocker_json, workflow_id, uses_epic_context, epic_base_sha, ...r }: Row): Task => ({
    ...r,
    ...(uses_epic_context ? { uses_epic_context: true } : {}),
    ...(epic_base_sha ? { epic_base_sha: String(epic_base_sha) } : {}),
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
      review_role: (c.review_role as 'review' | 'pr-review' | null) ?? null,
      build_role: (c.build_role as 'build' | null) ?? null,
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
    return { total: tasks.length, done: tasks.filter((t) => isTaskDone(t, doneColumnIds)).length }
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

  // usage: storage and idempotent accounting
  const sameTokenCounts = (a: TokenCounts, b: TokenCounts) => TOKEN_CATEGORIES.every((category) => a[category] === b[category])
  const checkpointTokens = (r: Row): TokenCounts => ({
    input: r.input_baseline as number | null,
    output: r.output_baseline as number | null,
    cache_read: r.cache_read_baseline as number | null,
    cache_write: r.cache_write_baseline as number | null,
    reasoning: r.reasoning_baseline as number | null
  })
  const checkpointCharge = (r: Row): Charge => r.charge_baseline_amount === null ? null : {
    amount: r.charge_baseline_amount as number,
    currency: r.charge_baseline_currency as string,
    source: r.charge_baseline_source as ChargeSource
  }
  const toCheckpoint = (r: Row): UsageCheckpoint => ({
    scopeKey: r.scope_key as string,
    scopeKind: r.scope_kind as 'session' | 'event',
    sessionId: r.session_id as string | null,
    lastEventId: r.last_event_id as string,
    lastAttempt: r.last_attempt as number,
    lastObservedAt: r.last_observed_at as string,
    modelKey: (r.model_key as string | null) ?? null,
    tokens: checkpointTokens(r),
    charge: checkpointCharge(r)
  })
  const checkpointScope = (identity: UsageObservation['identity'], model: string | null) =>
    (identity.sessionId !== null ? `session:${identity.sessionId}` : `event:${identity.eventId}`) + `#model:${model ?? ''}`

  const toStoredUsageObservation = (r: Row): StoredUsageObservation => {
    const id = r.id as number
    const tokens = emptyTokenCounts()
    const countedTokens = emptyTokenCounts()
    for (const t of all<{ category: TokenCategory; reported_count: number; counted_count: number }>(
      'SELECT category, reported_count, counted_count FROM usage_token_counts WHERE observation_id = ? ORDER BY category', id)) {
      tokens[t.category] = t.reported_count
      countedTokens[t.category] = t.counted_count
    }
    const chargeRow = get<{
      reported_amount: number; currency: string; source: ChargeSource; counted_amount: number
    }>('SELECT reported_amount, currency, source, counted_amount FROM usage_charges WHERE observation_id = ?', id)
    const charge: Charge = chargeRow
      ? { amount: chargeRow.reported_amount, currency: chargeRow.currency, source: chargeRow.source }
      : null
    const countedCharge: Charge = chargeRow
      ? { amount: chargeRow.counted_amount, currency: chargeRow.currency, source: chargeRow.source }
      : null

    const verified = get<{ amount: number; currency: string }>('SELECT amount, currency FROM verified_usage_charges WHERE observation_id = ?', id)

    let attribution: ActivityAttribution
    if (r.attribution_kind === 'ticket_chat') {
      attribution = {
        kind: 'ticket_chat',
        boardId: r.board_id as number,
        taskId: r.task_id as number,
        epicId: r.epic_id as number | null,
        trigger: r.ticket_trigger as TicketChatTrigger
      }
    } else if (r.attribution_kind === 'epic_session') {
      attribution = {
        kind: 'epic_session',
        boardId: r.board_id as number,
        epicId: r.epic_id as number,
        mode: r.epic_mode as EpicSessionMode
      }
    } else if (r.attribution_kind === 'pr_review') {
      attribution = {
        kind: 'pr_review',
        boardId: r.board_id as number,
        taskId: r.task_id as number,
        prNumber: r.pr_number as number,
        prUrl: r.pr_url as string | null
      }
    } else {
      throw new Error(`Unknown usage attribution kind: ${String(r.attribution_kind)}`)
    }

    return {
      id,
      dedupeKey: r.dedupe_key as string,
      schemaVersion: r.schema_version as 1,
      event: 'usage_observation',
      identity: {
        eventId: r.event_id as string,
        sessionId: r.session_id as string | null,
        runId: r.run_id as number | null,
        attempt: r.attempt as number
      },
      attribution,
      model: {
        provider: r.provider as string | null,
        requestedModel: r.requested_model as string | null,
        resolvedModel: r.resolved_model as string | null
      } satisfies ModelIdentity,
      tokens,
      semantics: r.semantics as UsageSemantics,
      charge,
      billingBasis: r.billing_basis as BillingBasis,
      timestamps: {
        observedAt: r.observed_at as string,
        sessionStartedAt: r.session_started_at as string | null,
        collectedAt: r.collected_at as string,
        durationMs: r.duration_ms as number | null
      } satisfies ObservationTimestamps,
      collection: { status: r.collection_status as CollectionStatusKind, coverage: r.coverage as Coverage },
      harness: { id: r.harness_id as string, version: r.harness_version as string | null } satisfies HarnessIdentity,
      countedTokens,
      countedCharge,
      verifiedCharge: verified ? { amount: verified.amount, currency: verified.currency } : null
    }
  }
  const loadUsageObservation = (id: number) => {
    const r = get<Row>('SELECT * FROM usage_observations WHERE id = ?', id)
    return r ? toStoredUsageObservation(r) : undefined
  }
  const readUsageCollectionState = (): UsageCollectionRecord => {
    const r = get<{ status: CollectionStatusKind; started_at: string | null }>(
      'SELECT status, started_at FROM usage_collection_state WHERE id = 1')
    return r ? { status: r.status, startedAt: r.started_at } : { status: 'not_started', startedAt: null }
  }
  const listUsage = (filter: UsageObservationFilter = {}): StoredUsageObservation[] => {
    const where: string[] = []
    const params: (string | number)[] = []
    if (filter.boardId !== undefined) { where.push('board_id = ?'); params.push(filter.boardId) }
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId) }
    if (filter.epicId !== undefined) { where.push('epic_id = ?'); params.push(filter.epicId) }
    if (filter.prNumber !== undefined) { where.push('pr_number = ?'); params.push(filter.prNumber) }
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); params.push(filter.sessionId) }
    if (filter.eventId !== undefined) { where.push('event_id = ?'); params.push(filter.eventId) }
    if (filter.attempt !== undefined) { where.push('attempt = ?'); params.push(filter.attempt) }
    if (filter.attributionKind !== undefined) { where.push('attribution_kind = ?'); params.push(filter.attributionKind) }
    if (filter.observedFrom !== undefined) { where.push('observed_at >= ?'); params.push(filter.observedFrom) }
    if (filter.observedUntil !== undefined) { where.push('observed_at < ?'); params.push(filter.observedUntil) }
    if (filter.harnessId !== undefined) { where.push('harness_id = ?'); params.push(filter.harnessId) }
    if (filter.resolvedModel !== undefined) { where.push('resolved_model = ?'); params.push(filter.resolvedModel) }
    const sql = `SELECT * FROM usage_observations${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY observed_at, id`
    return all<Row>(sql, ...params).map(toStoredUsageObservation)
  }
  const countedTokenContribution = (
    observation: UsageObservation, coverage: Coverage, previous: TokenCounts | null, repeated: boolean
  ): TokenCounts => {
    // Pre-collection is context only. The first cumulative total of a session that predates collection only
    // seeds the baseline (partial); later deltas, and full totals for sessions that started in the window, count.
    const contribution = coverage === 'pre_collection' || repeated
      ? null
      : observation.semantics === 'incremental' || previous === null
        ? (coverage === 'partial' ? null : observation.tokens)
        : deltaTokens(previous, observation.tokens)
    const counted = emptyTokenCounts()
    for (const category of TOKEN_CATEGORIES) {
      counted[category] = observation.tokens[category] === null ? null : (contribution?.[category] ?? 0)
    }
    return counted
  }
  const countedChargeContribution = (
    observation: UsageObservation, coverage: Coverage, previous: Charge, repeated: boolean
  ): Charge => {
    const reported = observation.charge
    if (reported === null) return null
    if (coverage === 'pre_collection' || repeated) return { ...reported, amount: 0 }
    if (observation.semantics === 'incremental') return { ...reported }
    if (previous === null) return coverage === 'partial' ? { ...reported, amount: 0 } : { ...reported }
    if (previous.currency !== reported.currency) return { ...reported }
    return { ...reported, amount: Math.max(0, reported.amount - previous.amount) }
  }

  function readSettings(): Settings {
    const row = get<{ value: string }>("SELECT value FROM settings WHERE key = 'app'")
    const saved: Partial<Settings> = row ? JSON.parse(row.value) : {}
    return { ...DEFAULT_SETTINGS, ...saved, notifications: { ...DEFAULT_SETTINGS.notifications, ...saved.notifications } }
  }

  return {
    close: () => db.close(),

    createEpicSession: (epicId: number, mode: 'chat' | 'brainstorm' | 'breakdown', harnessId: string, model: string): number => tx(() => {
      const id = Number(run("INSERT INTO epic_sessions (epic_id, mode, harness_id, model, status) VALUES (?, ?, ?, ?, 'running')", epicId, mode, harnessId, model).lastInsertRowid)
      run('INSERT INTO epic_session_artifact_checkpoints (session_id) VALUES (?)', id)
      return id
    }),
    setEpicSessionStatus: (id: number, status: 'running' | 'question' | 'done' | 'failed' | 'stopped') =>
      void run("UPDATE epic_sessions SET status = ?, ended_at = CASE WHEN ? IN ('done', 'failed', 'stopped') THEN COALESCE(ended_at, datetime('now')) ELSE NULL END WHERE id = ?", status, status, id),
    // A stopping process can still emit output after its epic or board has been deleted.
    addEpicSessionEvent: (id: number, event: SessionEvent) => void run(
      'INSERT INTO epic_session_events (session_id, event) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM epic_sessions WHERE id = ?)',
      id, JSON.stringify(event), id),
    addEpicSessionArtifact,
    commitEpicSessionArtifacts: (id: number, artifacts: SessionArtifact[]) => tx(() => commitEpicSessionArtifacts(id, artifacts)),
    listEpicSessions: (epicId: number) => all<{ id: number; epic_id: number; mode: string; harness_id: string; model: string; status: string; started_at: string; ended_at: string | null; event_count: number }>('SELECT s.*, (SELECT count(*) FROM epic_session_events e WHERE e.session_id = s.id) AS event_count FROM epic_sessions s WHERE s.epic_id = ? ORDER BY s.id DESC', epicId),
    getEpicSession: (id: number) => get<{ id: number; epic_id: number; mode: string; harness_id: string; model: string; status: string; started_at: string; ended_at: string | null }>('SELECT * FROM epic_sessions WHERE id = ?', id),
    epicSessionEvents: (id: number): SessionEvent[] => all<{ event: string }>('SELECT event FROM epic_session_events WHERE session_id = ? ORDER BY id', id).map((e) => JSON.parse(e.event) as SessionEvent),
    epicSessionArtifacts: (id: number) => all<{ id: number; session_id: number; name: string; content: string; created_at: string }>('SELECT id, session_id, name, content, created_at FROM epic_session_artifacts WHERE session_id = ? ORDER BY id', id),

    saveEpicDesign(epicId: number, input: SaveEpicDesignInput): EpicDesignVersion {
      if (!input.content || !input.content.trim()) throw new Error('Design document content cannot be empty')
      return tx(() => {
        const row = get<{ next: number }>('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM epic_design_versions WHERE epic_id = ?', epicId)
        const version = row?.next ?? 1
        const id = Number(run(
          'INSERT INTO epic_design_versions (epic_id, version, content, author, change_note, session_id) VALUES (?, ?, ?, ?, ?, ?)',
          epicId, version, input.content, input.author, input.changeNote ?? '', input.sessionId ?? null
        ).lastInsertRowid)
        return get<EpicDesignVersion>('SELECT * FROM epic_design_versions WHERE id = ?', id)!
      })
    },
    listEpicDesignVersions: (epicId: number): EpicDesignVersionMeta[] =>
      all<EpicDesignVersionMeta>(
        'SELECT version, author, change_note, session_id, created_at FROM epic_design_versions WHERE epic_id = ? ORDER BY version DESC',
        epicId
      ),
    getEpicDesignVersion: (epicId: number, version: number): EpicDesignVersion | null =>
      get<EpicDesignVersion>('SELECT * FROM epic_design_versions WHERE epic_id = ? AND version = ?', epicId, version) ?? null,
    getEpicDesign: (epicId: number): EpicDesignVersion | null =>
      get<EpicDesignVersion>('SELECT * FROM epic_design_versions WHERE epic_id = ? ORDER BY version DESC LIMIT 1', epicId) ?? null,

    // settings
    getSettings: readSettings,
    /** Missing keys fall back to the defaults. */
    saveSettings(s: Partial<Settings>) {
      run("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        JSON.stringify(s))
    },

    // usage observations (append-only history, independent of the current card/run rows)
    /**
     * Record one observation atomically with its token/charge details and cumulative checkpoint. An exact replay
     * returns the stored observation unchanged; a repeated cumulative total is stored for its timestamp but
     * counts zero. The stored collection state, not the observation's snapshot, decides coverage.
     */
    recordUsageObservation(observation: UsageObservation): UsageRecordResult {
      return tx(() => {
        const dedupeKey = observationDedupeKey(observation)
        const existing = get<Row>('SELECT * FROM usage_observations WHERE dedupe_key = ?', dedupeKey)
        if (existing) {
          const stored = toStoredUsageObservation(existing)
          return {
            observation: stored, inserted: false, duplicate: true,
            countedTokens: stored.countedTokens, countedCharge: stored.countedCharge
          }
        }

        const collection = readUsageCollectionState()
        const semantics = observation.semantics
        const model = modelKey(observation.model)
        const checkpointRow = semantics === 'cumulative'
          ? get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE scope_key = ?', checkpointScope(observation.identity, model))
          : undefined
        // A model change has no baseline of its own yet. The session's other-model checkpoint still proves the
        // session is already inside the collection window, so the first new-model total counts in full.
        const sessionCheckpoint = !checkpointRow && semantics === 'cumulative' && observation.identity.sessionId !== null
          ? get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE session_id = ? ORDER BY last_observed_at DESC, scope_key LIMIT 1',
            observation.identity.sessionId)
          : undefined
        const previousTokens = checkpointRow ? checkpointTokens(checkpointRow) : null
        const previousCharge = checkpointRow ? checkpointCharge(checkpointRow) : null
        const counterReset = previousTokens !== null && countersReset(previousTokens, observation.tokens)
        const baselineObservedAt = (checkpointRow ?? sessionCheckpoint)?.last_observed_at
        const coverage = classifyCoverage(observation, {
          status: collection.status,
          startedAt: collection.startedAt,
          baselineObservedAt: typeof baselineObservedAt === 'string' ? baselineObservedAt : null,
          counterReset
        })
        const repeated = previousTokens !== null && sameTokenCounts(previousTokens, observation.tokens)
        const countedTokens = countedTokenContribution(observation, coverage, previousTokens, repeated)
        const countedCharge = countedChargeContribution(observation, coverage, previousCharge, repeated)

        const a = observation.attribution
        const taskId = a.kind === 'epic_session' ? null : a.taskId
        const epicId = a.kind === 'pr_review' ? null : a.epicId
        const ticketTrigger = a.kind === 'ticket_chat' ? a.trigger : null
        const epicMode = a.kind === 'epic_session' ? a.mode : null
        const prNumber = a.kind === 'pr_review' ? a.prNumber : null
        const prUrl = a.kind === 'pr_review' ? a.prUrl : null

        const id = Number(run(`INSERT INTO usage_observations (
          schema_version, event_id, dedupe_key, session_id, run_id, attempt,
          attribution_kind, board_id, task_id, epic_id, ticket_trigger, epic_mode, pr_number, pr_url,
          provider, requested_model, resolved_model, semantics, billing_basis, harness_id, harness_version,
          observed_at, session_started_at, collected_at, duration_ms, collection_status, coverage
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          observation.schemaVersion, observation.identity.eventId, dedupeKey, observation.identity.sessionId,
          observation.identity.runId, observation.identity.attempt,
          a.kind, a.boardId, taskId, epicId, ticketTrigger, epicMode, prNumber, prUrl,
          observation.model.provider, observation.model.requestedModel, observation.model.resolvedModel,
          semantics, observation.billingBasis !== 'unknown' ? observation.billingBasis
            : (readSettings().billingModes?.[observation.model.provider?.toLowerCase() ?? `harness-${observation.harness.id}`] ?? 'unknown'),
          observation.harness.id, observation.harness.version,
          observation.timestamps.observedAt, observation.timestamps.sessionStartedAt,
          observation.timestamps.collectedAt, observation.timestamps.durationMs,
          collection.status, coverage).lastInsertRowid)

        for (const category of TOKEN_CATEGORIES) {
          const reported = observation.tokens[category]
          if (reported === null) continue // absent means the harness did not report it; a reported 0 is stored
          run('INSERT INTO usage_token_counts (observation_id, category, reported_count, counted_count) VALUES (?, ?, ?, ?)',
            id, category, reported, countedTokens[category] ?? 0)
        }
        if (observation.charge !== null) {
          run(`INSERT INTO usage_charges (observation_id, reported_amount, currency, source, counted_amount)
               VALUES (?, ?, ?, ?, ?)`,
            id, observation.charge.amount, observation.charge.currency, observation.charge.source, countedCharge?.amount ?? 0)
        }

        if (semantics === 'cumulative') {
          const nextTokens = previousTokens ?? emptyTokenCounts()
          for (const category of TOKEN_CATEGORIES) {
            const current = observation.tokens[category]
            if (current !== null) nextTokens[category] = current // keep the last known baseline for unreported categories
          }
          // A repeated total must not absorb a new charge into the baseline: it was not counted this time.
          const nextCharge = repeated || observation.charge === null ? previousCharge : observation.charge
          run(`INSERT INTO usage_cumulative_checkpoints (
            scope_key, scope_kind, session_id, model_key, last_event_id, last_attempt, last_observed_at,
            input_baseline, output_baseline, cache_read_baseline, cache_write_baseline, reasoning_baseline,
            charge_baseline_amount, charge_baseline_currency, charge_baseline_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(scope_key) DO UPDATE SET
            scope_kind = excluded.scope_kind, session_id = excluded.session_id, model_key = excluded.model_key,
            last_event_id = excluded.last_event_id, last_attempt = excluded.last_attempt,
            last_observed_at = excluded.last_observed_at,
            input_baseline = excluded.input_baseline, output_baseline = excluded.output_baseline,
            cache_read_baseline = excluded.cache_read_baseline, cache_write_baseline = excluded.cache_write_baseline,
            reasoning_baseline = excluded.reasoning_baseline,
            charge_baseline_amount = excluded.charge_baseline_amount,
            charge_baseline_currency = excluded.charge_baseline_currency,
            charge_baseline_source = excluded.charge_baseline_source,
            updated_at = datetime('now')`,
            checkpointScope(observation.identity, model), observation.identity.sessionId === null ? 'event' : 'session',
            observation.identity.sessionId, model, observation.identity.eventId, observation.identity.attempt,
            observation.timestamps.observedAt,
            nextTokens.input, nextTokens.output, nextTokens.cache_read, nextTokens.cache_write, nextTokens.reasoning,
            nextCharge?.amount ?? null, nextCharge?.currency ?? null, nextCharge?.source ?? null)
        }

        const stored = loadUsageObservation(id)!
        return {
          observation: stored, inserted: true, duplicate: repeated,
          countedTokens: stored.countedTokens, countedCharge: stored.countedCharge
        }
      })
    },
    getUsageCollectionState: (): UsageCollectionRecord => readUsageCollectionState(),
    /** Start collection once for this installation. Later calls keep the original `started_at`. */
    startUsageCollection(startedAt = new Date().toISOString()): UsageCollectionRecord {
      const current = readUsageCollectionState()
      if (current.status === 'active' && current.startedAt !== null) return current
      run(`INSERT INTO usage_collection_state (id, status, started_at) VALUES (1, 'active', ?)
           ON CONFLICT(id) DO UPDATE SET status = 'active',
             started_at = COALESCE(usage_collection_state.started_at, excluded.started_at)`, startedAt)
      return readUsageCollectionState()
    },
    listUsageObservations: (filter: UsageObservationFilter = {}) => listUsage(filter),
    saveVerifiedOpenRouterCharge(observationId: number, generationId: string, amount: number): boolean {
      if (!Number.isFinite(amount) || amount < 0 || !/^gen-[0-9A-Za-z-]{1,124}$/.test(generationId)) throw new Error('Invalid verified charge')
      const observation = loadUsageObservation(observationId)
      if (!observation || observation.model.provider !== 'openrouter' || observation.semantics !== 'incremental' || observation.billingBasis === 'subscription' || observation.collection.coverage !== 'collected' || observation.identity.eventId !== `pi:${generationId}`) throw new Error('Generation does not match a collected OpenRouter observation')
      return Number(run(`INSERT OR IGNORE INTO verified_usage_charges (observation_id, provider, provider_request_id, amount, currency, verified_at) VALUES (?, 'openrouter', ?, ?, 'USD', ?)`, observationId, generationId, amount, new Date().toISOString()).changes) > 0
    },
    usageObservationsForTicket: (taskId: number) => listUsage({ taskId }),
    usageObservationsForEpic: (epicId: number) => listUsage({ epicId }),
    usageObservationsForPr: (boardId: number, prNumber: number) => listUsage({ boardId, prNumber }),
    usageObservationsForBoard: (boardId: number) => listUsage({ boardId }),
    usageObservationsForSession: (sessionId: string) => listUsage({ sessionId }),
    /**
     * One filtered analytics query shared by every scope. Scope predicates and common filters are applied here
     * only, so global/board/ticket/chat boundaries cannot drift. Group totals are accumulated from the same
     * per-observation contributions as the ungrouped totals.
     */
    getAnalytics(scope: AnalyticsScope, scopeId: number | null | undefined, query: AnalyticsQuery = {}): AnalyticsResult {
      const scopeRef = validateAnalyticsScope(scope, scopeId)
      const canonical = validateAnalyticsQuery(query)
      const filter: UsageObservationFilter = {}
      if (scopeRef.kind === 'board') filter.boardId = scopeRef.id!
      if (scopeRef.kind === 'ticket') filter.taskId = scopeRef.id!
      if (scopeRef.kind === 'chat') {
        filter.taskId = scopeRef.id!
        filter.attributionKind = 'ticket_chat'
      }
      if (canonical.dates.startInclusive !== null) filter.observedFrom = canonical.dates.startInclusive
      if (canonical.dates.endExclusive !== null) filter.observedUntil = canonical.dates.endExclusive
      if (canonical.harness !== null) filter.harnessId = canonical.harness
      if (canonical.resolvedModel !== null) filter.resolvedModel = canonical.resolvedModel

      const observations = listUsage(filter)
      const totals = emptyRollup()
      const activities = new Map<AnalyticsActivityKind, MutableRollup>(
        ANALYTICS_ACTIVITY_KINDS.map((kind) => [kind, emptyRollup()])
      )
      const groupBuckets = new Map<AnalyticsGrouping, Map<string, MutableGroup>>(
        canonical.groupBy.map((grouping) => [grouping, new Map<string, MutableGroup>()])
      )

      const taskIds = new Set<number>()
      const epicIds = new Set<number>()
      for (const observation of observations) {
        const a = observation.attribution
        if (a.kind !== 'epic_session') taskIds.add(a.taskId)
        if (a.kind === 'ticket_chat' && a.epicId !== null) epicIds.add(a.epicId)
        if (a.kind === 'epic_session') epicIds.add(a.epicId)
      }
      // Titles are optional labels. Usage history is never filtered through live task/epic rows: archived and
      // deleted tickets keep their stable id and simply have no title.
      const titlesFor = (table: 'tasks' | 'epics', ids: Set<number>): Map<number, string> => {
        const titles = new Map<number, string>()
        if (ids.size === 0) return titles
        const placeholders = [...ids].map(() => '?').join(', ')
        for (const row of all<{ id: number; title: string }>(
          `SELECT id, title FROM ${table} WHERE id IN (${placeholders})`, ...ids)) {
          titles.set(row.id, row.title)
        }
        return titles
      }
      const taskTitles = titlesFor('tasks', taskIds)
      const epicTitles = titlesFor('epics', epicIds)

      const preCollection: AnalyticsPreCollection = {
        observations: 0,
        reportedTokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
        reportedCharges: []
      }
      const preCollectionCharges: MoneySum = new Map()

      for (const observation of observations) {
        const contribution = priceObservation(observation, pricingCatalog?.())
        addObservation(totals, observation, contribution)
        addObservation(activities.get(observation.attribution.kind)!, observation, contribution)

        for (const grouping of canonical.groupBy) {
          const descriptor = groupDescriptor(grouping, observation, taskTitles, epicTitles)
          const buckets = groupBuckets.get(grouping)!
          let bucket = buckets.get(descriptor.key)
          if (!bucket) {
            bucket = { ...descriptor, totals: emptyRollup() }
            buckets.set(descriptor.key, bucket)
          }
          addObservation(bucket.totals, observation, contribution)
        }

        if (observation.collection.coverage === 'pre_collection') {
          preCollection.observations++
          for (const category of TOKEN_CATEGORIES) {
            const reported = observation.tokens[category]
            if (reported !== null) preCollection.reportedTokens[category] += reported
          }
          if (observation.charge !== null) {
            addMoney(preCollectionCharges, observation.charge.currency, observation.charge.amount)
          }
        }
      }

      const groups: AnalyticsGroup[] = []
      for (const grouping of canonical.groupBy) {
        const buckets = [...groupBuckets.get(grouping)!.values()]
          .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))
        for (const bucket of buckets) groups.push({ ...bucket, totals: finalizeRollup(bucket.totals) })
      }

      preCollection.reportedCharges = moneyTotals(preCollectionCharges)

      return {
        scope: scopeRef,
        query: canonical,
        totals: finalizeRollup(totals),
        activity: ANALYTICS_ACTIVITY_KINDS.map((kind) => ({
          kind,
          ...finalizeRollup(activities.get(kind)!)
        })) as AnalyticsActivityRollup[],
        groups,
        preCollection
      }
    },
    /**
     * The next durable attempt for a harness session. A resume (even after a restart) increments it; a brand-new
     * session starts at 1. Id-less observations use attempt 1 without consuming a session's sequence.
     */
    allocateUsageAttempt(sessionId: string | null): number {
      if (sessionId === null) return 1
      return tx(() => {
        const row = get<{ last_attempt: number }>('SELECT last_attempt FROM usage_session_attempts WHERE session_id = ?', sessionId)
        const attempt = (row?.last_attempt ?? 0) + 1
        run(`INSERT INTO usage_session_attempts (session_id, last_attempt, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(session_id) DO UPDATE SET last_attempt = excluded.last_attempt, updated_at = excluded.updated_at`,
        sessionId, attempt)
        return attempt
      })
    },
    getUsageCheckpoint(scopeKey: string): UsageCheckpoint | undefined {
      const r = get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE scope_key = ?', scopeKey)
      return r ? toCheckpoint(r) : undefined
    },
    /** The session's latest baseline (a session may have one per model, if its model changed). */
    getUsageCheckpointForSession(sessionId: string): UsageCheckpoint | undefined {
      const r = get<Row>(`SELECT * FROM usage_cumulative_checkpoints WHERE session_id = ?
        ORDER BY last_observed_at DESC, scope_key LIMIT 1`, sessionId)
      return r ? toCheckpoint(r) : undefined
    },
    getUsageCheckpointForSessionModel(sessionId: string, model: string | null): UsageCheckpoint | undefined {
      const r = get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE scope_key = ?', checkpointScope({ eventId: '', sessionId, runId: null, attempt: 1 }, model))
      return r ? toCheckpoint(r) : undefined
    },
    listUsageCheckpoints: () => all<Row>('SELECT * FROM usage_cumulative_checkpoints ORDER BY scope_key').map(toCheckpoint),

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
    createBoard(name: string, repoPath: string, baseBranch: string, defaultHarness: string): number {
      return tx(() => {
        // finish_mode is no longer read; 'notify' keeps an older Baton opening this database from merging or pushing.
        const id = Number(run("INSERT INTO boards (name, repo_path, base_branch, finish_mode) VALUES (?, ?, ?, 'notify')",
          name, repoPath, baseBranch).lastInsertRowid)
        const cols = defaultColumns(defaultHarness)
        // The done column finishes cards that reach it.
        const ids = cols.map((c, i) => Number(run('INSERT INTO columns (board_id, name, position, is_done, finish_on_enter, shared_role, review_role, build_role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id, c.name, i, c.is_done ?? 0, c.is_done ?? 0, c.shared_role ?? null, c.review_role ?? null, c.build_role ?? null).lastInsertRowid))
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
    /**
     * Create a workflow with all of its stages and their routes atomically (from a template). Stages go in order after
     * the board's existing columns; the first is the entry. Routes are stage indexes, 'done' (the shared Done column)
     * or null.
     */
    createWorkflowWithStages(boardId: number, name: string, stages: WorkflowStageSpec[]): Workflow {
      return tx(() => {
        if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
        if (!stages.length) throw new Error('A workflow needs at least one stage')
        const cleanName = workflowName(boardId, name)
        const done = get<{ id: number }>("SELECT id FROM columns WHERE board_id = ? AND shared_role = 'done'", boardId)?.id ?? null
        const pos = columnIds(boardId).length
        const ids = stages.map((st, i) => Number(run('INSERT INTO columns (board_id, name, position) VALUES (?, ?, ?)',
          boardId, st.name.trim() || `Stage ${i + 1}`, pos + i).lastInsertRowid))
        const id = Number(run('INSERT INTO workflows (board_id, name, entry_column_id) VALUES (?, ?, ?)', boardId, cleanName, ids[0]).lastInsertRowid)
        const route = (r: number | 'done' | null) => {
          if (r === null) return null
          if (r === 'done') {
            if (done === null) throw new Error('The board has no shared Done column')
            return done
          }
          if (!Number.isInteger(r) || ids[r] === undefined) throw new Error(`Invalid stage route ${String(r)}`)
          return ids[r]
        }
        stages.forEach((st, i) => {
          const trigger = st.trigger ? canonicalTrigger(validateTriggerShape({ ...st.trigger, onSuccess: route(st.onSuccess), onFailure: route(st.onFailure) })) : null
          const buildRole = st.role === 'build' ? 'build' : null
          run('UPDATE columns SET workflow_id = ?, shared_role = NULL, review_role = ?, build_role = ?, trigger_json = ? WHERE id = ?',
            id, st.role === 'build' ? null : st.role ?? null, buildRole, trigger && JSON.stringify(trigger), ids[i])
        })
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
        const newId = Number(run(`INSERT INTO columns (board_id, name, position, is_done, finish_on_enter, trigger_json, verify_json, script_json, workflow_id, shared_role, review_role, build_role)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, source.board_id, `${source.name} copy`, ids.length, source.is_done, source.finish_on_enter,
          source.trigger ? JSON.stringify(source.trigger) : null,
          script ? JSON.stringify({ onSuccess: script.onSuccess, onFailure: script.onFailure }) : null,
          script ? JSON.stringify(script) : null,
          source.workflow_id ?? null, null, source.review_role ?? null, source.build_role ?? null).lastInsertRowid)
        ids.splice(index + 1, 0, newId)
        renumber('columns', ids)
        return newId
      })
    },
    updateColumn(id: number, patch: {
      name?: string; is_done?: number; finish_on_enter?: number; trigger?: Trigger | null
      script?: ColumnScript | null; verify?: ColumnVerification | null; review_role?: Column['review_role']; build_role?: Column['build_role']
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
      if (patch.review_role !== undefined) run('UPDATE columns SET review_role = ? WHERE id = ?', patch.review_role, id)
      if (patch.build_role !== undefined) run('UPDATE columns SET build_role = ? WHERE id = ?', patch.build_role, id)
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
      tx(() => {
        const col = get<Row>('SELECT * FROM columns WHERE id = ?', id)
        if (get('SELECT 1 FROM tasks WHERE column_id = ?', id)) throw new Error('Move or delete the tasks in this column first (archived ones too)')
        if (col?.shared_role) throw new Error('Backlog and Done are shared by every workflow and cannot be deleted')
        run('DELETE FROM columns WHERE id = ?', id)
        if (col) {
          const boardId = Number(col.board_id)
          renumber('columns', columnIds(boardId))
          const workflow = col.workflow_id == null ? undefined : get<Row>('SELECT * FROM workflows WHERE id = ?', Number(col.workflow_id))
          if (workflow && Number(workflow.entry_column_id) === id) {
            const next = get<Row>('SELECT id FROM columns WHERE workflow_id = ? ORDER BY position, id LIMIT 1', Number(col.workflow_id))
            if (next) run('UPDATE workflows SET entry_column_id = ? WHERE id = ?', Number(next.id), Number(col.workflow_id))
            else {
              // Cards in other columns keep their placement and history. Cancel auto-start for the deleted workflow.
              run('UPDATE tasks SET workflow_id = NULL, auto_start = 0 WHERE workflow_id = ?', Number(workflow.id))
              run('DELETE FROM workflows WHERE id = ?', Number(workflow.id))
            }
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
    /** The card adding a workflow's AGENTS.md section; the workflow's new cards wait for it. */
    setGuidance: (workflowId: number, taskId: number) => void run('UPDATE workflows SET guidance_task_id = ? WHERE id = ?', taskId, workflowId),
    isGuidance: (taskId: number) => Boolean(get('SELECT 1 FROM workflows WHERE guidance_task_id = ?', taskId)),
    /** Make a card that hasn't run yet wait for (and branch off) its workflow's AGENTS.md card, once that one started. */
    waitForGuidance(taskId: number) {
      run(`INSERT OR IGNORE INTO task_deps (task_id, blocked_by_id)
        SELECT t.id, g.id FROM tasks t JOIN workflows w ON w.id = t.workflow_id JOIN tasks g ON g.id = w.guidance_task_id
        WHERE t.id = ? AND t.id != g.id AND t.uses_epic_context = 0 AND g.status NOT IN ('idle', 'failed')
          AND NOT EXISTS (SELECT 1 FROM runs WHERE task_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM task_deps WHERE task_id = g.id)`, taskId)
    },
    /** Guidance is a help, not a requirement: when its card fails, stop holding up the cards that wait for it. */
    releaseFailedGuidance(): { title: string; waiting: number }[] {
      const failed = all<{ id: number; title: string; waiting: number }>(`SELECT g.id, g.title, count(*) AS waiting FROM tasks g
        JOIN task_deps d ON d.blocked_by_id = g.id
        WHERE g.status = 'failed' AND g.id IN (SELECT guidance_task_id FROM workflows) GROUP BY g.id`)
      for (const g of failed) run('DELETE FROM task_deps WHERE blocked_by_id = ?', g.id)
      return failed
    },
    createTask(
      boardId: number, columnId: number, title: string, description = '', workflowId?: number | null, epicContextId?: number,
      blockerIds: number[] = []
    ): number {
      const column = get<Row>('SELECT * FROM columns WHERE id = ?', columnId)
      if (!column || Number(column.board_id) !== boardId) throw new Error('Column is not on this board')
      if (epicContextId !== undefined && get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', epicContextId)?.board_id !== boardId) {
        throw new Error('Epic is not on this board')
      }
      let owner = workflowId !== undefined ? workflowId : (column.workflow_id == null ? this.getDefaultWorkflow(boardId)?.id ?? null : Number(column.workflow_id))
      if (owner !== null) {
        const workflow = mustWorkflow(owner)
        if (workflow.board_id !== boardId) throw new Error('Workflow is on another board')
      } else owner = null
      return tx(() => {
        const number = takeNumber(boardId)
        const id = Number(run(`INSERT INTO tasks (
          board_id, column_id, position, title, description, workflow_id, number, epic_id, uses_epic_context
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        boardId, columnId, taskIds(columnId).length, title, description, owner, number, epicContextId ?? null,
        Number(epicContextId !== undefined)).lastInsertRowid)
        for (const blocker of new Set(blockerIds)) {
          if (blocker === id || mustTask(blocker).board_id !== boardId) throw new Error('Invalid blocker for this card')
          run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', id, blocker)
        }
        return id
      })
    },
    updateTask(id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null; effort?: string | null; branch?: string }) {
      if (patch.title !== undefined) run('UPDATE tasks SET title = ? WHERE id = ?', patch.title, id)
      if (patch.description !== undefined) run('UPDATE tasks SET description = ? WHERE id = ?', patch.description, id)
      if (patch.branch !== undefined) run('UPDATE tasks SET branch = ? WHERE id = ?', patch.branch, id)
      if (patch.harness !== undefined) run('UPDATE tasks SET harness = ? WHERE id = ?', patch.harness, id)
      if (patch.model !== undefined) run('UPDATE tasks SET model = ? WHERE id = ?', patch.model, id)
      if (patch.effort !== undefined) run('UPDATE tasks SET effort = ? WHERE id = ?', patch.effort || null, id)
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
    /**
     * Approve a breakdown: create its tasks, in order, with their dependencies. A task's own workflow decides where it
     * starts; the others start at the chosen workflow's entry, or the first column. Any invalid choice creates nothing.
     */
    createTasksFromDraft(epicId: number, draft: DraftTask[], workflowId?: number | null, start = true): number[] {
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
        // Without `start` every task is parked there; its workflow is only remembered.
        const first = chosen !== null && start
          ? workflowEntry(chosen).id
          : get<{ id: number }>('SELECT id FROM columns WHERE board_id = ? AND trigger_json IS NULL AND verify_json IS NULL AND script_json IS NULL AND is_done = 0 ORDER BY position LIMIT 1',
            epic.board_id)?.id ?? columnIds(epic.board_id)[0]
        if (first === undefined) throw new Error('The board has no columns')
        if (chosen === null) {
          const col = get<Row>('SELECT workflow_id FROM columns WHERE id = ?', first)
          chosen = col?.workflow_id == null ? this.getDefaultWorkflow(epic.board_id)?.id ?? null : Number(col.workflow_id)
        }
        const onBoard = new Set<unknown>(all<{ id: number }>('SELECT id FROM workflows WHERE board_id = ?', epic.board_id).map((w) => w.id))
        const invalid = draft.filter((t) => t.workflow !== undefined && !onBoard.has(t.workflow))
        if (invalid.length) throw new Error(`These tasks have a workflow this board doesn't have: ${invalid.map((t) => `"${t.title}"`).join(', ')}`)
        const existing = new Map(all<{ number: number; id: number }>('SELECT number, id FROM tasks WHERE epic_id = ?', epicId)
          .map((card) => [card.number, card.id]))
        const existingBlockers = draft.map((task) => [...new Set(task.blockedByCards)].map((number) => {
          const id = existing.get(number)
          if (id === undefined) throw new Error(`Blocker #${number} is no longer in this epic`)
          return id
        }))
        const firstNumber = draft.length ? takeNumber(epic.board_id) : 0
        const ids = draft.map((t, i) => {
          const own = t.workflow === undefined ? null : Number(t.workflow)
          const column = own === null || !start ? first : workflowEntry(own).id
          return Number(run(
            'INSERT INTO tasks (board_id, epic_id, column_id, position, title, description, auto_start, workflow_id, number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
            epic.board_id, epicId, column, taskIds(column).length, t.title, t.description,
            t.blockedBy.some((b) => earlier(b, i)) || existingBlockers[i].length ? 1 : 0, own ?? chosen, firstNumber + i).lastInsertRowid)
        })
        if (draft.length > 0) run('UPDATE boards SET next_task_number = ? WHERE id = ?', firstNumber + draft.length, epic.board_id)
        draft.forEach((t, i) => {
          for (const id of existingBlockers[i]) run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', ids[i], id)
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
      merge_base?: string | null; epic_base_sha?: string | null; pr_url?: string | null; pr_number?: number | null; finish_error?: string | null
      finished_at?: string | null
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
      return this.archiveDoneIds(columnId).length
    },

    archiveDoneIds(columnId: number): number[] {
      return tx(() => {
        const col = get<{ is_done: number }>('SELECT is_done FROM columns WHERE id = ?', columnId)
        if (!col?.is_done) throw new Error('Only a done column can be archived')
        const ids = all<{ id: number }>(`UPDATE tasks SET archived_at = datetime('now'), attention = NULL
          WHERE column_id = ? AND archived_at IS NULL AND status NOT IN ('queued', 'running', 'waiting', 'blocked')
          RETURNING id`, columnId).map((row) => row.id)
        renumber('tasks', taskIds(columnId))
        return ids
      })
    },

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
    createRun(r: Pick<Run, 'task_id' | 'column_id' | 'harness' | 'model'> & Partial<Pick<Run, 'effort' | 'fanout_group_id' | 'runner_index' | 'runner_label' | 'build_role'>>): number {
      // prompt '' keeps older DBs (prompt NOT NULL, no default) working
      const id = Number(run("INSERT INTO runs (task_id, column_id, harness, model, prompt, effort, fanout_group_id, runner_index, runner_label, build_role) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?)",
        r.task_id, r.column_id, r.harness, r.model, r.effort ?? '', r.fanout_group_id ?? null, r.runner_index ?? null, r.runner_label ?? null, r.build_role ?? null).lastInsertRowid)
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

    // epic artifacts: documents epic sessions (or the user) saved; tickets read them on demand
    saveEpicArtifact(epicId: number, name: string, content: string) {
      run(`INSERT INTO epic_artifacts (epic_id, name, content) VALUES (?, ?, ?)
           ON CONFLICT(epic_id, name) DO UPDATE SET content = excluded.content, updated_at = datetime('now')`, epicId, name, content)
    },
    listEpicArtifacts: (epicId: number) => all<EpicArtifact>('SELECT * FROM epic_artifacts WHERE epic_id = ? ORDER BY name', epicId),
    deleteEpicArtifact: (id: number) => void run('DELETE FROM epic_artifacts WHERE id = ?', id),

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
    /** Queue work and preserve its usage attribution alongside attachment and correction state. */
    enqueue(taskId: number, resume: boolean, message: string | null = null, attachmentIds: number[] = [], correction = false, trigger: TicketChatTrigger | null = null) {
      mustTask(taskId)
      run(`UPDATE tasks SET status = 'queued', attention = NULL, queued_at = (SELECT COALESCE(MAX(queued_at), 0) + 1 FROM tasks),
           queued_resume = ?, queued_message = ?, queued_attachments_json = ?, queued_correction = ?, queued_trigger = ? WHERE id = ?`,
        resume ? 1 : 0, message, attachmentIds.length ? JSON.stringify(attachmentIds) : null, correction ? 1 : 0, trigger, taskId)
    },
    queued: () => all<{ id: number; queued_resume: number; queued_message: string | null; queued_attachments_json: string | null; queued_correction: number; queued_trigger: TicketChatTrigger | null }>(
      "SELECT id, queued_resume, queued_message, queued_attachments_json, queued_correction, queued_trigger FROM tasks WHERE status = 'queued' ORDER BY queued_at, id"
    ).map((r) => ({
      taskId: r.id,
      resume: r.queued_resume === 1,
      message: r.queued_message ?? undefined,
      ...(r.queued_trigger ? { trigger: r.queued_trigger } : {}),
      ...(r.queued_correction ? { correction: true } : {}),
      ...(r.queued_attachments_json ? { attachmentIds: JSON.parse(r.queued_attachments_json) as number[] } : {})
    })),
    /** Stop waiting queued work for good: back to idle and drop the cancelled intent (answer/correction). */
    cancelQueued(taskId: number) {
      mustTask(taskId)
      run(`UPDATE tasks SET status = 'idle', queued_at = NULL, queued_resume = 0, queued_message = NULL, queued_correction = 0, queued_attachments_json = NULL, queued_trigger = NULL
           WHERE id = ? AND status = 'queued'`, taskId)
    },

    /**
     * Full-text trigram search across tasks (title + description), folded run conversations, saved artifacts, and epics.
     * Groups session and artifact hits under their parent ticket and orders groups by tiered best-hit relevance.
     */
    search(query: string, opts?: SearchOptions): SearchResult[] {
      const pq = parseSearchQuery(query)
      if (!pq.raw) return []

      const boardId = opts?.boardId ?? null
      const includeArchived = opts?.includeArchived ?? false
      const limit = Math.max(1, Math.min(100, opts?.limit ?? 25))

      type RawHit = {
        kind: 'task' | 'run' | 'artifact' | 'epic'
        boardId: number
        taskId: number | null
        epicId: number | null
        targetId: number
        title: string
        bm25: number
        titleMatched: boolean
        bodyMatched: boolean
        bodySnippet: string
      }

      const rawHits: RawHit[] = []

      if (pq.ftsTerms.length > 0) {
        const phrases = pq.ftsTerms.map(toFtsPhrase).join(' ')
        const matchExpr = pq.terms.length === 1 ? `{title body} : ${phrases}` : phrases
        const clauses = ['search_fts MATCH ?']
        const params: (string | number | null)[] = [matchExpr]
        if (boardId !== null) {
          clauses.push('CAST(board_id AS INTEGER) = ?')
          params.push(boardId)
        }
        for (const st of pq.shortTerms) {
          clauses.push("lower(title || ' ' || body || ' ' || ctx) LIKE ? ESCAPE '\\'")
          params.push(toLikeContains(st))
        }
        const rows = all<{
          rowid: number
          kind: RawHit['kind']
          board_id: number
          task_id: number | null
          epic_id: number | null
          target_id: number
          title: string
          bm25_score: number
          title_snip: string
          body_snip: string
        }>(
          `SELECT rowid, kind,
                  CAST(board_id AS INTEGER) AS board_id,
                  CAST(task_id AS INTEGER) AS task_id,
                  CAST(epic_id AS INTEGER) AS epic_id,
                  CAST(target_id AS INTEGER) AS target_id,
                  title,
                  bm25(search_fts, 5.0, 1.0, 0.2) AS bm25_score,
                  snippet(search_fts, 0, char(1), char(2), '…', 64) AS title_snip,
                  snippet(search_fts, 1, char(1), char(2), '…', 64) AS body_snip
           FROM search_fts
           WHERE ${clauses.join(' AND ')}
           ORDER BY bm25_score
           LIMIT 300`,
          ...params
        )

        const hasShort = pq.shortTerms.length > 0
        for (const r of rows) {
          const tHl = highlightTerms(r.title, pq.terms)
          let bodyMatched = r.body_snip.includes(MARK_START)
          let bodySnippet = bodyMatched ? formatFtsSnippet(r.body_snip, pq.terms, hasShort) : ''
          if (!bodyMatched && hasShort) {
            const full = get<{ body: string }>('SELECT body FROM search_fts WHERE rowid = ?', r.rowid)?.body ?? ''
            if (pq.shortTerms.some((st) => full.toLowerCase().includes(st.toLowerCase()))) {
              bodyMatched = true
              bodySnippet = makeHighlightedExcerpt(full, pq.terms)
            }
          }
          if (!tHl.matched && !bodyMatched) continue
          rawHits.push({
            kind: r.kind,
            boardId: r.board_id,
            taskId: r.task_id,
            epicId: r.epic_id,
            targetId: r.target_id,
            title: r.title,
            bm25: r.bm25_score,
            titleMatched: tHl.matched,
            bodyMatched,
            bodySnippet
          })
        }
      } else if (pq.shortTerms.length > 0) {
        const clauses: string[] = []
        const params: (string | number | null)[] = []
        if (boardId !== null) {
          clauses.push('CAST(board_id AS INTEGER) = ?')
          params.push(boardId)
        }
        for (const st of pq.shortTerms) {
          clauses.push("lower(title || ' ' || body || ' ' || ctx) LIKE ? ESCAPE '\\'")
          params.push(toLikeContains(st))
        }
        const rows = all<{
          kind: RawHit['kind']
          board_id: number
          task_id: number | null
          epic_id: number | null
          target_id: number
          title: string
          body: string
        }>(
          `SELECT kind,
                  CAST(board_id AS INTEGER) AS board_id,
                  CAST(task_id AS INTEGER) AS task_id,
                  CAST(epic_id AS INTEGER) AS epic_id,
                  CAST(target_id AS INTEGER) AS target_id,
                  title,
                  body
           FROM search_fts
           WHERE ${clauses.join(' AND ')}
           LIMIT 300`,
          ...params
        )
        for (const r of rows) {
          const tHl = highlightTerms(r.title, pq.terms)
          const lowerBody = r.body.toLowerCase()
          const bodyMatched = pq.terms.some((t) => lowerBody.includes(t.toLowerCase()))
          if (!tHl.matched && !bodyMatched) continue
          rawHits.push({
            kind: r.kind,
            boardId: r.board_id,
            taskId: r.task_id,
            epicId: r.epic_id,
            targetId: r.target_id,
            title: r.title,
            bm25: 0,
            titleMatched: tHl.matched,
            bodyMatched,
            bodySnippet: bodyMatched ? makeHighlightedExcerpt(r.body, pq.terms) : ''
          })
        }
      }

      const taskIds = new Set<number>()
      const epicIds = new Set<number>()
      const runIds = new Set<number>()
      for (const h of rawHits) {
        if (h.taskId !== null) taskIds.add(h.taskId)
        if (h.kind === 'run') runIds.add(h.targetId)
        if (h.kind === 'epic' && h.epicId !== null) epicIds.add(h.epicId)
      }

      if (pq.exactId !== null) {
        const tClauses = ['(t.id = ? OR t.number = ? OR t.pr_number = ?)']
        const tParams: (string | number | null)[] = [pq.exactId, pq.exactId, pq.exactId]
        if (boardId !== null) { tClauses.push('t.board_id = ?'); tParams.push(boardId) }
        if (!includeArchived) tClauses.push('t.archived_at IS NULL')
        for (const r of all<{ id: number }>(`SELECT t.id FROM tasks t WHERE ${tClauses.join(' AND ')}`, ...tParams)) {
          taskIds.add(r.id)
        }
        const eClauses = ['e.id = ?']
        const eParams: (string | number | null)[] = [pq.exactId]
        if (boardId !== null) { eClauses.push('e.board_id = ?'); eParams.push(boardId) }
        for (const r of all<{ id: number }>(`SELECT e.id FROM epics e WHERE ${eClauses.join(' AND ')}`, ...eParams)) {
          epicIds.add(r.id)
        }
      }

      type TaskMeta = {
        id: number
        number: number | null
        board_id: number
        board_name: string
        column_id: number
        column_name: string
        title: string
        description: string
        status: TaskStatus
        pr_number: number | null
        archived_at: string | null
        epic_title: string | null
        epic_color: string | null
      }
      const taskMap = new Map<number, TaskMeta>()
      if (taskIds.size > 0) {
        const ids = [...taskIds]
        const placeholders = ids.map(() => '?').join(',')
        const clauses = [`t.id IN (${placeholders})`]
        const params: (string | number | null)[] = [...ids]
        if (boardId !== null) { clauses.push('t.board_id = ?'); params.push(boardId) }
        if (!includeArchived) clauses.push('t.archived_at IS NULL')
        const rows = all<TaskMeta>(
          `SELECT t.id, t.number, t.board_id, b.name AS board_name, t.column_id, c.name AS column_name,
                  t.title, t.description, t.status, t.pr_number, t.archived_at,
                  e.title AS epic_title, e.color AS epic_color
           FROM tasks t
           JOIN boards b ON b.id = t.board_id
           JOIN columns c ON c.id = t.column_id
           LEFT JOIN epics e ON e.id = t.epic_id
           WHERE ${clauses.join(' AND ')}`,
          ...params
        )
        for (const r of rows) taskMap.set(r.id, r)
      }

      const runMeta = new Map<number, { harness: string; column_name: string | null }>()
      if (runIds.size > 0) {
        const ids = [...runIds]
        const placeholders = ids.map(() => '?').join(',')
        for (const r of all<{ id: number; harness: string; column_name: string | null }>(
          `SELECT r.id, r.harness, c.name AS column_name
           FROM runs r LEFT JOIN columns c ON c.id = r.column_id
           WHERE r.id IN (${placeholders})`,
          ...ids
        )) {
          runMeta.set(r.id, { harness: r.harness, column_name: r.column_name })
        }
      }

      type EpicMeta = {
        id: number
        board_id: number
        board_name: string
        title: string
        description: string
        color: string
      }
      const epicMap = new Map<number, EpicMeta>()
      if (epicIds.size > 0) {
        const ids = [...epicIds]
        const placeholders = ids.map(() => '?').join(',')
        const clauses = [`e.id IN (${placeholders})`]
        const params: (string | number | null)[] = [...ids]
        if (boardId !== null) { clauses.push('e.board_id = ?'); params.push(boardId) }
        for (const r of all<EpicMeta>(
          `SELECT e.id, e.board_id, b.name AS board_name, e.title, e.description, e.color
           FROM epics e JOIN boards b ON b.id = e.board_id
           WHERE ${clauses.join(' AND ')}`,
          ...params
        )) {
          epicMap.set(r.id, r)
        }
      }

      const bm25Boost = (bm25: number) => Math.min(35, Math.abs(bm25) * 1e6)

      type ScoredSubHit = { score: number; orderId: number; hit: SearchSubHit }
      const subHitsByTask = new Map<number, ScoredSubHit[]>()
      const epicHits = new Map<number, RawHit>()

      for (const h of rawHits) {
        if (h.kind === 'epic' && h.epicId !== null) {
          if (!epicHits.has(h.epicId)) epicHits.set(h.epicId, h)
          continue
        }
        if (h.taskId === null || !taskMap.has(h.taskId)) continue
        let list = subHitsByTask.get(h.taskId)
        if (!list) { list = []; subHitsByTask.set(h.taskId, list) }

        const boost = bm25Boost(h.bm25)
        if (h.kind === 'task') {
          if (h.bodyMatched && h.bodySnippet) {
            list.push({
              score: 300 + boost,
              orderId: h.targetId,
              hit: { kind: 'description', snippet: h.bodySnippet }
            })
          }
        } else if (h.kind === 'artifact') {
          const nameHl = highlightTerms(h.title, pq.terms)
          const nameScore = nameHl.matchedCount === pq.terms.length ? 285 : nameHl.matched ? 240 : 155
          list.push({
            score: nameScore + boost,
            orderId: h.targetId,
            hit: {
              kind: 'artifact',
              artifactName: h.title,
              artifactNameSnippet: nameHl.matched ? nameHl.text : null,
              snippet: h.bodySnippet
            }
          })
        } else if (h.kind === 'run') {
          const rm = runMeta.get(h.targetId)
          list.push({
            score: 150 + boost,
            orderId: h.targetId,
            hit: {
              kind: 'session',
              runId: h.targetId,
              columnName: rm?.column_name ?? null,
              harness: rm?.harness,
              snippet: h.bodySnippet
            }
          })
        }
      }

      type ScoredResult = { score: number; sortId: number; item: SearchResult }
      const results: ScoredResult[] = []
      const lowerRaw = pq.raw.toLowerCase()

      for (const [taskId, task] of taskMap) {
        const hlTerms = pq.exactId !== null ? [...new Set([...pq.terms, String(pq.exactId)])] : pq.terms
        const titleHl = highlightTerms(task.title, hlTerms)
        const allTermsInTitle = pq.terms.length > 0 && highlightTerms(task.title, pq.terms).matchedCount === pq.terms.length
        const subs = (subHitsByTask.get(taskId) ?? []).sort((a, b) => b.score - a.score || b.orderId - a.orderId)
        const bestSubScore = subs[0]?.score ?? 0
        const isExactId = pq.exactId !== null && (task.id === pq.exactId || task.number === pq.exactId || task.pr_number === pq.exactId)

        let groupScore = bestSubScore
        if (isExactId) {
          groupScore = 1000
        } else if (allTermsInTitle) {
          const lowerTitle = task.title.toLowerCase()
          const bonus = lowerTitle === lowerRaw ? 30 : lowerTitle.startsWith(lowerRaw) ? 15 : 0
          groupScore = Math.max(groupScore, 450 + bonus)
        } else if (titleHl.matched && bestSubScore > 0) {
          groupScore = Math.max(groupScore, 220 + (bestSubScore % 50))
        }

        const item: TaskSearchResult = {
          kind: 'task',
          taskId: task.id,
          taskNumber: task.number,
          boardId: task.board_id,
          boardName: task.board_name,
          columnId: task.column_id,
          columnName: task.column_name,
          epicTitle: task.epic_title,
          epicColor: task.epic_color,
          title: task.title,
          titleSnippet: titleHl.matched ? titleHl.text : null,
          status: task.status,
          prNumber: task.pr_number,
          archived: task.archived_at !== null,
          hits: subs.slice(0, 3).map((s) => s.hit),
          moreHits: Math.max(0, subs.length - 3)
        }
        results.push({ score: groupScore, sortId: task.id, item })
      }

      for (const [epicId, epic] of epicMap) {
        const hlTerms = pq.exactId !== null ? [...new Set([...pq.terms, String(pq.exactId)])] : pq.terms
        const titleHl = highlightTerms(epic.title, hlTerms)
        const allTermsInTitle = pq.terms.length > 0 && highlightTerms(epic.title, pq.terms).matchedCount === pq.terms.length
        const hit = epicHits.get(epicId)
        const isExactId = pq.exactId !== null && epic.id === pq.exactId
        const boost = hit ? bm25Boost(hit.bm25) : 0

        let score = 295 + boost
        if (isExactId) score = 995
        else if (allTermsInTitle) {
          const lowerTitle = epic.title.toLowerCase()
          const bonus = lowerTitle === lowerRaw ? 30 : lowerTitle.startsWith(lowerRaw) ? 15 : 0
          score = 445 + bonus
        }

        const item: EpicSearchResult = {
          kind: 'epic',
          epicId: epic.id,
          boardId: epic.board_id,
          boardName: epic.board_name,
          title: epic.title,
          titleSnippet: titleHl.matched ? titleHl.text : null,
          color: epic.color,
          snippet: hit?.bodyMatched && hit.bodySnippet ? hit.bodySnippet : null
        }
        results.push({ score, sortId: epic.id, item })
      }

      results.sort((a, b) => b.score - a.score || b.sortId - a.sortId)
      return results.slice(0, limit).map((r) => r.item)
    },

    listAddedHarnesses(): AddedHarnessRow[] {
      return db.prepare('SELECT id, type, name, created_at FROM added_harnesses ORDER BY created_at ASC, rowid ASC').all() as unknown as AddedHarnessRow[]
    },

    addAddedHarness(row: AddedHarnessRow): void {
      db.prepare('INSERT INTO added_harnesses (id, type, name, created_at) VALUES (?, ?, ?, ?)').run(
        row.id,
        row.type,
        row.name,
        row.created_at
      )
    },

    renameAddedHarness(id: string, name: string): void {
      db.prepare('UPDATE added_harnesses SET name = ? WHERE id = ?').run(name, id)
    },

    removeAddedHarness(id: string): void {
      db.prepare('DELETE FROM added_harnesses WHERE id = ?').run(id)
    },

    findBoardsUsingHarness(harnessId: string): string[] {
      const names = new Set<string>()
      const taskRows = db
        .prepare('SELECT DISTINCT b.name FROM tasks t JOIN boards b ON b.id = t.board_id WHERE t.harness = ?')
        .all(harnessId) as Array<{ name: string }>
      for (const row of taskRows) names.add(row.name)

      const colRows = db
        .prepare('SELECT b.name, c.trigger_json FROM columns c JOIN boards b ON b.id = c.board_id WHERE c.trigger_json IS NOT NULL')
        .all() as Array<{ name: string; trigger_json: string }>
      for (const row of colRows) {
        if (names.has(row.name)) continue
        try {
          const t = JSON.parse(row.trigger_json) as { harness?: unknown; runners?: Array<{ harness?: unknown }> } | null
          if (!t) continue
          if (t.harness === harnessId || (Array.isArray(t.runners) && t.runners.some((r) => r?.harness === harnessId))) {
            names.add(row.name)
          }
        } catch {
          // ignore malformed trigger_json
        }
      }
      return Array.from(names).sort((a, b) => a.localeCompare(b))
    }
  }
}

export type Db = ReturnType<typeof createDb>
