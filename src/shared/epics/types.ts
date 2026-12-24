import type { Attention } from '../board/types'
import type { SessionEvent } from '../execution/types'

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
  /** Notify-mode only: one worktree holding every finished task branch merged, for reviewing the whole epic. */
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
  mode?: 'brainstorm' | 'breakdown'
}
