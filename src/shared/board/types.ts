import type { Epic } from '../epics/types'
import type { Permission } from '../harnesses/types'
import type { PrCommentDraft } from '../review/types'
import type { BoardScript, ColumnScript, ColumnVerification, TaskBlocker, VerificationCheck } from '../verification/types'

export type TaskStatus = 'idle' | 'queued' | 'running' | 'waiting' | 'succeeded' | 'failed' | 'blocked'

/** One agent configuration in a column. A column with several runners fans out when a card enters. */
export interface AgentRunnerConfig {
  harness: string
  model: string
  prompt: string
  /** Reasoning effort. Absent or '' means the harness default. */
  effort?: string
  /** Sampling temperature. Absent means the harness default; 0 is a real value. */
  temperature?: number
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
  /** Sampling temperature for the top-level runner. Absent means the harness default; 0 is a real value. */
  temperature?: number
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
  /** This card's sampling temperature (null = inherit the column's). 0 is a real value. */
  temperature?: number | null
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

export type Attention = 'question' | 'done' | 'failed' | 'blocked'

/** A board in the sidebar list, with how many of its cards want the user's attention. */
export interface BoardSummary extends Board {
  attention: number
  /** How many of those are questions (the agent is waiting for an answer). */
  questions: number
}

export interface BoardData {
  board: Board
  columns: Column[]
  tasks: Task[]
  epics: Epic[]
  workflows?: Workflow[]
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
