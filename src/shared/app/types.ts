import type { SessionEvent } from '../execution/types'

/** Events pushed main → renderer. */
export type PushEvent =
  | { type: 'changed' }
  | { type: 'browser'; taskId: number }
  | { type: 'session'; runId: number; taskId: number; event: SessionEvent }
  | { type: 'breakdown'; epicId: number; event: SessionEvent }
