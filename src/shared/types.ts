export type Permission = 'read' | 'full'
export type TaskStatus = 'idle' | 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'blocked'

/** One agent configuration in a column. A column with several runners fans out when a card enters. */
export interface AgentRunnerConfig {
  harness: string
  model: string
  prompt: string
  /** Reasoning effort. Absent or '' means the harness default. */
  effort?: string
}

export interface Trigger {
  harness: string
  model: string
  prompt: string
  permission: Permission
  onSuccess: number | null
  onFailure: number | null
  /** Reasoning effort for the top-level runner. Absent or '' means the harness default. */
  effort?: string
  /** The complete runner group. Absent means the top-level harness/model/prompt is the one runner. */
  runners?: AgentRunnerConfig[]
}

export interface Board {
  id: number
  name: string
  repo_path: string
  base_branch: string
  /** 1 = every required board script must pass before the board's cards can be considered verified. */
  verification_required: number
  /** Script terminology alias of `verification_required`; the two always carry the same value. */
  scripts_required?: number
  /** The board's trusted scripts. */
  scripts?: BoardScript[]
  /** Backwards-compatible alias of `scripts`; both point at the same list. */
  verification_checks: VerificationCheck[]
}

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

/** A named pipeline on a board: an entry column plus the exclusive stages it owns. */
export interface Workflow {
  id: number
  board_id: number
  name: string
  entry_column_id: number
}

/** A column shared by every workflow, or an exclusive stage of exactly one workflow. */
export type SharedColumnRole = 'backlog' | 'done'

export interface Column {
  id: number
  board_id: number
  name: string
  position: number
  is_done: number
  /** 1 = finish cards that enter this column (see finish.ts). */
  finish_on_enter: number
  trigger: Trigger | null
  /** Deterministic board scripts run when a card enters. Mutually exclusive with `trigger` and `finish_on_enter`. */
  script?: ColumnScript | null
  /** Backwards-compatible alias of `script`. */
  verify: ColumnVerification | null
  /** The workflow that exclusively owns this stage; null for a shared column. */
  workflow_id?: number | null
  /** Set on the board's shared Backlog/Done columns; null on workflow-owned stages. */
  shared_role?: SharedColumnRole | null
  /** Stable stage purpose; survives renames and prompt customization. */
  review_role?: 'review' | 'pr-review' | null
  build_role?: 'build' | null
}

