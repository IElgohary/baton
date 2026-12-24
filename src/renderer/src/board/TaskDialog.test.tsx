// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { ArtifactView } from '../execution/ArtifactView'
import { FinishPanel } from '../delivery/FinishPanel'
import { finishButtonLabel } from '../delivery/finish-rules'
import { ChangesTab } from '../review/ChangesTab'
import { buildChangesEntries } from '../review/changes'
import { shouldLoadPrDetails } from './task-panel'
import { TaskDialog } from './TaskDialog'
import { ensureLanguageLoaded } from '../review/highlight'
import type { DiffLayout } from '../review/diff-layout'
import type { AddPrCommentInput, PrCommentDraft, PrDetails, PrInlineComment } from '../../../shared/review/types'
import type { Artifact, Run } from '../../../shared/execution/types'
import type { Attachment } from '../../../shared/attachments/types'
import type { Board, Column, Task } from '../../../shared/board/types'
import type { TaskVerification, TaskVerificationOverride, VerificationCheck, VerificationOverride, VerificationRun } from '../../../shared/verification/types'
import { clickDom, flushDom, mountDom, typeInto } from '../ui/testDom'

describe('TaskDialog Copy path button', () => {
  const dummyBoard: Board = {
    id: 1,
    name: 'Test Board',
    repo_path: '/path/to/repo',
    base_branch: 'main',
    finish_mode: 'merge',
    verification_required: 0,
    verification_checks: [],
  }

  const dummyColumn: Column = {
    id: 2,
    board_id: 1,
    name: 'In Progress',
    position: 1,
    is_done: 0,
    finish_on_enter: 0,
    trigger: null,
    verify: null,
  }

  const taskWithPath: Task = {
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

  const dummyAct = () => Promise.resolve(undefined)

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
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', finish_mode: 'pr', verification_required: 0, verification_checks: [] }
  const build: Column = { id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0,
    trigger: { harness: 'claude', model: '', permission: 'full', prompt: 'go', onSuccess: null, onFailure: null }, verify: null }
  const base: Task = {
    pr_number: null,
    harness: null,
    model: null,
    failure_bounces: 0,
    blocker: null,
    pr_comment_drafts: null,
    id: 10, board_id: 1, number: 10, epic_id: null, column_id: 2, position: 0, title: 'Panel task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merged_at: null, merge_base: null, pr_url: null, published_at: null, finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  /** The header (title, status, primary action), before the tabs. */
  const header = (task: Partial<Task>, runs: Run[] = []) => render(task, runs).split('role="tablist"')[0]
  /** The composer pinned under the conversation. */
  const footer = (task: Partial<Task>, runs: Run[] = []) => render(task, runs).split('<footer')[1]
  const render = (task: Partial<Task>, runs: Run[] = []) => renderToStaticMarkup(
    <TaskDialog task={{ ...base, ...task }} tasks={[base]} columns={[build]} board={board} epics={[]} runs={runs} act={(p) => p} onClose={() => {}} />)
  const run = (o: Partial<Run>): Run => ({ id: 1, task_id: 10, column_id: 2, harness: 'claude', model: '', started_at: 't', ended_at: null, ok: null, summary: null, session_id: null, question: null, fanout_group_id: null, runner_index: null, runner_label: null, ...o } as Run)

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

  it('makes Resume primary for a blocked card and suppresses generic run again/finish actions', () => {
    const blocker = {
      check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'abcdef123456',
      exit_code: 7, verification_run_id: 3, output_ref: 'verify-3', evidence: 'connection refused: service is stopped',
      suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 2, notified: true
    }
    const html = render({ status: 'blocked', attention: 'blocked', blocker })
    expect(html).toContain('Environment blocked')
    expect(html).toContain('Docker')
    expect(html).toContain('connection refused: service is stopped')
    expect(html).toContain('Start Docker, then Resume.')
    expect(html).toContain('data-task-blocker="docker"')
    expect(html).toContain('>Resume<')
    expect(html).toContain('Resume reruns preflight')
    expect(html).not.toContain('↻ Run Build again')
    expect(html).not.toContain('⇡ Open PR')
  })

  it('does not offer finishing a card again once it is merged, published or finished', () => {
    for (const mode of ['merge', 'publish', 'notify'] as const) {
      for (const done of [{ merged_at: 't' }, { published_at: 't' }, { finished_at: 't' }]) {
        const html = renderToStaticMarkup(<TaskDialog task={{ ...base, ...done, worktree_path: null }} tasks={[base]} columns={[build]} board={{ ...board, finish_mode: mode }} epics={[]} act={(p) => p} onClose={() => {}} />)
        expect(html).not.toContain(finishButtonLabel({ ...board, finish_mode: mode }, base))
      }
    }
  })

  it('shows its board-local number in the header and edits the branch only before one exists', () => {
    const withBranch = header({})
    expect(withBranch).toContain('#10')
    expect(withBranch).toContain('title="B #10"')
    expect(withBranch).toContain('<code')
    expect(render({})).not.toContain('aria-label="Branch"')

    const noBranch = render({ branch: null })
    expect(noBranch).toContain('aria-label="Branch"')
    expect(noBranch).toContain('Named from the title if empty')
    expect(header({ branch: null })).not.toContain('<code>baton/10-x</code>')
  })

  it('has tabs and no Save button (fields save on blur); a running card opens on Activity', () => {
    const idle = render({})
    for (const t of ['Overview', 'Activity', 'Artifacts', 'Changes']) expect(idle).toContain(`>${t}<`)
    expect(idle).not.toContain('>Save<')
    expect(idle).toMatch(/aria-selected="true"[^>]*>Overview/)
    expect(render({ status: 'running' })).toMatch(/aria-selected="true"[^>]*>Activity/)
  })

  it('shows fan-out runner sessions separately and labels the runner that asks', () => {
    const runs = [
      run({ id: 2, runner_index: 0, runner_label: 'Runner 1 — Claude · opus', question: 'Which color?' }),
      run({ id: 1, runner_index: 1, runner_label: 'Runner 2 — pi · default model', ended_at: 't', ok: 1, summary: 'security ok' })
    ]
    const html = render({ status: 'waiting' }, runs)
    expect(html.match(/data-runner-label/g)).toHaveLength(2)
    expect(html).toContain('Runner 1 — Claude · opus')
    expect(html).toContain('Runner 2 — pi · default model')
    expect(html).toContain('security ok') // each run keeps its own result/transcript
    const foot = footer({ status: 'waiting' }, runs)
    expect(foot).toContain('Runner 1 — Claude · opus asks')
    expect(foot).toContain('Which color?')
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
    expect(header({ pr_number: 7 } as Partial<Task>)).toContain('Generate review guide') // also after "Start session"
    expect(header({ pr_number: 7 } as Partial<Task>, [run({ ended_at: 't', ok: 1 })])).toContain('Generate review guide')
    expect(header({})).not.toContain('review guide') // only PR cards
    const never = footer({}) // no session yet: only a new one
    expect(never).toContain('>Start session<')
    expect(never).not.toContain('Continue session')
    expect(never).toContain('Attach file')
  })

  it('renders task attachments in Overview', () => {
    const atts: Attachment[] = [
      { id: 1, task_id: 1, epic_id: null, scope: 'task', name: 'mockup.png', mime_type: 'image/png', size: 2048, created_at: '2026-01-01' },
      { id: 2, task_id: 1, epic_id: null, scope: 'task', name: 'spec.pdf', mime_type: 'application/pdf', size: 4096, created_at: '2026-01-01' }
    ]
    const html = renderToStaticMarkup(
      <TaskDialog task={base} tasks={[base]} columns={[build]} board={board} epics={[]} attachments={atts} act={(p) => p} onClose={() => {}} />
    )
    expect(html).toContain('Attachments (2)')
    expect(html).toContain('mockup.png')
    expect(html).toContain('spec.pdf')
    expect(html).toContain('Attach photo or doc')
  })
})

describe('TaskDialog Changes tab', () => {
  const board: Board = {
    verification_required: 0,
    verification_checks: [], id: 1, name: 'B', repo_path: '/r', base_branch: 'main', finish_mode: 'pr' }
  const column: Column = {
    verify: null, id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger: null }
  const task: Task = {
    number: 1,
    pr_number: null,
    harness: null,
    model: null,
    failure_bounces: 0,
    blocker: null,
    pr_comment_drafts: null,
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Changes task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merged_at: null, merge_base: null, pr_url: null, published_at: null, finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  const sampleDiff = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
+const c = 4
 export { a, b }
diff --git a/README.md b/README.md
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/README.md
@@ -0,0 +1,2 @@
+# Baton
+Run it.`

  it('shows PR Description and Conversation sections for PR-linked cards only', () => {
    const renderTask = (overrides: Partial<Task>) => renderToStaticMarkup(
      <TaskDialog
        task={{ ...task, ...overrides }}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        act={(p) => p}
        onClose={() => {}}
      />
    )

    const prHtml = renderTask({ pr_number: 42, pr_url: 'https://github.com/o/r/pull/42' })
    expect(prHtml).toContain('>Description</summary>')
    expect(prHtml).toContain('>Conversation</summary>')

    const plainHtml = renderTask({})
    expect(plainHtml).not.toContain('>Description</summary>')
    expect(plainHtml).not.toContain('>Conversation</summary>')
    expect(plainHtml).toContain('>Description</span>') // the card's own editable description stays
  })

  it('fetches PR details only when the Changes tab is open on a PR-linked card', () => {
    expect(shouldLoadPrDetails('changes', 42)).toBe(true)
    expect(shouldLoadPrDetails('changes', null)).toBe(false)
    expect(shouldLoadPrDetails('overview', 42)).toBe(false)
    expect(shouldLoadPrDetails('activity', 42)).toBe(false)
  })

  it('keeps FinishPanel and the parsed diff in the TaskDialog Changes tab', () => {
    const html = renderToStaticMarkup(
      <TaskDialog
        task={task}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        initialDiff={sampleDiff}
        initialDiffLayout="unified"
        act={(p) => p}
        onClose={() => {}}
      />
    )
    expect(html).toContain('Finish')
    expect(html.match(/>Finish</g)).toHaveLength(1)
    expect(html).toContain('src/app.ts')
    expect(html).toContain('Viewed')
    expect(html).toContain('Unified')
    expect(html).toContain('Split')
  })

  it('anchors GitHub review comments passed to the Changes diff', () => {
    const inlineComment: PrInlineComment = {
      id: 9001,
      path: 'src/app.ts',
      line: 3,
      original_line: 3,
      side: 'RIGHT',
      author: 'octocat',
      body: 'This line needs a guard.',
      html_url: 'https://github.com/o/r/pull/42#discussion_r9001'
    }
    const html = renderToStaticMarkup(
      <ChangesTab
        task={{ ...task, pr_number: 42 }}
        board={board}
        busy={false}
        act={(p) => p}
        diff={{ status: 'loaded', rawDiff: sampleDiff }}
        layout="unified"
        onLayoutChange={() => {}}
        viewedFiles={new Set()}
        onToggleViewed={() => {}}
        onRetry={() => {}}
        prInlineComments={[inlineComment]}
      />
    )

    expect(html).toContain('data-comment-id="9001"')
    expect(html).toContain('data-diff-anchor="line"')
    expect(html).toContain('data-line="3"')
    expect(html).toContain('data-side="RIGHT"')
    expect(html).toContain('@octocat')
    expect(html).toContain('This line needs a guard.')
  })

  it('renders loaded PR inline comments and non-discarded inline drafts with their actions in the TaskDialog diff', () => {
    const details: PrDetails = {
      title: 'PR',
      body: '',
      comments: [],
      reviews: [],
      inlineComments: [
        {
          id: 9002,
          path: 'src/app.ts',
          line: 2,
          original_line: 2,
          side: 'LEFT',
          author: 'reviewer',
          body: 'Why remove this?'
        }
      ]
    }
    const drafts: PrCommentDraft[] = [
      { id: 'approved-1', kind: 'inline', path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'Keep this short.', status: 'approved' },
      { id: 'discarded-1', kind: 'inline', path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'Never mind.', status: 'discarded' }
    ]
    const html = renderToStaticMarkup(
      <TaskDialog
        task={{ ...task, pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', pr_comment_drafts: drafts }}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        initialDiff={sampleDiff}
        initialDiffLayout="unified"
        initialPrDetails={{ status: 'loaded', details }}
        act={(p) => p}
        onClose={() => {}}
      />
    )

    expect(html).toContain('data-comment-id="9002"')
    expect(html).toContain('Why remove this?')
    expect(html).toContain('data-draft-id="approved-1"')
    expect(html).toContain('data-draft-status="approved"')
    expect(html).toContain('Keep this short.')
    for (const action of ['Edit', 'Post', 'Discard']) expect(html).toContain(`>${action}<`)
    expect(html).not.toContain('data-draft-id="discarded-1"')
  })
})

describe('TaskDialog verification', () => {
  const check: VerificationCheck = {
    id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: {}, required: true, timeoutSeconds: 60
  }
  const board: Board = {
    id: 1, name: 'B', repo_path: '/r', base_branch: 'main', finish_mode: 'merge',
    verification_required: 1, verification_checks: [check]
  }
  const build: Column = {
    id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0,
    trigger: { harness: 'claude', model: '', permission: 'full', prompt: 'go', onSuccess: null, onFailure: null }, verify: null
  }
  const task: Task = {
    number: 1,
    pr_number: null,
    harness: null,
    model: null,
    failure_bounces: 0,
    blocker: null,
    pr_comment_drafts: null,
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Verified task', description: '',
    branch: 'baton/10-verified', worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [],
    blocked: false, resolved: false, auto_start: 0, merged_at: null, merge_base: null, pr_url: null,
    published_at: null, finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  const run = (patch: Partial<VerificationRun> = {}): VerificationRun => ({
    id: 1, board_id: 1, task_id: 10, check_id: 'unit', commit_sha: 'sha-a', cmd: 'npm', args: ['test', '--run'], cwd: '/wt/10/src',
    worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '2026-01-01T00:00:00.000Z',
    ended_at: '2026-01-01T00:00:01.000Z', output_ref: 'verify-1', ...patch
  })
  const snapshot = (patch: Partial<TaskVerification> = {}): TaskVerification => ({
    taskId: 10, boardId: 1, currentSha: 'sha-a', isDirty: false,
    checks: [{ check, run: run(), outcome: 'passed', stale: false, override: null, override_applies: false }],
    override: null, override_applies: false, ...patch
  })
  const override: TaskVerificationOverride = {
    id: 3, task_id: 10, actor: 'Islam', reason: 'Reviewed manually', commit_sha: 'sha-a',
    created_at: '2026-01-01T00:05:00.000Z', invalidated_at: null
  }
  const act = <T,>(p: Promise<T>) => p

  it('shows verification in both the Overview and the Changes/Finish areas', () => {
    const html = renderToStaticMarkup(
      <TaskDialog task={task} tasks={[task]} columns={[build]} board={board} epics={[]} runs={[]} act={act} onClose={() => {}} />
    )
    expect(html.match(/data-verification-panel="10"/g)).toHaveLength(2)
    expect(html).toContain('Verification before finishing')
    expect(html).toContain('Run verification')
  })

  it('blocks finishing for failed, environment-blocked, not-run and stale required checks', () => {
    const cases: [Partial<TaskVerification>, string][] = [
      [{ checks: [{ check, run: run({ outcome: 'failed', exit_code: 1 }), outcome: 'failed', stale: false, override: null, override_applies: false }] }, 'Failed'],
      [{ checks: [{ check, run: run({ outcome: 'environment_blocked', exit_code: null }), outcome: 'environment_blocked', stale: false, override: null, override_applies: false }] }, 'Environment-blocked'],
      [{ checks: [{ check, run: null, outcome: 'not_run', stale: false, override: null, override_applies: false }] }, 'Not run'],
      [{ currentSha: 'sha-b', checks: [{ check, run: run({ commit_sha: 'sha-a' }), outcome: 'passed', stale: true, override: null, override_applies: false }] }, 'Stale']
    ]
    for (const [patch, reason] of cases) {
      const html = renderToStaticMarkup(
        <FinishPanel task={task} board={board} busy={false} act={act} verification={snapshot(patch)} />
      )
      expect(html).toContain('Required verification has not passed')
      expect(html).toContain(reason)
      expect(html).toMatch(/<button class="btn-primary" disabled=""/)
    }
  })

  it('allows a manual finish with current passing checks or a current override, but not with a stale override', () => {
    const passing = renderToStaticMarkup(<FinishPanel task={task} board={board} busy={false} act={act} verification={snapshot()} />)
    expect(passing).toContain('⇡ Merge into main')
    expect(passing).not.toMatch(/<button class="btn-primary" disabled=""/)
    expect(passing).not.toContain('Required verification has not passed')

    const failed = { check, run: run({ outcome: 'failed', exit_code: 1 }), outcome: 'failed' as const, stale: false, override: override as unknown as VerificationOverride, override_applies: true }
    const overridden = renderToStaticMarkup(
      <FinishPanel task={task} board={board} busy={false} act={act} verification={snapshot({ checks: [failed], override, override_applies: true })} />
    )
    expect(overridden).not.toMatch(/<button class="btn-primary" disabled=""/)
    expect(overridden).not.toContain('Required verification has not passed')

    const stale = renderToStaticMarkup(
      <FinishPanel task={task} board={board} busy={false} act={act}
        verification={snapshot({ currentSha: 'sha-b', checks: [{ ...failed, stale: true }], override, override_applies: false })} />
    )
    expect(stale).toContain('override is stale')
    expect(stale).toMatch(/<button class="btn-primary" disabled=""/)
  })

  it('leaves finish controls unchanged on a board without an active verification gate', () => {
    const html = renderToStaticMarkup(
      <FinishPanel task={task} board={{ ...board, verification_required: 0 }} busy={false} act={act} verification={null} />
    )
    expect(html).not.toMatch(/<button class="btn-primary" disabled=""/)
    expect(html).not.toContain('Required verification')
  })
})

describe('TaskDialog inline PR comment composer and go-to-file navigation', () => {
  const board: Board = {
    verification_required: 0,
    verification_checks: [], id: 1, name: 'B', repo_path: '/r', base_branch: 'main', finish_mode: 'pr' }
  const column: Column = {
    verify: null, id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger: null }
  const task: Task = {
    number: 1,
    harness: null,
    model: null,
    failure_bounces: 0,
    blocker: null,
    pr_comment_drafts: null,
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Inline PR task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merged_at: null, merge_base: null, pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', published_at: null,
    finished_at: null, finish_error: null, archived_at: null, attention: null
  }
  const sampleDiff = `diff --git a/src/app.ts b/src/app.ts
index 1111111..2222222 100644
--- a/src/app.ts
+++ b/src/app.ts
@@ -1,3 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
+const c = 4
 export { a, b }`
  const details: PrDetails = { title: 'PR', body: '', comments: [], reviews: [], inlineComments: [] }

  type InvokeHandler = (channel: string, ...args: unknown[]) => Promise<unknown>
  let mounted: Awaited<ReturnType<typeof mountDom>> | null = null
  let scrollIntoView: ReturnType<typeof vi.fn>

  const installApi = (handler: InvokeHandler) => {
    window.api = { invoke: vi.fn(handler), on: () => () => {} }
  }

  const dialog = (overrides: Partial<Task> = {}) => (
    <TaskDialog
      task={{ ...task, ...overrides }}
      tasks={[task]}
      columns={[column]}
      board={board}
      epics={[]}
      initialDiff={sampleDiff}
      initialDiffLayout="unified"
      act={(p) => p}
      onClose={() => {}}
    />
  )

  const changesTab = (taskOverrides: Partial<Task>) => renderToStaticMarkup(
    <ChangesTab
      task={{ ...task, ...taskOverrides }}
      board={board}
      busy={false}
      act={(p) => p}
      diff={{ status: 'loaded', rawDiff: sampleDiff }}
      layout="unified"
      onLayoutChange={() => {}}
      viewedFiles={new Set()}
      onToggleViewed={() => {}}
      onRetry={() => {}}
    />
  )

  beforeEach(() => {
    scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true
    })
  })

  afterEach(async () => {
    if (mounted) await mounted.unmount()
    mounted = null
    delete (window as { api?: unknown }).api
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('offers the per-line + composer on PR-linked cards only', () => {
    const prHtml = changesTab({})
    expect(prHtml).toContain('aria-label="Add PR comment on src/app.ts line 3"')

    const plainHtml = changesTab({ pr_number: null, pr_url: null })
    expect(plainHtml).not.toContain('aria-label="Add PR comment')
  })

  it('submits an approved inline draft with the selected file, line, side and body, then anchors it inline', async () => {
    let captured: AddPrCommentInput | null = null
    installApi(async (channel, ...args) => {
      if (channel === 'addPrCommentDraft') {
        captured = args[1] as AddPrCommentInput
        return { id: 'draft-new', ...captured }
      }
      if (channel === 'getChanges') return sampleDiff
      if (channel === 'getPrDetails') return details
      return []
    })

    mounted = await mountDom(dialog())
    const tabs = [...mounted.container.querySelectorAll('[role="tab"]')]
    await clickDom(tabs.find((t) => t.textContent?.startsWith('Changes'))!)
    await flushDom()

    const addButton = mounted.container.querySelector('[aria-label="Add PR comment on src/app.ts line 3"]')
    expect(addButton).not.toBeNull()
    await clickDom(addButton!)

    const textarea = mounted.container.querySelector('textarea[placeholder="Write an inline PR review comment…"]')
    expect(textarea).not.toBeNull()
    await typeInto(textarea as HTMLTextAreaElement, 'Needs a guard.')

    const submit = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent === 'Add comment')
    expect(submit).toBeDefined()
    await clickDom(submit!)
    await flushDom()

    expect(window.api.invoke).toHaveBeenCalledWith('addPrCommentDraft', task.id, {
      kind: 'inline',
      path: 'src/app.ts',
      line: 3,
      side: 'RIGHT',
      body: 'Needs a guard.',
      status: 'approved'
    })
    expect(captured).toEqual({
      kind: 'inline',
      path: 'src/app.ts',
      line: 3,
      side: 'RIGHT',
      body: 'Needs a guard.',
      status: 'approved'
    })

    // The refreshed card data carries the saved draft; it should render on the line that was composed on.
    const newDraft: PrCommentDraft = {
      id: 'draft-new', kind: 'inline', path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'Needs a guard.', status: 'approved'
    }
    await mounted.rerender(dialog({ pr_comment_drafts: [newDraft] }))
    await flushDom()

    const callout = mounted.container.querySelector('[data-draft-id="draft-new"]')
    expect(callout).not.toBeNull()
    expect(callout!.textContent).toContain('Needs a guard.')
    expect(callout!.closest('[data-diff-anchor="file"]')).toBeNull()
    const anchorRow = callout!.closest('tr')
    expect(anchorRow?.previousElementSibling?.getAttribute('data-diff-new-line')).toBe('3')
  })

  it('goes to file from the Changes drafts panel: expands, scrolls to and highlights the line', async () => {
    installApi(async (channel) => {
      if (channel === 'getChanges') return sampleDiff
      if (channel === 'getPrDetails') return details
      return []
    })
    const existing: PrCommentDraft = {
      id: 'nav-1', kind: 'inline', path: 'src/app.ts', line: 3, side: 'RIGHT', body: 'Look here.', status: 'approved'
    }

    mounted = await mountDom(dialog({ pr_comment_drafts: [existing] }))
    const { container } = mounted

    // Drafts panel lives in the Changes tab, not Overview.
    const panels = [...container.querySelectorAll('[role="tabpanel"]')]
    const overviewPanel = panels[0]
    const changesPanel = panels[panels.length - 1]
    expect(overviewPanel.querySelector('[data-pr-comment-drafts-panel]')).toBeNull()
    expect(changesPanel.querySelector('[data-pr-comment-drafts-panel]')).not.toBeNull()

    const panelButton = changesPanel.querySelector('[data-pr-comment-drafts-panel] [data-go-to-file]')
    expect(panelButton).not.toBeNull()

    // Collapse the card first so navigation has to expand it again.
    await clickDom(container.querySelector('[aria-label="Collapse src/app.ts"]')!)
    expect(container.querySelector('[aria-label="Expand src/app.ts"]')).not.toBeNull()

    await clickDom(panelButton!)
    await flushDom()
    await flushDom()

    const changes = [...container.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.startsWith('Changes'))
    expect(changes?.getAttribute('aria-selected')).toBe('true')

    const card = container.querySelector('#diff-file-src_app_ts')
    expect(card?.querySelector('[aria-label="Expand src/app.ts"]')).toBeNull() // expanded
    const target = card?.querySelector('[data-diff-new-line="3"]')
    expect(target?.getAttribute('data-nav-highlight')).toBe('true')
    expect(scrollIntoView).toHaveBeenCalled()
  })

  it('places the Review Guide banner and PR Comment Drafts / Finalize review section in Changes, not Overview', async () => {
    const guideArtifact: Artifact = {
      id: 1,
      task_id: task.id,
      run_id: 2,
      column_id: column.id,
      name: 'review-guide.json',
      content: JSON.stringify({
        summary: 'Guided review.',
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            description: 'Check it',
            files: ['src/app.ts'],
            hunks: [{ file: 'src/app.ts', startLine: 1, endLine: 4 }],
            comments: []
          }
        ]
      }),
      updated_at: '2026-12-03 12:00:00'
    }
    installApi(async (channel) => (channel === 'listArtifacts' ? [guideArtifact] : []))

    mounted = await mountDom(
      <TaskDialog
        task={task}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        artifacts={[guideArtifact]}
        initialDiff={sampleDiff}
        initialDiffLayout="unified"
        act={(p) => p}
        onOpenReviewGuide={() => {}}
        onClose={() => {}}
      />
    )
    const panels = [...mounted.container.querySelectorAll('[role="tabpanel"]')]
    const overviewPanel = panels[0]
    const changesPanel = panels[panels.length - 1]

    expect(overviewPanel.textContent).not.toContain('Finalize review')
    expect(overviewPanel.textContent).not.toContain('Open Review Guide')
    expect(changesPanel.textContent).toContain('Finalize review')
    expect(changesPanel.textContent).toContain('Open Review Guide')
  })

  it('generates a review guide from the Changes tab and switches to an Open Review Guide button', async () => {
    const generatedArtifact: Artifact = {
      id: 2,
      task_id: task.id,
      run_id: 3,
      column_id: column.id,
      name: 'review-guide.json',
      content: JSON.stringify({
        summary: 'Generated walkthrough.',
        steps: [
          {
            id: 's1',
            title: 'Step 1',
            description: 'Check it',
            files: ['src/app.ts'],
            hunks: [{ file: 'src/app.ts', startLine: 1, endLine: 4 }],
            comments: []
          }
        ]
      }),
      updated_at: '2026-12-03 12:10:00'
    }
    let artifactsState: Artifact[] = []
    installApi(async (channel) => {
      if (channel === 'startReviewGuide') {
        artifactsState = [generatedArtifact]
        return { taskId: task.id, artifactName: generatedArtifact.name }
      }
      if (channel === 'listArtifacts') return artifactsState
      if (channel === 'getChanges') return sampleDiff
      if (channel === 'getPrDetails') return details
      return []
    })

    const onOpenReviewGuide = vi.fn()
    const harnesses = [
      { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '', models: [] }
    ]

    mounted = await mountDom(
      <TaskDialog
        task={task}
        tasks={[task]}
        columns={[column]}
        board={board}
        epics={[]}
        harnesses={harnesses}
        initialDiff={sampleDiff}
        initialDiffLayout="unified"
        act={(p) => p}
        onOpenReviewGuide={onOpenReviewGuide}
        onClose={() => {}}
      />
    )
    const { container } = mounted
    const changesTabBtn = [...container.querySelectorAll('[role="tab"]')].find((t) => t.textContent?.startsWith('Changes'))!
    await clickDom(changesTabBtn)
    await flushDom()

    const generateBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Generate review guide')
    expect(generateBtn).toBeDefined()
    await clickDom(generateBtn!)
    await flushDom()
    await flushDom()

    expect(window.api.invoke).toHaveBeenCalledWith('startReviewGuide', board.id, task.pr_number, { harness: 'claude', model: '' })

    const openBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Open Review Guide')
    expect(openBtn).toBeDefined()
    expect([...container.querySelectorAll('button')].some((b) => b.textContent === 'Regenerate')).toBe(true)

    await clickDom(openBtn!)
    expect(onOpenReviewGuide).toHaveBeenCalledWith('review-guide.json')
  })
})
