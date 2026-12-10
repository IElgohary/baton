import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { emptyAnalyticsRollup, validateAnalyticsQuery, type AnalyticsResult } from '../../shared/analytics'
import { ArtifactView, closesPanel, composerModes, FinishPanel, finishButtonLabel, TaskDialog } from './TaskDialog'
import type { Artifact, Board, Column, Run, Task } from '../../shared/types'

describe('finishButtonLabel', () => {
  it('returns appropriate labels for merge mode', () => {
    expect(finishButtonLabel({ finish_mode: 'merge', base_branch: 'main' }, { pr_url: null })).toBe('⇡ Merge into main')
    expect(finishButtonLabel({ finish_mode: 'merge', base_branch: 'develop' }, { pr_url: 'https://github.com/foo/bar/pull/1' })).toBe('⇡ Merge into develop')
  })

  it('returns appropriate labels for pr mode', () => {
    expect(finishButtonLabel({ finish_mode: 'pr', base_branch: 'main' }, { pr_url: null })).toBe('⇡ Open PR')
    expect(finishButtonLabel({ finish_mode: 'pr', base_branch: 'main' }, { pr_url: 'https://github.com/foo/bar/pull/1' })).toBe('⇡ Update PR')
  })

  it('returns appropriate labels for publish mode', () => {
    expect(finishButtonLabel({ finish_mode: 'publish', base_branch: 'main' }, { pr_url: null })).toBe('⇡ Publish branch')
  })

  it('returns appropriate labels for notify mode', () => {
    expect(finishButtonLabel({ finish_mode: 'notify', base_branch: 'main' }, { pr_url: null })).toBe('✓ Mark finished')
  })
})

