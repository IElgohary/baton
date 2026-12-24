import type { Board, Task } from '../../../shared/board/types'

/**
 * Finished cards don't offer finishing again, except a PR (updated with new commits) and a card worked on since
 * (it has a worktree again: finishing saves that work and removes it).
 */
export function canFinishAgain(board: Pick<Board, 'finish_mode'>, task: Pick<Task, 'merged_at' | 'published_at' | 'finished_at' | 'pr_url' | 'worktree_path'>): boolean {
  if (board.finish_mode === 'pr' || task.worktree_path) return true
  return !(task.merged_at || task.published_at || task.finished_at)
}

export function finishButtonLabel(board: Pick<Board, 'finish_mode' | 'base_branch'>, task: Pick<Task, 'pr_url'> & { pr_number?: number | null }): string {
  if (task.pr_number != null) return '✓ Finish' // following someone's PR: pushing is a Changes-tab action
  switch (board.finish_mode) {
    case 'pr':
      return task.pr_url ? '⇡ Update PR' : '⇡ Open PR'
    case 'merge':
      return `⇡ Merge into ${board.base_branch}`
    case 'publish':
      return '⇡ Publish branch'
    case 'notify':
      return '✓ Finish'
  }
}
