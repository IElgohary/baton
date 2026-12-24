import type { Task } from '../../../shared/board/types'

/** A finished card only offers finishing again once it was worked on since (it has a worktree again). */
export function canFinishAgain(task: Pick<Task, 'finished_at' | 'worktree_path'>): boolean {
  return !task.finished_at || !!task.worktree_path
}
