import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { Artifact, Run } from '../../../shared/execution/types'
import type { Board, Column, Task } from '../../../shared/board/types'
import type { SearchResult } from '../../../shared/search/types'
import { SearchModal, flattenSearchSelections, renderSnippet } from './SearchModal'
import { TaskDialog } from '../board/TaskDialog'

describe('SearchModal helpers and rendering', () => {
  const sampleResults: SearchResult[] = [
    {
      kind: 'task',
      taskId: 12,
      boardId: 1,
      boardName: 'Baton',
      columnId: 3,
      columnName: 'Build',
      epicTitle: 'Search',
      epicColor: '#6366f1',
      title: 'Add FTS5 trigram search',
      titleSnippet: 'Add FTS5 \u0001trigram\u0002 search',
      status: 'running',
      prNumber: 45,
      archived: false,
      hits: [
        { kind: 'description', snippet: 'Index conversations with \u0001trigram\u0002' },
        { kind: 'session', runId: 88, columnName: 'Plan', harness: 'claude', snippet: 'Verified \u0001trigram\u0002 in node:sqlite' },
        { kind: 'artifact', artifactName: 'plan.md', artifactNameSnippet: null, snippet: 'Step 1: \u0001trigram\u0002 schema' }
      ],
      moreHits: 2
    },
    {
      kind: 'epic',
      epicId: 4,
      boardId: 1,
      boardName: 'Baton',
      title: 'Fast Search Epic',
      titleSnippet: 'Fast \u0001Search\u0002 Epic',
      color: '#10b981',
      snippet: 'Global palette'
    }
  ]

  it('renders sentinel highlights as <mark> elements and escapes untrusted HTML as text', () => {
    const html = renderToStaticMarkup(<div>{renderSnippet('Safe <script>alert(1)</script> \u0001match\u0002')}</div>)
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(html).toContain('<mark')
    expect(html).toContain('match</mark>')
  })

  it('flattens grouped results into deep-link navigation targets in top-to-bottom order', () => {
    const flat = flattenSearchSelections(sampleResults)
    expect(flat.map((f) => f.target)).toEqual([
      { kind: 'task', boardId: 1, taskId: 12, tab: 'overview' },
      { kind: 'task', boardId: 1, taskId: 12, tab: 'overview' },
      { kind: 'task', boardId: 1, taskId: 12, tab: 'activity', runId: 88 },
      { kind: 'task', boardId: 1, taskId: 12, tab: 'artifacts', artifactName: 'plan.md' },
      { kind: 'epic', boardId: 1, epicId: 4 }
    ])
  })

  it('renders grouped ticket hits, sub-hits, +N overflow count, and epic hits', () => {
    const html = renderToStaticMarkup(
      <SearchModal
        boardId={1}
        boardName="Baton"
        initialQuery="trigram"
        initialResults={sampleResults}
        onOpenTask={() => {}}
        onOpenEpic={() => {}}
        onClose={() => {}}
      />
    )
    expect(html).toContain('Board: Baton')
    expect(html).toContain('All boards')
    expect(html).toContain('Include archived')
    expect(html).toContain('PR #45')
    expect(html).toContain('💬 Session')
    expect(html).toContain('plan.md')
    expect(html).toContain('+2 more matches on this ticket')
    expect(html).toContain('Fast ')
  })

  it('deep-links TaskDialog into the targeted session run or artifact', () => {
    const board: Board = {
      id: 1, name: 'Baton', repo_path: '/repo', base_branch: 'main', finish_mode: 'merge',
      verification_required: 0, verification_checks: []
    }
    const columns: Column[] = [
      { id: 1, board_id: 1, name: 'Plan', position: 0, is_done: 0, finish_on_enter: 0, trigger: null, verify: null },
      { id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger: null, verify: null }
    ]
    const task: Task = {
      id: 12, number: 3, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Search card', description: '',
      branch: null, worktree_path: null, status: 'idle', artifacts: 2, blocked_by: [], blocked: false, resolved: false,
      auto_start: 0, merged_at: null, merge_base: null, pr_url: null, pr_number: null, published_at: null,
      finished_at: null, harness: null, model: null, finish_error: null, archived_at: '2026-12-13T00:00:00Z',
      attention: null, failure_bounces: 0, blocker: null, pr_comment_drafts: null
    }
    const runs: Run[] = [
      {
        id: 90, task_id: 12, column_id: 2, harness: 'claude', model: '', session_id: 's2',
        started_at: '2026-12-13', ended_at: '2026-12-13', ok: 1, summary: 'Latest run', question: null,
        worktree: null, branch: null, head_sha: null, fanout_group_id: null, runner_index: null, runner_label: null
      },
      {
        id: 88, task_id: 12, column_id: 1, harness: 'claude', model: '', session_id: 's1',
        started_at: '2026-12-12', ended_at: '2026-12-12', ok: 1, summary: 'Older matched run', question: null,
        worktree: null, branch: null, head_sha: null, fanout_group_id: null, runner_index: null, runner_label: null
      }
    ]
    const artifacts: Artifact[] = [
      { id: 1, task_id: 12, run_id: 88, column_id: 1, name: 'plan.md', content: 'The plan', updated_at: '2026-12-12' }
    ]

    const sessionHtml = renderToStaticMarkup(
      <TaskDialog
        task={task}
        board={board}
        tasks={[task]}
        columns={columns}
        epics={[]}
        runs={runs}
        artifacts={artifacts}
        initialTab="activity"
        focusRunId={88}
        act={() => Promise.resolve(undefined)}
        onClose={() => {}}
      />
    )
    expect(sessionHtml).toContain('Archived')
    expect(sessionHtml).toContain('Older matched run')
    expect(sessionHtml).toContain('ring-indigo-400/50')

    const artifactHtml = renderToStaticMarkup(
      <TaskDialog
        task={task}
        board={board}
        tasks={[task]}
        columns={columns}
        epics={[]}
        runs={runs}
        artifacts={artifacts}
        initialTab="artifacts"
        focusArtifactName="plan.md"
        act={() => Promise.resolve(undefined)}
        onClose={() => {}}
      />
    )
    expect(artifactHtml).toContain('The plan')
  })
})
