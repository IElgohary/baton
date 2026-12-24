import type { Attention } from '../board/types'
import type { SessionEvent } from '../execution/types'

/** A task proposed by "Break down", before the user approves it. `blockedBy` = indexes into the draft. */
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


export const EPIC_TASKS_ARTIFACT = 'tasks.json'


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


/** A document an epic's planning session (or the user) saved. Tickets of the epic read it on demand. */
export interface EpicArtifact {
  id: number
  epic_id: number
  name: string
  content: string
  updated_at: string
}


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
