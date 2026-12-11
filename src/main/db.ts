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
import { ADHOC_PROMPT } from '../shared/columns'
import type { Artifact, Attention, InboxItem, Board, BoardData, BoardSummary, Column, DraftTask, Epic, FinishMode, PrCommentDraft, PrCommentDraftStatus, Run, SessionEvent, Settings, Task, TaskStatus, Trigger } from '../shared/types'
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
type Step = (h: {
  exec: (sql: string) => void
  addColumn: (table: string, col: string, def: string) => boolean
  all: (sql: string) => Row[]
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
  // 13: usage observations, attributed to a ticket, epic or PR review surface. Attribution is deliberately not a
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
  // 14: reported token categories and charges, kept separate from the contribution that is counted. An absent row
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
  // 15: installation-wide collection start and the cumulative baselines needed to count only new usage. The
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
  // 16: durability for attempts, model-scoped cumulative baselines and queued-work attribution.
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
  // 17: independently verified per-request provider charges, never inferred from token prices.
  ({ exec }) => {
    exec(`CREATE TABLE IF NOT EXISTS verified_usage_charges (
      observation_id INTEGER PRIMARY KEY REFERENCES usage_observations(id) ON DELETE CASCADE,
      provider TEXT NOT NULL,
      provider_request_id TEXT NOT NULL UNIQUE,
      amount REAL NOT NULL CHECK (amount >= 0),
      currency TEXT NOT NULL,
      verified_at TEXT NOT NULL
    )`)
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
  maxConcurrency: 3, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 3, binPaths: {}, billingModes: {},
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
    const all = (sql: string) => db.prepare(sql).all() as Row[]
    const addColumn = (table: string, col: string, def: string) => {
      if (all(`PRAGMA table_info(${table})`).some((c) => c.name === col)) return false
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`)
      return true
    }
    const exec = (sql: string) => db.exec(sql)
    for (let v = Number((db.prepare('PRAGMA user_version').get() as Row).user_version); v < STEPS.length; v++) {
      db.exec('BEGIN')
      try { STEPS[v]({ exec, addColumn, all, run: (sql, ...p) => { db.prepare(sql).run(...p) } }); db.exec(`PRAGMA user_version = ${v + 1}`); db.exec('COMMIT') } catch (e) { db.exec('ROLLBACK'); throw e }
    }
  }

  /** Reset on-success/on-failure routes that point at deleted columns to "stay". */
  function clearDanglingRoutes() {
    const exists = new Set((db.prepare('SELECT id FROM columns').all() as { id: number }[]).map((r) => r.id))
    for (const c of db.prepare('SELECT id, trigger_json FROM columns WHERE trigger_json IS NOT NULL').all() as { id: number; trigger_json: string }[]) {
      const t = JSON.parse(c.trigger_json) as Trigger
      const fixed = { ...t, onSuccess: t.onSuccess && exists.has(t.onSuccess) ? t.onSuccess : null, onFailure: t.onFailure && exists.has(t.onFailure) ? t.onFailure : null }
      if (fixed.onSuccess !== t.onSuccess || fixed.onFailure !== t.onFailure)
        db.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?').run(JSON.stringify(fixed), c.id)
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
  const toColumn = ({ trigger_json, ...c }: Row): Column =>
    ({ ...c, trigger: trigger_json ? JSON.parse(trigger_json as string) : null }) as Column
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
    listBoards: () => all<BoardSummary>(`SELECT b.*,
      (SELECT count(*) FROM tasks t WHERE t.board_id = b.id AND t.attention IS NOT NULL AND t.archived_at IS NULL) +
      (SELECT count(*) FROM epics e WHERE e.board_id = b.id AND e.attention IS NOT NULL) AS attention,
      (SELECT count(*) FROM tasks t WHERE t.board_id = b.id AND t.attention = 'question' AND t.archived_at IS NULL) +
      (SELECT count(*) FROM epics e WHERE e.board_id = b.id AND e.attention = 'question') AS questions
      FROM boards b ORDER BY b.id`),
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
      const board = get<Board>('SELECT * FROM boards WHERE id = ?', id)
      if (!board) throw new Error(`Board ${id} not found`)
      return {
        board,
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
    updateColumn(id: number, patch: { name?: string; is_done?: number; finish_on_enter?: number; trigger?: Trigger | null }) {
      if (patch.name !== undefined) run('UPDATE columns SET name = ? WHERE id = ?', patch.name, id)
      if (patch.is_done !== undefined) run('UPDATE columns SET is_done = ? WHERE id = ?', patch.is_done ? 1 : 0, id)
      if (patch.finish_on_enter !== undefined) run('UPDATE columns SET finish_on_enter = ? WHERE id = ?', patch.finish_on_enter ? 1 : 0, id)
      if (patch.trigger !== undefined)
        run('UPDATE columns SET trigger_json = ? WHERE id = ?', patch.trigger ? JSON.stringify(patch.trigger) : null, id)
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
     * Auto-start tasks ready to go: no unresolved blocker, parked in a column without a trigger (not a done
     * column), and not already queued/running/waiting.
     */
    readyToAdvance: () => all<{ id: number }>(
      `SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id
       WHERE t.auto_start = 1 AND c.trigger_json IS NULL AND c.is_done = 0 AND t.status NOT IN ('queued', 'running', 'waiting')
         AND NOT EXISTS (${UNRESOLVED_BLOCKER})
       ORDER BY t.id`).map((r) => r.id),
    /** First column to the right of `position` that has a trigger. */
    nextTriggerColumn(boardId: number, position: number): Column | undefined {
      const r = get<Row>('SELECT * FROM columns WHERE board_id = ? AND position > ? AND trigger_json IS NOT NULL ORDER BY position LIMIT 1',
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
        // The first column without a trigger (Backlog): a leading ⚡ column (Ad-hoc) would start them all at once.
        const first = get<{ id: number }>('SELECT id FROM columns WHERE board_id = ? AND trigger_json IS NULL AND is_done = 0 ORDER BY position LIMIT 1',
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

    // runs
    createRun(r: Pick<Run, 'task_id' | 'column_id' | 'harness' | 'model'>): number {
      // prompt '' keeps older DBs (prompt NOT NULL, no default) working
      return Number(run("INSERT INTO runs (task_id, column_id, harness, model, prompt) VALUES (?, ?, ?, ?, '')",
        r.task_id, r.column_id, r.harness, r.model).lastInsertRowid)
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
    /** The session currently paused on a question, if any. */
    pendingRun(taskId: number): Run | undefined {
      const r = get<Row>('SELECT * FROM runs WHERE task_id = ? AND question IS NOT NULL AND ended_at IS NULL ORDER BY id DESC LIMIT 1', taskId)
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

    lastSummary(taskId: number): string {
      return get<{ summary: string }>('SELECT summary FROM runs WHERE task_id = ? AND ok = 1 ORDER BY id DESC LIMIT 1',
        taskId)?.summary ?? ''
    },
    /** After a restart: close runs that were cut off. Queued tasks stay queued. */
    recover() {
      tx(() => {
        // Sessions paused on a question stay open: the answer resumes them.
        run("UPDATE runs SET ended_at = datetime('now'), ok = 0, summary = 'Interrupted (app closed)' WHERE ended_at IS NULL AND question IS NULL")
        run("UPDATE tasks SET status = 'failed' WHERE status = 'running'")
      })
    },

    // queue: tasks with status 'queued', first in first out
    /** `resume`: continue the column's last session; `message`: its first turn (the user's answer). `trigger`
     * is the action that queued the work, persisted so attribution survives a restart before the session starts. */
    enqueue(taskId: number, resume: boolean, message: string | null = null, trigger: TicketChatTrigger | null = null) {
      mustTask(taskId) // every status may be queued (see NEXT_STATUS)
      run(`UPDATE tasks SET status = 'queued', attention = NULL, queued_at = (SELECT COALESCE(MAX(queued_at), 0) + 1 FROM tasks),
           queued_resume = ?, queued_message = ?, queued_trigger = ? WHERE id = ?`, resume ? 1 : 0, message, trigger, taskId)
    },
    queued: () => all<{ id: number; queued_resume: number; queued_message: string | null; queued_trigger: TicketChatTrigger | null }>(
      "SELECT id, queued_resume, queued_message, queued_trigger FROM tasks WHERE status = 'queued' ORDER BY queued_at, id"
    ).map((r) => ({
      taskId: r.id,
      resume: r.queued_resume === 1,
      message: r.queued_message ?? undefined,
      trigger: r.queued_trigger
    }))
  }
}

export type Db = ReturnType<typeof createDb>
