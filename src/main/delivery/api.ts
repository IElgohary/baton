import { basename } from 'node:path'
import type { BoardRepository } from '../board'
import type { Breakdowns } from '../epics'
import { id, str, type Check } from '../platform/ipc-checks'
import type { Finisher } from './finish'

export interface DeliveryApiDeps {
  db: Pick<BoardRepository, 'getTask'>
  finisher: Finisher
  breakdowns: Pick<Breakdowns, 'get'>
  /** Whether a review guide is still running on this card. Delivery may not import review, so the app wires it. */
  isGuideRunning: (cardId: number) => boolean
}

/**
 * Finishing cards and managing worktree folders: merging or publishing a card, and deleting worktrees that nothing
 * is still using. A folder is "in use" while its planning or review-guide session is running.
 */
export function createDeliveryApi(d: DeliveryApiDeps) {
  /** A planning (`epic-<id>`) or review-guide (`guide-<card>`) checkout whose session is still going. */
  const sessionDirInUse = (dir: string) => {
    const m = /^(epic|guide)-(\d+)$/.exec(basename(dir))
    if (!m) return false
    const b = m[1] === 'epic' && d.breakdowns.get(Number(m[2]))
    return b ? b.running || !!b.question : m[1] === 'guide' && d.isGuideRunning(Number(m[2]))
  }

  return {
    finishTask(id: number) {
      if (d.db.getTask(id).status === 'blocked') {
        throw new Error('This card is environment-blocked. Resume it first; finishing cannot bypass the paused step.')
      }
      return d.finisher.finish(id)
    },
    /** The board's worktree folders and whose each is (board settings lists them). */
    listWorktrees: (boardId: number) => d.finisher.worktrees(boardId, sessionDirInUse),
    /** Delete one of the board's folders that nothing uses. */
    removeUnusedWorktree: (boardId: number, dir: string) => d.finisher.removeUnusedWorktree(boardId, dir, sessionDirInUse),
    /** Delete a card's worktree (leftover work is committed to its branch; the branch stays). */
    removeWorktree: (id: number) => d.finisher.cleanup(id),
    /** Delete the worktrees of the board's finished and archived cards and epics. */
    purgeWorktrees: (boardId: number) => d.finisher.removeDone(boardId),
    removeEpicWorktree: (epicId: number) => d.finisher.removeEpicWorktree(epicId)
  }
}

export type DeliveryApi = ReturnType<typeof createDeliveryApi>

export const deliveryArgs: { [K in keyof DeliveryApi]: Check[] } = {
  finishTask: [id],
  listWorktrees: [id],
  removeUnusedWorktree: [id, str],
  removeWorktree: [id],
  purgeWorktrees: [id],
  removeEpicWorktree: [id]
}
