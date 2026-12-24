import { needsCombinedCheckout, prReferences, ASK_FOR_PR } from './review-context'
import { isFanout, runnerConfigs } from '../../shared/board/columns'
import type { Column, Task } from '../../shared/board/types'
import { columnScript } from '../../shared/verification/verification'
import type { BoardRepository } from '../board'
import type { Core } from './runner'

/** A queue entry: the tasks table's rows with status `queued`, with what to send when they start. */
export type Queued = ReturnType<BoardRepository['queued']>[number]

export interface QueueStarters {
  script: (task: Task, col: Column) => Promise<void>
  fanout: (q: Queued) => Promise<void>
  single: (q: Queued) => Promise<void>
}

/**
 * The queue: admission in queue order, the all-or-nothing slot check for fan-outs, pause and close, and moving
 * ready cards into their next ⚡ column. The database holds the queue; this module decides what starts.
 */
export function createQueue(core: Core, starters: QueueStarters) {
  const blockerFinishing = (taskId: number) => d.db.getTask(taskId).blocked_by.some((id) => d.isFinishing?.(id))
  const { d, registry, changed } = core
  let closing = false // app quitting: start nothing new; queued tasks stay queued for the next launch
  let paused = 0 // boards being torn down: don't start queued work until they are gone (a count: deletes can overlap)
  let advancing = false

  /**
   * Move auto-start tasks whose blockers have all resolved (session succeeded, or in a done column) from their
   * parked column to the next ⚡ column, which starts them. Checked on every queue pump, so it also catches
   * blockers that resolved earlier (e.g. before a restart).
   */
  function advanceReady() {
    if (advancing) return
    advancing = true
    try {
      for (const id of d.db.readyToAdvance()) {
        const t = d.db.getTask(id)
        if (blockerFinishing(id)) continue
        const col = d.db.getColumn(t.column_id)!
        // A card parked in shared Backlog starts at its own workflow's entry, never at another lane's first stage.
        const entry = col.shared_role === 'backlog' && t.workflow_id != null ? d.db.workflowEntryColumn(t.workflow_id) : undefined
        const next = entry && (entry.trigger || columnScript(entry)) ? entry : d.db.nextTriggerColumn(t.board_id, col.position, t.workflow_id)
        d.db.setTaskState(id, { auto_start: 0 }) // once; dragging it back later leaves it alone
        if (!next) continue
        d.db.moveTask(id, next.id, Number.MAX_SAFE_INTEGER)
        core.enter(id, false)
      }
    } finally {
      advancing = false
    }
  }

  /** Slots this queue entry needs before it can start; a resumed fan-out question needs only its one runner. */
  function neededSlots(q: Queued) {
    const task = d.db.getTask(q.taskId)
    const col = d.db.getColumn(task.column_id)
    if (!col?.trigger || needsCombinedCheckout(task)) return 1
    if (q.resume && d.db.pendingRun(q.taskId)?.fanout_group_id) return 1
    return Math.max(1, runnerConfigs(col.trigger).length)
  }

  /** Route a queue entry to the step it needs: a script column, a fan-out, or one agent session. */
  /** The card has Build or Script results of its own, so a PR review has something to judge without a PR. */
  const hasRecordedWork = (taskId: number) => d.db.listTaskVerificationEvidence(taskId).length > 0
    || d.db.listRuns(taskId).some((run) => run.build_role === 'build' && run.ended_at)

  const lacksPr = (task: Task) => prReferences(task).length === 0 && !hasRecordedWork(task.id)

  /** A PR review without a PR asks for it before any reviewer starts; the answer is added to the card. */
  function askForPr(task: Task, col: Column) {
    const trigger = col.trigger!
    const runId = d.db.createRun({ task_id: task.id, column_id: col.id, harness: trigger.harness, model: trigger.model })
    d.db.setRunQuestion(runId, ASK_FOR_PR)
    d.db.setStatus(task.id, 'waiting')
    d.db.setTaskState(task.id, { attention: 'question' })
    d.notify?.('question', `Question: ${task.title}`, ASK_FOR_PR)
    changed()
  }

  async function start(q: Queued) {
    const asked = q.resume ? d.db.pendingRun(q.taskId) : undefined
    if (asked?.question === ASK_FOR_PR) {
      const task = d.db.getTask(q.taskId)
      if (q.message && lacksPr(task)) d.db.updateTask(task.id, { description: `${task.description}\n\nPR: ${q.message.trim()}`.trim() })
      if (q.message) d.db.appendEvent(asked.id, { kind: 'user', text: q.message })
      d.db.setRunQuestion(asked.id, null)
      d.db.finishRun(asked.id, true, ASK_FOR_PR)
      q = { taskId: q.taskId, resume: false, message: undefined }
    }
    // Verification columns run deterministic checks, never an agent session.
    const initial = d.db.getTask(q.taskId)
    const initialCol = d.db.getColumn(initial.column_id)
    if (needsCombinedCheckout(initial)) return starters.single(q)
    if (initialCol?.trigger && initialCol.review_role === 'pr-review' && q.message === undefined && !q.resume && lacksPr(initial)) return askForPr(initial, initialCol)
    if (initialCol && columnScript(initialCol)) return starters.script(initial, initialCol)
    const fresh = q.message !== undefined && !q.resume
    const pending = q.resume ? d.db.pendingRun(q.taskId) : undefined
    if (!fresh && initialCol?.trigger && (isFanout(initialCol.trigger) || pending?.fanout_group_id)) {
      return starters.fanout(q)
    }
    return starters.single(q)
  }

  function pump() {
    if (closing || paused) return
    for (const g of d.db.releaseFailedGuidance()) {
      d.notify?.('failed', `Continuing without: ${g.title}`, `${g.waiting} card${g.waiting === 1 ? '' : 's'} waiting for it will run without this guidance.`)
    }
    advanceReady()
    const max = Math.max(1, d.db.getSettings().maxConcurrency)
    // A group is admitted atomically: if all of its child slots don't fit, it stays queued as a whole.
    for (;;) {
      const q = d.db.queued().find((x) => !registry.has(x.taskId) && !d.db.isBlocked(x.taskId) && !blockerFinishing(x.taskId)
        && registry.slotCount() + neededSlots(x) <= max)
      if (!q) break
      d.db.setStatus(q.taskId, 'running') // off the queue now, even if start() throws early
      start(q).catch((e) => console.error('session start failed', e))
    }
  }

  return {
    pump,
    pause: () => { paused++ },
    resume: () => { paused-- },
    /** App quitting: nothing new starts. */
    close: () => { closing = true }
  }
}
