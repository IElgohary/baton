// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { finishButtonLabel } from './finish-rules'
import type { Board, Task } from '../../../shared/board/types'
import { FinishPanel } from './FinishPanel'

describe('FinishPanel', () => {
  const dummyBoard: Board = {
    id: 1,
    name: 'Test Board',
    repo_path: '/path/to/repo',
    base_branch: 'main',
    finish_mode: 'merge',
    verification_required: 0,
    verification_checks: [],
  }

  const baseTask: Task = {
    pr_number: null,
    harness: null,
    model: null,
    failure_bounces: 0,
    blocker: null,
    pr_comment_drafts: null,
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
    merged_at: null,
    merge_base: null,
    pr_url: null,
    published_at: null,
    finished_at: null,
    finish_error: null,
    archived_at: null,
    attention: null,
  }

  const dummyAct = () => Promise.resolve(undefined)

  it('renders null when task has no branch', () => {
    const html = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, branch: null }} board={dummyBoard} busy={false} act={dummyAct} />
    )
    expect(html).toBe('')
  })

  it('renders mode-specific primary button labels', () => {
    const mergeHtml = renderToStaticMarkup(
      <FinishPanel task={baseTask} board={{ ...dummyBoard, finish_mode: 'merge' }} busy={false} act={dummyAct} />
    )
    expect(mergeHtml).toContain('⇡ Merge into main')

    const prOpenHtml = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, pr_url: null }} board={{ ...dummyBoard, finish_mode: 'pr' }} busy={false} act={dummyAct} />
    )
    expect(prOpenHtml).toContain('⇡ Open PR')

    const prUpdateHtml = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, pr_url: 'https://github.com/foo/bar/pull/1' }} board={{ ...dummyBoard, finish_mode: 'pr' }} busy={false} act={dummyAct} />
    )
    expect(prUpdateHtml).toContain('⇡ Update PR')

    const publishHtml = renderToStaticMarkup(
      <FinishPanel task={baseTask} board={{ ...dummyBoard, finish_mode: 'publish' }} busy={false} act={dummyAct} />
    )
    expect(publishHtml).toContain('⇡ Publish branch')

    const notifyHtml = renderToStaticMarkup(
      <FinishPanel task={baseTask} board={{ ...dummyBoard, finish_mode: 'notify' }} busy={false} act={dummyAct} />
    )
    expect(notifyHtml).toContain('✓ Finish')
  })

  it('renders completion status indicators for all modes', () => {
    const mergedHtml = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, merged_at: '2026-01-01T00:00:00Z' }} board={dummyBoard} busy={false} act={dummyAct} />
    )
    expect(mergedHtml).toContain('✓ merged into main')

    const prHtml = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, pr_url: 'https://github.com/foo/bar/pull/42' }} board={{ ...dummyBoard, finish_mode: 'pr' }} busy={false} act={dummyAct} />
    )
    expect(prHtml).toContain('https://github.com/foo/bar/pull/42')

    const publishedHtml = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, branch: 'feature-abc', published_at: '2026-01-01T00:00:00Z' }} board={{ ...dummyBoard, finish_mode: 'publish' }} busy={false} act={dummyAct} />
    )
    expect(publishedHtml).toContain('✓ pushed to origin/feature-abc')

    const finishedHtml = renderToStaticMarkup(
      <FinishPanel task={{ ...baseTask, finished_at: '2026-01-01T00:00:00Z' }} board={{ ...dummyBoard, finish_mode: 'notify' }} busy={false} act={dummyAct} />
    )
    expect(finishedHtml).toContain('✓ finished')
  })

  it('offers no separate worktree actions: Finish removes the worktree itself', () => {
    for (const mode of ['notify', 'merge', 'pr', 'publish'] as const) {
      const html = renderToStaticMarkup(<FinishPanel task={baseTask} board={{ ...dummyBoard, finish_mode: mode }} busy={false} act={dummyAct} />)
      expect(html).not.toContain('Finish &amp; remove worktree')
      expect(html).not.toContain('Remove worktree')
    }
  })

  it('a PR-review card finishes with a plain Finish (pushing is a Changes-tab action)', () => {
    expect(finishButtonLabel({ finish_mode: 'pr', base_branch: 'main' }, { pr_url: 'u', pr_number: 3 })).toBe('✓ Finish')
  })
})
