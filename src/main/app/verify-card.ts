import { parseDraft } from '../epics'
import { EPIC_TASKS_ARTIFACT } from '../../shared/epics/types'
import type { DraftTask } from '../../shared/epics/types'
import { compactDraft } from '../epics'
import type { Runner } from '../execution'
import { arrayOf, bool, id, index, nullable, opt, shape, str, type Check } from '../platform/ipc-checks'
import type { Db } from './db'

export interface VerifyCardDeps {
  db: Db
  runner: Runner
  breakdowns: import('../epics').Breakdowns
}

/** Coordinate draft approval and combined cards across the epic, board and runner. */
export function createVerifyCardApi(d: VerifyCardDeps) {
  /**
   * Keep the epic's combined card covering every card: extend the open one (it combines again), or create one when
   * `create` is set and the epic has several cards. A card that builds on the combined card can't also feed it.
   */
  const includeInCombined = (epicId: number, create: boolean) => {
    const { columns, tasks } = d.db.getBoard(d.db.getEpic(epicId)!.board_id)
    const cards = tasks.filter((t) => t.epic_id === epicId)
    const done = new Set(columns.filter((c) => c.is_done).map((c) => c.id))
    const open = cards.filter((t) => t.uses_epic_context && !t.archived_at && !done.has(t.column_id)).sort((a, b) => b.id - a.id)[0]
    if (open && !cards.some((t) => t.blocked_by.includes(open.id))) {
      const missing = cards.filter((t) => !t.uses_epic_context && !open.blocked_by.includes(t.id)).map((t) => t.id)
      if (!missing.length) return
      d.db.setBlockers(open.id, [...open.blocked_by, ...missing])
      d.db.setTaskState(open.id, { merge_base: null, auto_start: 0 })
      d.runner.onEnter(open.id)
    } else if (create && cards.length > 1) api.createEpicContextTask(epicId)
  }

  const api = {
    createEpicContextTask(epicId: number) {
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      const { columns, tasks } = d.db.getBoard(epic.board_id)
      const backlog = columns.find((column) => column.shared_role === 'backlog')
      if (!backlog) throw new Error('The board has no shared Backlog column')
      const blockers = tasks.filter((task) => task.epic_id === epicId).map((task) => task.id)
      if (!blockers.length) throw new Error('Add a task to the epic first.')
      const id = d.db.createTask(epic.board_id, backlog.id, `Combined: ${epic.title}`,
        'Combine the epic branches in this card’s checkout. Resolve any merge conflicts, run relevant checks, and commit the resolution.',
        undefined, epicId, blockers)
      d.runner.onEnter(id)
      return id
    },
    reviewEpicTasksFromCard(taskId: number) {
      const task = d.db.getTask(taskId)
      const epic = task.uses_epic_context && task.epic_id !== null ? d.db.getEpic(task.epic_id) : undefined
      if (!epic) throw new Error('This card is not linked to an epic context')
      if (epic.draft) throw new Error('Review or discard the existing epic draft before loading another proposal')
      const session = d.breakdowns.get(epic.id)
      if (session.running || session.question) throw new Error('Finish the epic’s current session before loading a proposal')
      const proposal = d.db.listArtifacts(taskId).find((a) => a.name === EPIC_TASKS_ARTIFACT)
      const draft = proposal && parseDraft(proposal.content)
      if (!draft) throw new Error('The card has no usable tasks.json proposal')
      d.db.setEpicDraft(epic.id, draft)
      return epic.id
    },
    /**
     * Create the (possibly edited) draft's tasks and the card that combines them. With `start`, each task starts at its
     * own workflow's entry, else the entry of `workflowId` (default: the board's default workflow). Without, all wait in
     * Backlog for the user.
     */
    approveDraft(epicId: number, draft: DraftTask[], start = false, workflowId?: number | null) {
      const clean = compactDraft(draft) // drops blank rows, keeping dependencies on the right tasks
      if (!clean.length) throw new Error('The draft has no tasks')
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      if (workflowId != null && d.db.getWorkflow(workflowId)?.board_id !== epic.board_id) throw new Error('Workflow is on another board')
      const ids = d.db.createTasksFromDraft(epicId, clean, workflowId ?? d.db.getDefaultWorkflow(epic.board_id)?.id, start)
      d.db.setEpicState(epicId, { attention: null })
      ids.forEach((id) => d.runner.onEnter(id))
      includeInCombined(epicId, true)
      return ids
    }
  }
  return { api, includeInCombined }
}

export type VerifyCardApi = ReturnType<typeof createVerifyCardApi>['api']

const draftTask = shape({
  title: str, description: str, blockedBy: arrayOf(index), blockedByCards: opt(arrayOf(id)),
  workflow: opt((v) => (typeof v === 'number' ? id(v) : str(v)))
})

export const verifyCardArgs: { [K in keyof VerifyCardApi]: Check[] } = {
  approveDraft: [id, arrayOf(draftTask), opt(bool), opt(nullable(id))],
  createEpicContextTask: [id],
  reviewEpicTasksFromCard: [id],
}
