// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Board, Task } from '../../../shared/board/types'
import { FinishPanel } from './FinishPanel'

describe('FinishPanel', () => {
  const dummyBoard: Board = {
    id: 1,
    name: 'Test Board',
    repo_path: '/path/to/repo',
    base_branch: 'main',
    verification_required: 0,
    verification_checks: [],
  }

  const baseTask: Task = {
    pr_number: null, harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0,
    id: 10,
    board_id: 1,
    number: 10,
    epic_id: null,
    column_id: 2,
    position: 0,
    title: 'Test task',
    description: '',
    branch: 'task-10',
    worktree_path: '/path/to/repo/.worktrees/10',
    status: 'idle',
    artifacts: 0,
    blocked_by: [],
    blocked: false,
    resolved: false,
    auto_start: 0,
    merge_base: null,
    pr_url: null,
    finished_at: null,
    finish_error: null,
    archived_at: null,
    attention: null,
  }

  const dummyAct = <T,>(p: Promise<T>) => p

  it('renders null when task has no branch', () => {
    const html = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, branch: null }} board={dummyBoard} busy={false} act={dummyAct} />
    )
    expect(html).toBe('')
  })

  const panel = (patch: Partial<Task>) =>
    renderToStaticMarkup(<FinishPanel task={{ ...baseTask, ...patch }} board={dummyBoard} busy={false} act={dummyAct} />)

  it('offers one Finish, again only once the card was worked on since', () => {
    expect(panel({})).toContain('✓ Finish<')
    expect(panel({})).not.toContain('Remove worktree') // Finish removes it itself
    expect(panel({ finished_at: 't', worktree_path: null })).not.toContain('✓ Finish<')
    expect(panel({ finished_at: 't' })).toContain('✓ Finish<')
  })

  it('shows that the card is finished and links its pull request', () => {
    expect(panel({ finished_at: 't' })).toContain('✓ finished')
    expect(panel({ pr_url: 'https://github.com/foo/bar/pull/42' })).toContain('https://github.com/foo/bar/pull/42')
  })
})