export interface Task {
  id: number
  board_id: number
  /** Board-local, user-facing number (#1, #2…): assigned on creation and never reused. */
  number: number
  epic_id: number | null
  /** Include the linked epic and its cards in agent sessions. */
  uses_epic_context?: boolean
  /** Base commit from before the epic branches were combined for this card. */
  epic_base_sha?: string
  column_id: number
  /** The workflow this card belongs to (metadata; routing still follows the column chain). */
  workflow_id?: number | null
  position: number
  title: string
  description: string
  branch: string | null
  worktree_path: string | null
  status: TaskStatus
  /** Number of artifacts saved for this task. */
  artifacts: number
  /** Number of files attached to this task. */
  attachment_count?: number
  /** Ids of tasks that must be resolved before this task's trigger runs. */
  blocked_by: number[]
  /** A blocker is still unresolved (computed). */
  blocked: boolean
  /** No longer holds up dependents: its latest session succeeded or it sits in a done column, and no finish failed (computed). */
  resolved: boolean
  /** 1 = once unblocked, move to the next ⚡ column and start (cleared when that happens or you move the card). */
  auto_start: number
  /**
   * The card's immutable diff baseline: the worktree commit (base plus blocker context) its own changes are measured
   * from. Recorded once when the card first runs; finishing never replaces it.
   */
  merge_base: string | null
  /** The pull request the card is linked to (or, on older cards, was finished with). */
  pr_url: string | null
  /** PR number when the card was created from a pull request. */
  pr_number: number | null
  /** Set once finished: leftover work is committed, the worktree removed and the branch kept. */
  finished_at: string | null
  /** This card's harness, overriding its ⚡ column's (null = the column's). */
  harness: string | null
  /** This card's model (null = the column's, or the harness default when the card picks another harness). */
  model: string | null
  /** This card's reasoning effort (null = inherit the column's; '' from the API is stored as null). */
  effort?: string | null
  /** Why the last finish attempt failed (cleared on success). */
  finish_error: string | null
  /** Set when archived from a done column: hidden there, still resolves dependents. Moving the card clears it. */
  archived_at: string | null
  /** Something happened the user hasn't looked at yet (cleared when they open the card or it runs again). */
  attention: Attention | null
  /** Consecutive automatic onFailure bounces for this task. */
  failure_bounces: number
  /** The environment problem currently pausing this card; null unless status is blocked. */
  blocker: TaskBlocker | null
  /** Proposed PR comments awaiting review/approval. */
  pr_comment_drafts: PrCommentDraft[] | null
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

export type PrCommentDraftKind = 'general' | 'inline'
export type PrCommentDraftSide = 'LEFT' | 'RIGHT'
export type PrCommentDraftStatus = 'draft' | 'approved' | 'posted' | 'discarded'

export interface PrCommentDraft {
  id: string
  kind: PrCommentDraftKind
  path?: string
  line?: number
  side?: PrCommentDraftSide
  body: string
  status: PrCommentDraftStatus
  url?: string
  error?: string
}

export type PrReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'

export interface AddPrCommentInput {
  kind: PrCommentDraftKind
  path?: string
  line?: number
  side?: PrCommentDraftSide
  body: string
  status?: 'draft' | 'approved'
}

export interface SubmitPrReviewInput {
  event: PrReviewEvent
  body?: string
}

export interface SubmitPrReviewResult {
  url: string
  postedCount: number
}

export type Attention = 'question' | 'done' | 'failed' | 'blocked'

/** A board in the sidebar list, with how many of its cards want the user's attention. */
export interface BoardSummary extends Board {
  attention: number
  /** How many of those are questions (the agent is waiting for an answer). */
  questions: number
}

/** A card or epic wanting the user's attention, from any board (the Overview's attention items). */
export interface InboxItem {
  kind: 'task' | 'epic'
  id: number
  board_id: number
  board_name: string
  title: string
  attention: Attention
  /** The card's board-local number; null for epics. */
  number: number | null
  /** The card's column; null for epics. */
  column_name: string | null
  /** The pending question, or the failure summary; null when there is nothing to show. */
  detail: string | null
}

export const EPIC_TASKS_ARTIFACT = 'tasks.json'

/** A proposed epic task before approval. `blockedBy` = indexes into the draft. */
export interface DraftTask {
  title: string
  description: string
  blockedBy: number[]
  /** Board-local numbers of existing blocker cards in the same epic. */
  blockedByCards?: number[]
  /** The workflow this task starts in (its id, or text the agent wrote that isn't one). Absent: the one chosen at approval. */
  workflow?: number | string
}

export type EpicStatus = 'created' | 'ready' | 'in_progress' | 'done'

export interface Epic {
  id: number
  board_id: number
  title: string
  description: string
  color: string
  /** One worktree holding every finished task branch merged, for reviewing the whole epic. */
  worktree_path: string | null
  /** Latest breakdown proposal awaiting approval. */
  draft: DraftTask[] | null
  /** Something happened the user hasn't looked at yet (cleared when they view/open the epic or start a new session). */
  attention: Attention | null
}

/** Live state of an epic's "Break down" or brainstorm session (kept in memory). */
export interface Breakdown {
  running: boolean
  events: SessionEvent[]
  error: string | null
  /** Set while the session is paused on a [QUESTION], waiting for `answer()`. */
  question: string | null
  mode?: 'brainstorm' | 'breakdown' | 'chat'
}

/** Summary row for a persisted epic chat session. */
export interface EpicSessionSummary {
  id: number
  epic_id: number
  mode: string
  harness_id: string
  model: string
  status: string
  started_at: string
  ended_at: string | null
  event_count: number
}

/** An artifact saved during an epic chat session (e.g. `epic.md`, `tasks.json`). */
export interface EpicSessionArtifact {
  id: number
  session_id: number
  name: string
  content: string
  created_at: string
}

/** Full persisted epic chat session with its ordered transcript events and artifacts. */
export interface EpicSessionDetail {
  id: number
  epic_id: number
  mode: string
  harness_id: string
  model: string
  status: string
  started_at: string
  ended_at: string | null
  events: SessionEvent[]
  artifacts: EpicSessionArtifact[]
}

/** A document an agent saved for the user and later steps (plan, report…). Same name = replaced. */
export interface Artifact {
  id: number
  task_id: number
  run_id: number
  column_id: number
  name: string
  content: string
  updated_at: string
}

/** A document an epic's planning session (or the user) saved. Tickets of the epic read it on demand. */
export interface EpicArtifact {
  id: number
  epic_id: number
  name: string
  content: string
  updated_at: string
}

/** Where an attached file belongs: persistent on a task/epic, sent in a user turn, or staged before sending. */
export type AttachmentScope = 'task' | 'epic' | 'message' | 'staged'

/** Metadata for a photo or document attached by the user. */
export interface Attachment {
  id: number
  task_id: number | null
  epic_id: number | null
  scope: AttachmentScope
  name: string
  mime_type: string
  size: number
  created_at: string
}

/** Payload sent from renderer when uploading a dropped or pasted file. */
export interface UploadAttachmentInput {
  name: string
  mimeType: string
  dataBase64: string
}

/** One entry of a session transcript, normalized across harnesses. */
export type SessionEvent =
  | { kind: 'user'; text: string; attachments?: Attachment[] } // a turn the app sent
  | { kind: 'text'; text: string; messageId?: string } // assistant text (streamed in chunks)
  | { kind: 'message_end'; messageId: string; text: string } // complete text of one assistant message
  | { kind: 'thinking'; text: string } // assistant reasoning, when the harness streams it
  | { kind: 'tool'; id: string; name: string; input?: unknown; output?: string; done: boolean }
  | { kind: 'info'; text: string } // app notes, harness stderr
  | { kind: 'turn_end'; ok: boolean; response: string; error?: string }
  | { kind: 'question'; text: string } // agent is waiting for the user's answer
  | { kind: 'artifact'; name: string } // agent saved an artifact

/** A harness session for one task in one column. "Run again" continues the same session. Its transcript: getRunEvents. */
export interface Run {
  id: number
  task_id: number
  column_id: number
  harness: string
  model: string
  session_id: string | null
  started_at: string
  ended_at: string | null
  ok: number | null
  outcome?: 'done' | 'failed' | 'inconclusive' | null
  summary: string | null
  /** Set while the session is paused waiting for the user's answer. */
  question: string | null
  /** The checkout the run finished on; null for runs recorded before this was captured. */
  worktree: string | null
  branch: string | null
  head_sha: string | null
  /** Set when this run is one child of a parallel read-only fan-out. */
  fanout_group_id: number | null
  /** Position in the group's runner list (0-based). */
  runner_index: number | null
  /** Human label shown in the card's activity list. */
  runner_label: string | null
  /** Reasoning effort this run used. '' means the harness default. */
  effort?: string
  /** Captured when the session starts; survives later stage renames. */
  build_role?: 'build' | null
}

export type FanoutStatus = 'running' | 'waiting' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted'
export type FanoutOutcome = 'done' | 'failed' | 'inconclusive'

/** One fan-out execution: several read-only runners on the same card and worktree, with a single route decision. */
export interface FanoutGroup {
  id: number
  task_id: number
  column_id: number
  status: FanoutStatus
  outcome: FanoutOutcome | null
  expected_count: number
  combined_summary: string | null
  /** Highest child run id, so a group can be ordered against ordinary runs. */
  last_run_id: number | null
  routed_at: string | null
  created_at: string
  finished_at: string | null
}

export interface BoardData {
  board: Board
  columns: Column[]
  tasks: Task[]
  epics: Epic[]
  workflows?: Workflow[]
}

/** The five Overview sections; every item belongs to exactly one. */
export type OverviewSection = 'needs' | 'failed' | 'finished' | 'running' | 'active'

/** Fields every unified Overview row has. */
interface OverviewItemBase {
  kind: 'task' | 'epic'
  /** The task's id (task items) or the epic's id (epic items). */
  id: number
  board: Board
  title: string
  /** The one section this item belongs to (needs wins over running/active). */
  section: OverviewSection
  /** The card's board column; null for an epic. */
  column: Column | null
  /** Something the user hasn't looked at yet (question, failed or done), copied from the card or epic. */
  attention: Attention | null
  /** The pending question, or the failure summary; null when there is nothing to show. */
  detail: string | null
  /** A session is live right now (running, or open and paused on a question). */
  live: boolean
}

/** A card in the unified Overview: something needing attention, or a running/queued card. */
export interface OverviewTaskItem extends OverviewItemBase {
  kind: 'task'
  status: TaskStatus
  task: Task
  /** The card's sessions, newest first (metadata only: transcripts load on demand). */
  runs: Run[]
}

/** An epic in the unified Overview, with the progress its done/total badge shows. */
export interface OverviewEpicItem extends OverviewItemBase {
  kind: 'epic'
  status: EpicStatus
  /** Tasks in a done column / all tasks assigned to the epic (archived work still counts). */
  done: number
  total: number
  epic: Epic
  /** The epic's in-memory breakdown/brainstorm session (a snapshot; events included). */
  breakdown: Breakdown
}

export type OverviewItem = OverviewTaskItem | OverviewEpicItem

/** The unified Overview: attention items first (inbox order), then running/queued cards, plus every board's data. */
export interface OverviewResponse {
  items: OverviewItem[]
  boards: BoardData[]
}

export interface HarnessInfo {
  id: string
  name: string
  bin: string
  path: string | null
  version: string | null
  loggedIn: boolean
  authDetail: string
  models: string[]
  /** Effort levels for the harness, lowest to highest: the installed CLI's when it reports them, else the adapter's. */
  efforts?: string[]
  /** Effort levels per model id (an empty list: the model has no effort setting). */
  modelEfforts?: Record<string, string[]>
  /** Why the harness has no effort setting, when it has none. */
  effortNote?: string
  added: boolean
}

/** Kinds of system notification, each switchable in Settings. */
export const NOTIFY_KINDS = ['question', 'done', 'failed', 'finished', 'epic', 'blocked'] as const
export type NotifyKind = (typeof NOTIFY_KINDS)[number]

export interface Settings {
  maxConcurrency: number
  idleTimeoutMin: number
  /** Turns per session before giving up when the agent never reports [DONE]/[FAILED]. */
  maxTurns: number
  /** Max automatic onFailure bounces before stopping (0 disables automatic bouncing). */
  maxFailureBounces: number
  binPaths: Record<string, string>
  /** User-selected payment method by provider; missing entries remain unknown. */
  billingModes?: Record<string, 'unknown' | 'metered' | 'subscription'>
  notifications: Record<NotifyKind, boolean>
  /** Serve the app to this machine's Tailscale network. */
  remoteAccess: boolean
  /** Allow new card sessions with a capable harness to use the card browser. */
  browserEnabled: boolean
}

/** Where the app can be opened remotely: links carrying the access token, or why it can't be. */
export interface RemoteAccess {
  urls: string[]
  error: string | null
}

export interface BrowserTabState {
  id: number
  url: string
  title: string | null
  loading: boolean
  canGoBack: boolean
  canGoForward: boolean
  lastActive: boolean
  heldBy: string | null
  agentActive: boolean
}

export interface BrowserState {
  tabs: BrowserTabState[]
}

/** Events pushed main → renderer. */
export type PushEvent =
  | { type: 'changed' }
  | { type: 'browser'; taskId: number }
  | { type: 'session'; runId: number; taskId: number; event: SessionEvent }
  | { type: 'breakdown'; epicId: number; event: SessionEvent }

export type PrState = 'OPEN' | 'CLOSED' | 'MERGED'
export type PrCheckStatus = 'pending' | 'passing' | 'failing' | 'none'
export type PrReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'

export interface PrSummary {
  number: number
  title: string
  author: string
  headRefName: string
  headRepositoryOwner: string
  isCrossRepository: boolean
  state: PrState
  checks: PrCheckStatus
  reviewDecision: PrReviewDecision | null
  updatedAt: string
  url: string
}

/** An issue-style comment on a PR (from `gh pr view --json comments`). */
export interface PrComment {
  author: string
  body: string
}

/** A submitted review on a PR (from `gh pr view --json reviews`). */
export interface PrReview {
  author: string
  state: string
  body: string
}

/** A PR issue comment with the metadata the read-only details view shows. */
export interface PrDetailsComment extends PrComment {
  id?: string
  createdAt?: string
  url?: string
}

/** A PR review with the metadata the read-only details view shows. */
export interface PrDetailsReview extends PrReview {
  id?: string
  submittedAt?: string
}

/**
 * An inline PR review comment (from the REST pull comments endpoint). `line` is null once the comment is outdated;
 * `original_line` keeps where it was written.
 */
export interface PrInlineComment {
  id: number
  path: string
  line: number | null
  original_line: number | null
  side: 'LEFT' | 'RIGHT'
  author: string
  body: string
  created_at?: string
  updated_at?: string
  html_url?: string
  diff_hunk?: string
  commit_id?: string
  start_line?: number | null
  original_start_line?: number | null
  in_reply_to_id?: number | null
}

/** Everything the read-only PR details view shows. Fetching it never creates or changes a task. */
export interface PrDetails {
  title: string
  body: string
  comments: PrDetailsComment[]
  reviews: PrDetailsReview[]
  inlineComments: PrInlineComment[]
}

export interface ReviewComment {
  id: string
  author: 'agent' | 'user'
  file?: string
  line?: number
  severity?: 'info' | 'warning' | 'issue'
  body: string
  createdAt?: string
  stepId?: string
}

export interface ReviewGuideHunkRef {
  file: string
  startLine?: number
  endLine?: number
}

export interface ReviewGuideStep {
  id: string
  title: string
  description: string
  files: string[]
  hunks?: ReviewGuideHunkRef[]
  comments: ReviewComment[]
}

export interface ReviewGuide {
  summary?: string
  steps: ReviewGuideStep[]
}

export interface ReviewGuideData {
  guide: ReviewGuide | null
  diff: string
  comments: ReviewComment[]
}

/** A worktree folder of a board: whose it is (a card, an epic, a planning/review session), or nobody's. */
export interface BoardWorktree {
  path: string
  taskId?: number
  epicId?: number
  title?: string
  /** A planning or review-guide checkout whose session is still going. */
  session?: boolean
}

export interface SearchOptions {
  /** Scope to one board when set; null/undefined searches across all boards. */
  boardId?: number | null
  /** Include archived cards (`archived_at IS NOT NULL`). Default: false. */
  includeArchived?: boolean
  /** Max grouped ticket + epic results returned. Default: 25. */
  limit?: number
}

export interface SearchSubHit {
  kind: 'description' | 'session' | 'artifact'
  /** Excerpt with `\u0001` / `\u0002` highlight markers around matched substrings. */
  snippet: string
  /** Set when `kind === 'session'`. */
  runId?: number
  columnName?: string | null
  harness?: string
  /** Set when `kind === 'artifact'`. */
  artifactName?: string
  /** Highlighted artifact name when the query matched in `artifact.name`. */
  artifactNameSnippet?: string | null
}

export interface TaskSearchResult {
  kind: 'task'
  taskId: number
  taskNumber?: number | null
  boardId: number
  boardName: string
  columnId: number
  columnName: string
  epicTitle: string | null
  epicColor: string | null
  title: string
  /** Highlighted title when the query matched in the task's title. */
  titleSnippet: string | null
  status: TaskStatus
  prNumber: number | null
  archived: boolean
  /** Top sub-hits (up to 3) across description, sessions, and artifacts. */
  hits: SearchSubHit[]
  /** How many additional sub-hits matched beyond `hits.length`. */
  moreHits: number
}

export interface EpicSearchResult {
  kind: 'epic'
  epicId: number
  boardId: number
  boardName: string
  title: string
  titleSnippet: string | null
  color: string
  /** Highlighted description / draft excerpt when matched outside the title. */
  snippet: string | null
}

export type SearchResult = TaskSearchResult | EpicSearchResult

export type EpicDesignAuthor = 'user' | 'agent'

export interface EpicDesignVersion {
  id: number
  epic_id: number
  version: number
  content: string
  author: EpicDesignAuthor
  change_note: string
  session_id: number | null
  created_at: string
}

export interface EpicDesignVersionMeta {
  version: number
  author: EpicDesignAuthor
  change_note: string
  session_id: number | null
  created_at: string
}

export interface SaveEpicDesignInput {
  content: string
  author: EpicDesignAuthor
  changeNote?: string
  sessionId?: number | null
}

/** Skeleton Markdown template for an epic's technical design document. */
export const DESIGN_DOC_TEMPLATE = `## Context and problem

## Architecture or approach

## Diagrams

## Trade-offs and alternatives considered

## Decisions made

## Open questions
`

