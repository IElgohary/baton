export type Permission = 'read' | 'full'
export type TaskStatus = 'idle' | 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed'

export interface Trigger {
  harness: string
  model: string
  prompt: string
  permission: Permission
  onSuccess: number | null
  onFailure: number | null
}

/** How a finished task gets into the base branch: a local merge, a pull request, a pushed branch (publish), or
 * nothing at all (notify only). */
export type FinishMode = 'merge' | 'pr' | 'publish' | 'notify'

export interface Board {
  id: number
  name: string
  repo_path: string
  base_branch: string
  finish_mode: FinishMode
}

export interface Column {
  id: number
  board_id: number
  name: string
  position: number
  is_done: number
  /** 1 = finish cards that enter this column (merged, PR'd, published or just notified, per the board's finish mode). */
  finish_on_enter: number
  trigger: Trigger | null
}

export interface Task {
  id: number
  board_id: number
  epic_id: number | null
  column_id: number
  position: number
  title: string
  description: string
  branch: string | null
  worktree_path: string | null
  status: TaskStatus
  /** Number of artifacts saved for this task. */
  artifacts: number
  /** Ids of tasks that must be resolved before this task's trigger runs. */
  blocked_by: number[]
  /** A blocker is still unresolved (computed). */
  blocked: boolean
  /** No longer holds up dependents: its latest session succeeded, or it sits in a done column (computed). */
  resolved: boolean
  /** 1 = once unblocked, move to the next ⚡ column and start (cleared when that happens or you move the card). */
  auto_start: number
  /** Set once finished by a local merge. */
  merged_at: string | null
  /** Where the branch left base when it was merged (to still show its changes afterwards). */
  merge_base: string | null
  /** Set once finished by opening a pull request. */
  pr_url: string | null
  /** PR number when the card was created from a pull request. */
  pr_number: number | null
  /** Set once finished by pushing the branch (publish mode). */
  published_at: string | null
  /** Set once a finish ran in notify mode: the card is done, nothing was merged, pushed or opened. */
  finished_at: string | null
  /** This card's harness, overriding its ⚡ column's (null = the column's). */
  harness: string | null
  /** This card's model (null = the column's, or the harness default when the card picks another harness). */
  model: string | null
  /** Why the last finish attempt failed (cleared on success). */
  finish_error: string | null
  /** Set when archived from a done column: hidden there, still resolves dependents. Moving the card clears it. */
  archived_at: string | null
  /** Something happened the user hasn't looked at yet (cleared when they open the card or it runs again). */
  attention: Attention | null
  /** Consecutive automatic onFailure bounces for this task. */
  failure_bounces: number
  /** Proposed PR comments awaiting review/approval. */
  pr_comment_drafts: PrCommentDraft[] | null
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

export type Attention = 'question' | 'done' | 'failed'

/** A board in the sidebar list, with how many of its cards want the user's attention. */
export interface BoardSummary extends Board {
  attention: number
  /** How many of those are questions (the agent is waiting for an answer). */
  questions: number
}

/** A card or epic wanting the user's attention, from any board (the Overview's attention details). */
export interface InboxItem {
  kind: 'task' | 'epic'
  id: number
  board_id: number
  board_name: string
  title: string
  attention: Attention
  /** The card's column; null for epics. */
  column_name: string | null
  /** The pending question, or the failure summary; null when there is nothing to show. */
  detail: string | null
}

/** A task proposed by "Break down", before the user approves it. `blockedBy` = indexes into the draft. */
export interface DraftTask {
  title: string
  description: string
  blockedBy: number[]
}

export type EpicStatus = 'created' | 'ready' | 'in_progress' | 'done'

export interface Epic {
  id: number
  board_id: number
  title: string
  description: string
  color: string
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
  mode?: 'brainstorm' | 'breakdown'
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

/** One entry of a session transcript, normalized across harnesses. */
export type SessionEvent =
  | { kind: 'user'; text: string } // a turn the app sent
  | { kind: 'text'; text: string } // assistant text (streamed in chunks)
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
  summary: string | null
  /** Set while the session is paused waiting for the user's answer. */
  question: string | null
}

export interface BoardData {
  board: Board
  columns: Column[]
  tasks: Task[]
  epics: Epic[]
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
  /** Every epic whose derived status is not done, with progress and live session state. */
  activeEpics: OverviewEpicItem[]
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
}

/** Kinds of system notification, each switchable in Settings. */
export const NOTIFY_KINDS = ['question', 'done', 'failed', 'finished', 'epic'] as const
export type NotifyKind = (typeof NOTIFY_KINDS)[number]

export interface Settings {
  maxConcurrency: number
  idleTimeoutMin: number
  /** Turns per session before giving up when the agent never reports [DONE]/[FAILED]. */
  maxTurns: number
  /** Max automatic onFailure bounces before stopping (0 disables automatic bouncing). */
  maxFailureBounces: number
  binPaths: Record<string, string>
  notifications: Record<NotifyKind, boolean>
}

/** Events pushed main → renderer. */
export type PushEvent =
  | { type: 'changed' }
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
