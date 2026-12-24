import { isVerifyColumn } from '../../shared/board/columns'
import type { DraftTask } from '../../shared/epics/types'
import { compactDraft } from '../epics'
import type { Runner } from '../execution'
import { arrayOf, bool, id, index, nullable, opt, shape, str, type Check } from '../platform/ipc-checks'
import type { Db } from './db'

export const NO_VERIFY_COLUMN = 'This board has no Ad-hoc ⚡ column for verify cards to wait in.'

/** What a verify card asks for; it shows as the card's description, so it can be edited per epic. */
export const VERIFY_DESCRIPTION = `Every task in this epic is done, and this worktree has all of their branches merged.

1. Run the project's build, type checks and tests. Fix anything broken by the combined work and commit the fixes.
2. Report what you ran and the results.
3. Ask the user to check the app by hand ([QUESTION]), listing what to look at.
4. Once they confirm, list the epic's pull requests in the order they should be merged. Do not merge them.`

export interface VerifyCardDeps {
  db: Db
  runner: Runner
}

/**
 * Epic-level planning that ends in cards: approving a draft, and the "Verify: <epic>" card that waits for the whole
 * epic. Both need a board's ⚡ column, so they live here, outside the epics and board domains.
 */
export function createVerifyCardApi(d: VerifyCardDeps) {
  /** The ⚡ column an epic's verify card waits in; an error the renderer turns into "create one?" if there is none. */
  const verifyColumn = (epicId: number) => {
    const epic = d.db.getEpic(epicId)
    if (!epic) throw new Error(`Epic ${epicId} not found`)
    const column = d.db.getBoard(epic.board_id).columns.find(isVerifyColumn)
    if (!column) throw new Error(`${NO_VERIFY_COLUMN} Add one (Ad-hoc, with a ⚡ trigger) first.`)
    return column
  }

  /**
   * A "Verify: <epic>" card blocked by every task in the epic. It waits in the Verify / Ad-hoc ⚡ column and runs
   * once the whole epic is done, in a worktree with all of the epic's branches merged. Without such a column it is
   * refused (the renderer offers addAdhocColumn first).
   */
  const addVerifyTask = (epicId: number) => {
    const epic = d.db.getEpic(epicId)
    if (!epic) throw new Error(`Epic ${epicId} not found`)
    const { tasks } = d.db.getBoard(epic.board_id)
    const blockers = tasks.filter((t) => t.epic_id === epicId).map((t) => t.id)
    if (!blockers.length) throw new Error('This epic has no tasks to verify yet')
    const column = verifyColumn(epicId)
    const id = d.db.createTask(epic.board_id, column.id, `Verify: ${epic.title}`, VERIFY_DESCRIPTION)
    d.db.updateTask(id, { epic_id: epicId })
    d.db.setBlockers(id, blockers)
    d.runner.onEnter(id)
    return id
  }

  return {
    /** Create the (possibly edited) draft's tasks in the first column or a chosen workflow's entry, plus a verify card if asked. */
    approveDraft(epicId: number, draft: DraftTask[], verify = false, workflowId?: number | null) {
      const clean = compactDraft(draft) // drops blank rows, keeping dependencies on the right tasks
      if (!clean.length) throw new Error('The draft has no tasks')
      if (workflowId !== undefined && workflowId !== null) {
        const epic = d.db.getEpic(epicId)
        if (!epic) throw new Error(`Epic ${epicId} not found`)
        const workflow = d.db.getWorkflow(workflowId)
        if (!workflow || workflow.board_id !== epic.board_id) throw new Error('Workflow is on another board')
      }
      if (verify) verifyColumn(epicId) // refuse before creating anything
      d.db.setEpicState(epicId, { attention: null })
      const ids = d.db.createTasksFromDraft(epicId, clean, workflowId)
      ids.forEach((id) => d.runner.onEnter(id))
      return verify ? [...ids, addVerifyTask(epicId)] : ids
    },
    addVerifyTask
  }
}

export type VerifyCardApi = ReturnType<typeof createVerifyCardApi>

const draftTask = shape({ title: str, description: str, blockedBy: arrayOf(index) })

export const verifyCardArgs: { [K in keyof VerifyCardApi]: Check[] } = {
  approveDraft: [id, arrayOf(draftTask), opt(bool), opt(nullable(id))],
  addVerifyTask: [id]
}
