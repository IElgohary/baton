// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { TaskDialog } from '../board/TaskDialog'
import { shouldLoadPrDetails } from '../board/task-panel'
import type { PrDetails, PrCommentDraft, PrInlineComment } from '../../../shared/review/types'
import { describe, expect, it } from 'vitest'
import type { Board, Column, Task } from '../../../shared/board/types'
import { ChangesTab } from './ChangesTab'
import { buildChangesEntries } from './changes'
import type { DiffState } from './changes'
import type { DiffLayout } from './diff-layout'
import { ensureLanguageLoaded } from './highlight'

describe('TaskDialog Changes tab', () => {
  const board: Board = { id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 0, verification_checks: [] }
  const column: Column = {
    verify: null,  id: 2, board_id: 1, name: 'Build', position: 1, is_done: 0, finish_on_enter: 0, trigger: null }
  const task: Task = {
    pr_number: null, harness: null, model: null, blocker: null, pr_comment_drafts: null, failure_bounces: 0, number: 10,
    id: 10, board_id: 1, epic_id: null, column_id: 2, position: 0, title: 'Changes task', description: 'd', branch: 'baton/10-x',
    worktree_path: '/wt/10', status: 'idle', artifacts: 0, blocked_by: [], blocked: false, resolved: false, auto_start: 0,
    merge_base: null, pr_url: null, finished_at: null, finish_error: null, archived_at: null, attention: null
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
  const renderChanges = (diff: DiffState, opts: { layout?: DiffLayout; viewed?: Set<string> } = {}) =>
    renderToStaticMarkup(
      <ChangesTab
        task={task}
        board={board}
        busy={false}
        act={(p) => p}
        diff={diff}
        layout={opts.layout ?? 'unified'}
        onLayoutChange={() => {}}
        viewedFiles={opts.viewed ?? new Set()}
        onToggleViewed={() => {}}
        onRetry={() => {}}
      />
    )

  it('renders a loading state before the diff arrives', () => {
    const html = renderChanges({ status: 'loading' })
    expect(html).toContain('Loading changes…')
    expect(html).not.toContain('No changes found')
  })

  it('renders an error state with its detail and a retry action', () => {
    const html = renderChanges({ status: 'error', message: 'git diff exited with status 128' })
    expect(html).toContain('Could not load changes')
    expect(html).toContain('git diff exited with status 128')
    expect(html).toContain('>Retry<')
  })

  it('renders an explicit empty state only for a loaded empty diff', () => {
    const html = renderChanges({ status: 'loaded', rawDiff: '' })
    expect(html).toContain('No changes found for this task.')
    expect(html).not.toContain('Loading changes')
  })

  it('parses the raw diff into per-file cards with status, counts, and viewed checkboxes', () => {
    const entries = buildChangesEntries(sampleDiff)
    expect(entries.map((e) => e.file)).toEqual(['src/app.ts', 'README.md'])
    expect(entries[0].visibleHunks).toBe(entries[0].fileDiff?.hunks)
    expect(entries[1].fileDiff?.status).toBe('added')

    const html = renderChanges({ status: 'loaded', rawDiff: sampleDiff })
    expect(html).toContain('src/app.ts')
    expect(html).toContain('README.md')
    expect(html).toContain('title="Modified"')
    expect(html).toContain('title="Added"')
    expect(html).toContain('+2')
    expect(html).toContain('-1')
    expect(html).toContain('Viewed')
    expect(html).toContain('aria-label="Collapse src/app.ts"')
    expect(html).toContain('aria-label="Collapse README.md"')
  })

  it('renders unified and split layouts with the expected structure', () => {
    const unified = renderChanges({ status: 'loaded', rawDiff: sampleDiff }, { layout: 'unified' })
    expect(unified).toContain('aria-label="Diff layout"')
    expect(unified).toContain('@@ -1,3 +1,4 @@')
    expect(unified).not.toContain('<colgroup>')

    const split = renderChanges({ status: 'loaded', rawDiff: sampleDiff }, { layout: 'split' })
    expect(split).toContain('<colgroup>')
    expect(split).toContain('@@ -1,3 +1,4 @@')
  })

  it('shows already-viewed files as checked', () => {
    const html = renderChanges(
      { status: 'loaded', rawDiff: sampleDiff },
      { viewed: new Set(['src/app.ts']) }
    )
    expect(html).toMatch(/id="diff-file-src_app_ts"[\s\S]*?<input type="checkbox" class="accent-indigo-600" checked=""\/>Viewed/)
  })

  it('uses DiffViewer syntax highlighting once the language is loaded', async () => {
    await ensureLanguageLoaded('typescript')
    const html = renderChanges({ status: 'loaded', rawDiff: sampleDiff })
    expect(html).toContain('shiki-token')
    expect(html).toMatch(/--shiki-light/)
  })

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
