import { needsCombinedCheckout } from './review-context'
import type { TicketChatTrigger } from '../../shared/usage/observations'
import { columnScript } from '../../shared/verification/verification'
import type { FanoutActive } from './active'
import type { Core } from './runner'

/**
 * Entering a column and killing a task's active work: the two operations every step and public method shares.
 * Fan-out cancellation is handed to the fan-out module, which owns its children.
 */
export function createControl(core: Core, cancelFanout: (taskId: number, a: FanoutActive, reason: string) => void) {
  const { d, registry, changed, pump } = core

  /**
   * Stop a task's active work with `reason`. `route` says whether its end may route the card; `updateStatus` whether
   * it may set the task's status. Fan-outs and preflights are cancelled in place; agent sessions are killed.
   */
  function kill(taskId: number, reason: string, route: boolean, updateStatus = route) {
    const a = registry.get(taskId)
    if (!a) return
    a.route = route
    a.updateStatus = updateStatus
    if (a.kind === 'verification' || a.kind === 'preflight') {
      a.reason ??= reason
      a.cancelled = true
      d.verifier?.cancel(taskId)
      return
    }
    if (a.kind === 'fanout') return cancelFanout(taskId, a, reason)
    a.killReason ??= reason
    a.stop?.(reason)
  }

  /** The card landed in a column: queue its step if the column runs something, else settle its status. */
  function enter(taskId: number, resume: boolean, correction = false, origin: TicketChatTrigger = 'column_trigger') {
    kill(taskId, 'Card moved while running', false)
    const task = d.db.getTask(taskId)
    if (!resume) d.db.closeOpenRuns(taskId, 'Card moved before the question was answered')
    const col = d.db.getColumn(task.column_id)
    if (col?.is_done || col?.finish_on_enter) d.db.setTaskState(taskId, { failure_bounces: 0 })
    if (!resume && (col?.trigger || columnScript(col))) d.db.waitForGuidance(taskId)
    if (col && (col.trigger || columnScript(col) || (!col.is_done && needsCombinedCheckout(task)))) d.db.enqueue(taskId, resume, null, [], correction, origin)
    else if (['queued', 'running', 'waiting', 'blocked'].includes(task.status)) {
      if (task.status === 'blocked') d.db.setTaskState(taskId, { attention: null, blocker: null })
      d.db.setStatus(taskId, 'idle')
    }
    changed()
    if (col?.is_done && !col.trigger && !columnScript(col)) d.onFinishColumn?.(taskId) // entering Done finishes the card
    pump() // also advances/starts dependents this card may have just unblocked
  }

  /** A blocker in Done may still fail to finish; the finisher pumps again once it's settled. */

  return { kill, enter }
}
