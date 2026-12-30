import type { Attachment } from '../attachments/types'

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
  | { kind: 'user'; text: string; attachments?: Attachment[] } // a turn the app sent
  | { kind: 'text'; text: string; messageId?: string } // assistant text (streamed in chunks)
  | { kind: 'message_end'; messageId: string; text: string } // complete text of one assistant message
  | { kind: 'thinking'; text: string } // assistant reasoning, when the harness streams it
  | { kind: 'tool'; id: string; name: string; input?: unknown; output?: string; done: boolean }
  | { kind: 'info'; text: string } // app notes, harness stderr
  | { kind: 'turn_end'; ok: boolean; response: string; error?: string }
  | { kind: 'question'; text: string } // agent is waiting for the user's answer
  | { kind: 'artifact'; name: string }

 // agent saved an artifact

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
  /** Sampling temperature this run used (null = harness/model default). */
  temperature?: number | null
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