describe('FinishPanel', () => {
  const dummyBoard: Board = {
    id: 1,
    name: 'Test Board',
    repo_path: '/path/to/repo',
    base_branch: 'main',
    finish_mode: 'merge',
  }

  const baseTask: Task = {
    id: 10,
    board_id: 1,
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

  const dummyAct = () => Promise.resolve()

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
    expect(notifyHtml).toContain('✓ Mark finished')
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
})

describe('TaskDialog Copy path button', () => {
  const dummyBoard: Board = {
    id: 1,
    name: 'Test Board',
    repo_path: '/path/to/repo',
    base_branch: 'main',
    finish_mode: 'merge',
  }

  const dummyColumn: Column = {
    id: 2,
    board_id: 1,
    name: 'In Progress',
    position: 1,
    is_done: 0,
    finish_on_enter: 0,
    trigger: null,
  }

  const taskWithPath: Task = {
    id: 10,
    board_id: 1,
    epic_id: null,
    column_id: 2,
    position: 0,
    title: 'Test task',
    description: '',
    branch: 'task-10',
    worktree_path: '/Users/test/repo/.worktrees/10',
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

  const dummyAct = () => Promise.resolve()

  it('renders Open worktree and Copy path when worktree_path is non-null across all finish modes', () => {
    for (const mode of ['merge', 'pr', 'publish', 'notify'] as const) {
      const html = renderToStaticMarkup(
        <TaskDialog
          task={taskWithPath}
          tasks={[taskWithPath]}
          columns={[dummyColumn]}
          board={{ ...dummyBoard, finish_mode: mode }}
          epics={[]}
          artifacts={[]}
          runs={[]}
          busy={false}
          act={dummyAct}
          onClose={() => {}}
        />
      )
      expect(html).toContain('Open worktree')
      expect(html).toContain('Copy path')
    }
  })

  it('does not render Open worktree or Copy path when worktree_path is null', () => {
    const taskWithoutPath: Task = {
      ...taskWithPath,
      worktree_path: null,
    }

    const html = renderToStaticMarkup(
      <TaskDialog
        task={taskWithoutPath}
        tasks={[taskWithoutPath]}
        columns={[dummyColumn]}
        board={dummyBoard}
        epics={[]}
        artifacts={[]}
        runs={[]}
        busy={false}
        act={dummyAct}
        onClose={() => {}}
      />
    )
    expect(html).not.toContain('Open worktree')
    expect(html).not.toContain('Copy path')
  })

  it("shows the card's own agent, falling back to the column's", () => {
    const harnesses = [
      { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '', models: ['opus'] },
      { id: 'pi', name: 'pi', bin: 'pi', path: null, version: null, loggedIn: false, authDetail: '', models: [] },
    ]
    const column = { ...dummyColumn, trigger: { harness: 'claude', model: 'sonnet', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null } }
    const render = (task: Task) => renderToStaticMarkup(
      <TaskDialog task={task} tasks={[task]} columns={[column]} board={dummyBoard} epics={[]} harnesses={harnesses} act={dummyAct} onClose={() => {}} />
    )
    const dflt = render({ ...taskWithPath, worktree_path: null, column_id: column.id, harness: null, model: null })
    expect(dflt).toContain('Column default (Claude Code · sonnet)')
    expect(dflt).toContain('pi (not installed)')
    const own = render({ ...taskWithPath, worktree_path: null, column_id: column.id, harness: 'claude', model: 'opus' })
    expect(own).toMatch(/<option value="claude" selected="">Claude Code<\/option>/)
    expect(own).toContain('value="opus"')
  })

  it('renders Review Guide banner and Open in Review Viewer button only for valid review guide artifacts', () => {
    const guideArtifact: Artifact = {
      id: 1,
      task_id: 10,
      run_id: 2,
      column_id: 2,
      name: 'review-guide.json',
      content: JSON.stringify({
        summary: 'Guided review of PIN flow.',
        steps: [
          {
            id: 's1',
            title: 'Check auth',
            description: 'Auth changes',
            files: ['src/auth.ts'],
            hunks: [{ file: 'src/auth.ts', startLine: 1, endLine: 10 }],
            comments: [{ id: 'c1', file: 'src/auth.ts', line: 5, severity: 'warning', body: 'Check null' }]
          }
        ]
      }),
      updated_at: '2026-11-30 12:00:00'
    }

    const tasksArtifact: Artifact = {
      id: 2,
      task_id: 10,
      run_id: 1,
      column_id: 2,
      name: 'tasks.json',
      content: JSON.stringify([{ title: 'Subtask', description: 'Desc', blockedBy: [] }]),
      updated_at: '2026-11-30 12:05:00'
    }

    const htmlWithGuide = renderToStaticMarkup(
      <TaskDialog
        task={{ ...taskWithPath, harness: null, model: null, failure_bounces: 0 }}
        tasks={[{ ...taskWithPath, harness: null, model: null, failure_bounces: 0 }]}
        columns={[dummyColumn]}
        board={dummyBoard}
        epics={[]}
        artifacts={[guideArtifact, tasksArtifact]}
        act={dummyAct}
        onOpenReviewGuide={() => {}}
        onClose={() => {}}
      />
    )
    expect(htmlWithGuide).toContain('Open Review Guide')
    expect(htmlWithGuide).toContain('1 step')
    expect(htmlWithGuide).toContain('⚠ 1 warning')
    expect(htmlWithGuide).toContain('Open in Review Viewer')

    const nonGuideHtml = renderToStaticMarkup(
      <ArtifactView artifact={tasksArtifact} column={dummyColumn} onOpenReviewGuide={() => {}} />
    )
    expect(nonGuideHtml).not.toContain('Open in Review Viewer')
  })
})

describe('TaskDialog side panel', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', finish_mode: 'pr' }
  const build: Column = { id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0,
    trigger: { harness: 'claude', model: '', permission: 'full', prompt: 'go', onSuccess: null, onFailure: null } }
  const base: Task = {
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Panel task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merged_at: null, merge_base: null, pr_url: null, published_at: null, finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  /** The header (title, status, primary action), before the tabs. */
  const header = (task: Partial<Task>, runs: Run[] = []) => render(task, runs).split('role="tablist"')[0]
  /** The composer pinned under the conversation. */
  const footer = (task: Partial<Task>, runs: Run[] = []) => render(task, runs).split('<footer')[1]
  const render = (task: Partial<Task>, runs: Run[] = []) => renderToStaticMarkup(
    <TaskDialog task={{ ...base, ...task }} tasks={[base]} columns={[build]} board={board} epics={[]} runs={runs} act={(p) => p} onClose={() => {}} />)
  const run = (o: Partial<Run>): Run => ({ id: 1, task_id: 10, column_id: 2, harness: 'claude', model: '', started_at: 't', ended_at: null, ok: null, summary: null, session_id: null, question: null, ...o } as Run)

  it('shows the buttons that matter: finish or run again when idle, stop when running', () => {
    const idle = header({})
    expect(idle).toContain('⇡ Open PR')
    expect(idle).toContain('↻ Run Build again')
    expect(idle).not.toContain('■ Stop')
    const running = header({ status: 'running' })
    expect(running).toContain('■ Stop')
    expect(running).toContain('Working in Build…')
    expect(running).not.toContain('⇡ Open PR')
    const waiting = [run({ question: 'Which color?' })]
    expect(header({ status: 'waiting' }, waiting)).toContain('Waiting for your answer below')
    expect(header({ status: 'waiting' }, waiting)).not.toContain('Which color?') // the question sits by the composer
    expect(header({ pr_url: 'https://x/pull/1', finished_at: 't' })).toContain('⇡ Update PR') // a PR can take new commits
  })

  it('does not offer finishing a card again once it is merged, published or finished', () => {
    for (const mode of ['merge', 'publish', 'notify'] as const) {
      for (const done of [{ merged_at: 't' }, { published_at: 't' }, { finished_at: 't' }]) {
        const html = renderToStaticMarkup(<TaskDialog task={{ ...base, ...done }} tasks={[base]} columns={[build]} board={{ ...board, finish_mode: mode }} epics={[]} act={(p) => p} onClose={() => {}} />)
        expect(html).not.toContain(finishButtonLabel({ ...board, finish_mode: mode }, base))
      }
    }
  })

  it('has tabs and no Save button (fields save on blur); a running card opens on Activity', () => {
    const idle = render({})
    for (const t of ['Overview', 'Activity', 'Artifacts', 'Changes']) expect(idle).toContain(`>${t}<`)
    expect(idle).not.toContain('>Save<')
    expect(idle).toMatch(/aria-selected="true"[^>]*>Overview/)
    expect(render({ status: 'running' })).toMatch(/aria-selected="true"[^>]*>Activity/)
  })

  it('puts the question and every message in one composer under the conversation', () => {
    const waiting = footer({ status: 'waiting' }, [run({ question: 'Which color?' })])
    expect(waiting).toContain('The agent asks')
    expect(waiting).toContain('Which color?')
    expect(waiting).toContain('>Answer<')
    const running = footer({ status: 'running' }, [run({})])
    expect(running).toContain('Steer session')
    expect(running).toContain('>Steer<')
    expect(footer({ pr_number: 7 } as Partial<Task>, [run({ ended_at: 't', ok: 1 })])).toContain('Ask a follow-up, request draft comments')
    expect(header({ pr_number: 7, pr_url: 'https://x/pull/7' } as Partial<Task>)).not.toContain('⇡ Update PR') // a review card's headline isn't pushing
    const never = footer({}) // no session yet: only a new one
    expect(never).toContain('>Start session<')
    expect(never).not.toContain('Continue session')
  })
})

describe('composerModes', () => {
  it('answers a question first, continues an existing session, and can always start a new one', () => {
    expect(composerModes('Which?', true)).toEqual(['answer', 'new'])
    expect(composerModes(null, true)).toEqual(['continue', 'new'])
    expect(composerModes(null, false)).toEqual(['new'])
  })
})

describe('closesPanel', () => {
  const el = (matches: string[] = []) => ({ closest: (sel: string) => (sel.split(', ').some((s) => matches.includes(s)) ? {} : null) }) as unknown as Element
  const panel = (inside: Element | null) => ({ contains: (n: Node | null) => n === inside })

  it('closes on a press outside the panel, but not inside it, on a card, or in a dialog on top', () => {
    const board = el()
    expect(closesPanel(board, panel(null))).toBe(true)
    const field = el()
    expect(closesPanel(field, panel(field))).toBe(false)
    expect(closesPanel(el(['[data-card]']), panel(null))).toBe(false) // switches to that card instead
    expect(closesPanel(el(['[aria-modal="true"]']), panel(null))).toBe(false)
    expect(closesPanel(null, panel(null))).toBe(false)
  })
})


describe('TaskDialog usage summaries', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', finish_mode: 'merge' }
  const column: Column = { id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger: null }
  const task: Task = {
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Usage task', description: '', branch: null,
    worktree_path: null, status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merged_at: null, merge_base: null, pr_url: null, published_at: null, finished_at: null, finish_error: null,
    archived_at: null, attention: null, failure_bounces: 0, pr_comment_drafts: null
  }
  const usage = (model: string, scope: 'ticket' | 'chat'): AnalyticsResult => {
    const totals = emptyAnalyticsRollup()
    totals.observations = 1
    totals.collectedObservations = 1
    totals.tokens.input = 10
    totals.tokenCoverage.input = { observations: 1, reportedZeros: 0, absent: 0 }
    totals.costCoverage = { priced: 1, partial: 0, unpriced: 0 }
    return {
      scope: { kind: scope, id: task.id },
      query: validateAnalyticsQuery({ groupBy: 'resolved_model' }),
      totals,
      activity: [],
      groups: [{
        groupBy: 'resolved_model', key: model, day: null, harness: null, resolvedModel: model, activity: null,
        ticketId: null, ticketTitle: null, epicId: null, epicTitle: null, prNumber: null, prUrl: null, totals
      }],
      preCollection: {
        observations: 0,
        reportedTokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
        reportedCharges: []
      }
    }
  }

  it('renders ticket usage in Overview and chat usage in Activity from supplied scoped results', () => {
    const html = renderToStaticMarkup(
      <TaskDialog
        task={task}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        runs={[]}
        ticketUsage={usage('ticket-model', 'ticket')}
        chatUsage={usage('chat-model', 'chat')}
        act={() => Promise.resolve()}
        onClose={() => {}}
      />
    )

    expect(html).toContain('Ticket usage')
    expect(html).toContain('Chat usage')
    expect(html).toContain('Usage filters')
    const ticketStart = html.indexOf('data-usage-scope="ticket"')
    const chatStart = html.indexOf('data-usage-scope="chat"')
    expect(ticketStart).toBeGreaterThanOrEqual(0)
    expect(chatStart).toBeGreaterThan(ticketStart)
    const ticketSection = html.slice(ticketStart, chatStart)
    const chatSection = html.slice(chatStart)
    expect(ticketSection).toContain('ticket-model')
    expect(ticketSection).not.toContain('chat-model')
    expect(chatSection).toContain('chat-model')
    expect(chatSection).not.toContain('ticket-model')
    expect(ticketSection).toContain('Includes PR-review usage')
    expect(chatSection).toContain('PR reviews are excluded')
  })
})
