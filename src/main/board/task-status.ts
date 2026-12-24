import type { TaskStatus } from '../../shared/board/types'

/**
 * The task lifecycle: which status may follow which. Only the runner changes statuses (and recover(), after a
 * restart: running → failed). queued = waiting for a free slot (or for its blockers); waiting = paused on a question.
 */
export const NEXT_STATUS: Record<TaskStatus, TaskStatus[]> = {
  idle: ['queued'],
  queued: ['queued', 'running', 'idle', 'blocked'], // started; moved; stopped; or a queued Resume cancelled back to blocked
  running: ['queued', 'idle', 'waiting', 'succeeded', 'failed', 'blocked'], // moved; a session result; or a preflight block
  waiting: ['queued', 'idle', 'failed'], // answered (or run again); moved away; stopped
  succeeded: ['queued'],
  failed: ['queued'],
  // A block is paused, not failed: only an explicit Resume (queued) or a manual move/cancel leaves it.
  blocked: ['queued', 'idle', 'failed']
}

/** Throws unless the lifecycle allows the change. A refusal is a bug in the caller, not a user error. */
export function assertStatusChange(taskId: number, from: TaskStatus, to: TaskStatus): void {
  if (!NEXT_STATUS[from].includes(to)) throw new Error(`Task ${taskId}: status can't change ${from} → ${to}`)
}
