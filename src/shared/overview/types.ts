import type { Attention, Board, BoardData, Column, Task, TaskStatus } from '../board/types'
import type { Breakdown, Epic, EpicStatus } from '../epics/types'
import type { Run } from '../execution/types'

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
