import type { Attachments } from '../attachments'
import type { Breakdowns } from '../epics'
import type { Finisher } from '../delivery'
import type { Runner } from '../execution'
import type { ReviewGuides } from '../review'
import type { Check } from '../platform/ipc-checks'
import { id, str, opt } from '../platform/ipc-checks'
import type { Db } from './db'

export interface DeleteDeps {
  db: Db
  browsers?: import('./api').ApiDeps['browsers']
  runner: Runner
  breakdowns: Breakdowns
  finisher: Finisher
  attachments?: Attachments
  reviewGuides?: ReviewGuides
}

/**
 * Deletes that touch several domains: a card's session and worktree, a board's cards and epics, an epic's combined
 * worktree. Each one detaches and stops work before any row is deleted.
 */
export function createDeleteApi(d: DeleteDeps) {
  return {
    /** Removes the task's worktree too (leftover work is committed; the branch stays in the repo). */
    async deleteTask(id: number) {
      d.runner.forget(id) // detach + kill before anything is cascade-deleted
      d.reviewGuides?.forget(id)
      await d.runner.waitForIdle(id) // wait for the process to actually exit (bounded), not just activeWaitMs
      await d.finisher.cleanup(id).catch(() => {}) // best-effort; a missing/broken worktree mustn't block deleting
      d.attachments?.removeTaskFiles(id)
      await d.browsers?.destroy(id)
      d.db.deleteTask(id)
      d.runner.pump() // its dependents may be unblocked now
    },
    /** Removes the board's worktree folders too (leftover work is committed; branches stay in the repo). */
    async deleteBoard(id: number) {
      const { tasks, epics } = d.db.getBoard(id)
      d.runner.pause() // don't start a queued task on the board that is being torn down
      try {
        epics.forEach((e) => d.breakdowns.stop(e.id))
        tasks.forEach((t) => { d.runner.forget(t.id); d.reviewGuides?.forget(t.id) }) // detach + kill every session before any row is deleted
        await Promise.all(tasks.map((t) => d.runner.waitForIdle(t.id))) // bounded: a stuck harness can't hang the delete
        await Promise.all(tasks.map((t) => d.finisher.cleanup(t.id).catch(() => {}))) // best-effort; refuses fast if still active
        await Promise.all(epics.map((e) => d.finisher.removeEpicWorktree(e.id).catch(() => {}))) // combined epic worktrees
        tasks.forEach((t) => d.attachments?.removeTaskFiles(t.id))
        epics.forEach((e) => d.attachments?.removeEpicFiles(e.id))
        await Promise.all(tasks.map((t) => d.browsers?.destroy(t.id)))
        d.db.deleteBoard(id)
      } finally {
        d.runner.resume()
      }
      d.runner.pump()
    },
    listEpicDesignVersions: (epicId: number) => d.db.listEpicDesignVersions(epicId),
    getEpicDesignVersion: (epicId: number, version: number) => d.db.getEpicDesignVersion(epicId, version),
    saveEpicDesign: (epicId: number, content: string, changeNote = '') =>
      d.db.saveEpicDesign(epicId, { content, author: 'user', changeNote }),
    async deleteEpic(id: number) {
      d.breakdowns.stop(id)
      d.attachments?.removeEpicFiles(id)
      await d.finisher.removeEpicWorktree(id).catch(() => {}) // a missing/broken worktree mustn't block deleting
      d.db.deleteEpic(id)
    }
  }
}

export type DeleteApi = ReturnType<typeof createDeleteApi>

export const deleteArgs: { [K in keyof DeleteApi]: Check[] } = {
  deleteTask: [id],
  deleteBoard: [id],
  listEpicDesignVersions: [id], getEpicDesignVersion: [id, id], saveEpicDesign: [id, str, opt(str)],
  deleteEpic: [id]
}
