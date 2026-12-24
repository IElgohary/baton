import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Artifact } from '../../../shared/execution/types'
import type { Board, Column, Task } from '../../../shared/board/types'
import { ReviewGuideViewer } from './ReviewGuideViewer'
import { detectLanguage, ensureLanguageLoaded, highlightBlockSync, mergeTokensAndSpans } from './highlight'

const board: Board = {
  id: 1,
  name: 'Mobile App',
  repo_path: '/repo',
  base_branch: 'main',
  finish_mode: 'pr',
  verification_required: 0,
  verification_checks: []
}

const column: Column = {
  id: 4,
  board_id: 1,
  name: 'Review',
  position: 3,
  is_done: 0,
  finish_on_enter: 0,
  trigger: null,
  verify: null
}

const task: Task = {
  id: 66,
  board_id: 1,
  number: 66,
  epic_id: null,
  column_id: 4,
  position: 0,
  title: 'Implement Forgot PIN flow',
  description: 'Allow users to reset PIN via OTP.',
  branch: 'baton/66-forgot-pin',
  worktree_path: '/repo/.worktrees/66',
  status: 'succeeded',
  artifacts: 1,
  blocked_by: [],
  blocked: false,
  resolved: true,
  auto_start: 0,
  merged_at: null,
  merge_base: null,
  pr_url: null,
  published_at: null,
  finished_at: null,
  harness: null,
  model: null,
  finish_error: null,
  archived_at: null,
  attention: null,
  failure_bounces: 0,
  blocker: null,
  pr_number: null,
  pr_comment_drafts: []
}

const sampleGuideJson = JSON.stringify({
  summary: 'Adds **Forgot PIN** navigation and OTP reset cubit.',
  steps: [
    {
      id: 'step-1',
      title: 'Step 1: PIN cubit & OTP check',
      description: 'Validates OTP code before clearing key material.',
      files: ['lib/pin_cubit.dart'],
      hunks: [{ file: 'lib/pin_cubit.dart', startLine: 2, endLine: 5 }],
      comments: [
        {
          id: 'c-warn',
          author: 'claude',
          file: 'lib/pin_cubit.dart',
          line: 4,
          severity: 'warning',
          body: 'Handle storage failure when clearing old key.'
        },
        {
          id: 'c-unanchored',
          file: 'lib/pin_cubit.dart',
          line: 120,
          severity: 'info',
          body: 'Consider extracting retry constants.'
        }
      ]
    },
    {
      id: 'step-2',
      title: 'Step 2: Manual device QA',
      description: 'Verify biometric prompt on physical device.',
      files: ['lib/pin_cubit.dart'],
      hunks: [],
      comments: []
    }
  ]
})

const sampleArtifacts: Artifact[] = [
  {
    id: 1,
    task_id: 66,
    run_id: 5,
    column_id: 4,
    name: 'review-guide.json',
    content: sampleGuideJson,
    updated_at: '2026-11-30 13:00:00'
  }
]

const sampleDiff = `diff --git a/lib/pin_cubit.dart b/lib/pin_cubit.dart
index 1111111..2222222 100644
--- a/lib/pin_cubit.dart
+++ b/lib/pin_cubit.dart
@@ -1,4 +1,5 @@
 class PinCubit {
-  Future<void> reset() async {
+  Future<void> reset(String otp) async {
+    await clearKey();
   }
 }
@@ -30,3 +31,4 @@ class PinState {
   final bool locked;
+  final bool resetting;
 }
diff --git a/test/pin_cubit_test.dart b/test/pin_cubit_test.dart
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/test/pin_cubit_test.dart
@@ -0,0 +1,2 @@
+void main() {
+}`

const noopAct = () => Promise.resolve(undefined)

describe('ReviewGuideViewer', () => {
  it('renders Guided step walkthrough, summary, hunk filtering, and inline + unanchored comments in Unified mode', () => {
    const html = renderToStaticMarkup(
      <ReviewGuideViewer
        task={task}
        board={board}
        columns={[column]}
        act={noopAct}
        initialArtifacts={sampleArtifacts}
        initialDiff={sampleDiff}
        initialMode="guided"
        initialLayout="unified"
        initialStepIndex={0}
        onBack={() => {}}
        onClose={() => {}}
      />
    )

    expect(html).toContain('← Back to card')
    expect(html).toContain('baton/66-forgot-pin → main')
    expect(html).toContain('0 / 2 steps')
    expect(html).toContain('Walkthrough Steps (2)')
    expect(html).toContain('Changed Files (2)')
    expect(html).toContain('Step 1: PIN cubit &amp; OTP check')
    expect(html).toContain('Show 1 other hunk')
    expect(html).toContain('Handle storage failure when clearing old key.')
    expect(html).toContain('@claude')
    expect(html).toContain('Consider extracting retry constants.')
    expect(html).toContain('await clearKey();')
    expect(html).toContain('Mark reviewed &amp; Next step →')
  })

  it('renders side-by-side Split diff mode with inline callouts', () => {
    const html = renderToStaticMarkup(
      <ReviewGuideViewer
        task={task}
        board={board}
        columns={[column]}
        act={noopAct}
        initialArtifacts={sampleArtifacts}
        initialDiff={sampleDiff}
        initialMode="guided"
        initialLayout="split"
        initialStepIndex={0}
        onClose={() => {}}
      />
    )

    expect(html).toContain('<colgroup>')
    expect(html).toContain('Future&lt;void&gt; reset() async {')
    expect(html).toContain('Future&lt;void&gt; reset(<span class="rounded-[2px] bg-emerald-300/50 dark:bg-emerald-500/30">String otp</span>) async {')
    expect(html).toContain('Handle storage failure when clearing old key.')
  })

  it('renders checklist banner and collapses referenced files by default on empty-hunk steps', () => {
    const html = renderToStaticMarkup(
      <ReviewGuideViewer
        task={task}
        board={board}
        columns={[column]}
        act={noopAct}
        initialArtifacts={sampleArtifacts}
        initialDiff={sampleDiff}
        initialMode="guided"
        initialStepIndex={1}
        onClose={() => {}}
      />
    )

    expect(html).toContain('Step 2: Manual device QA')
    expect(html).toContain('Manual verification / checklist step')
    expect(html).toContain('aria-label="Expand lib/pin_cubit.dart"')
    expect(html).not.toContain('await clearKey();') // collapsed by default
  })

  it('renders all changed files in All changes mode', () => {
    const html = renderToStaticMarkup(
      <ReviewGuideViewer
        task={task}
        board={board}
        columns={[column]}
        act={noopAct}
        initialArtifacts={sampleArtifacts}
        initialDiff={sampleDiff}
        initialMode="all"
        onClose={() => {}}
      />
    )

    expect(html).toContain('pin_cubit.dart')
    expect(html).toContain('pin_cubit_test.dart')
    expect(html).toContain('void main() {')
  })

  it('renders PR comment controls, inline add buttons, and anchored PR comment drafts for PR cards', () => {
    const prTask: Task = {
      ...task,
      pr_number: 42,
      pr_url: 'https://github.com/o/r/pull/42',
      pr_comment_drafts: [
        {
          id: 'd1',
          kind: 'inline',
          path: 'lib/pin_cubit.dart',
          line: 3,
          side: 'RIGHT',
          body: 'Consider adding an assertion here.',
          status: 'approved'
        }
      ]
    }
    const html = renderToStaticMarkup(
      <ReviewGuideViewer
        task={prTask}
        board={board}
        columns={[column]}
        act={noopAct}
        initialArtifacts={sampleArtifacts}
        initialDiff={sampleDiff}
        initialMode="guided"
        initialLayout="unified"
        initialStepIndex={0}
        onClose={() => {}}
      />
    )

    expect(html).toContain('+ PR comment')
    expect(html).toContain('Finalize review (1)')
    expect(html).toContain('Add PR comment on lib/pin_cubit.dart line 3')
    expect(html).toContain('PR Comment')
    expect(html).toContain('Consider adding an assertion here.')
  })
})

describe('highlight CSP-safe Shiki JS engine', () => {
  it('detects common extensions and tokenizes code with dual light/dark variables', async () => {
    expect(detectLanguage('lib/features/pin_cubit.dart')).toBe('dart')
    expect(detectLanguage('src/renderer/ReviewGuideViewer.tsx')).toBe('tsx')
    expect(detectLanguage('Dockerfile.prod')).toBe('dockerfile')
    expect(detectLanguage('README')).toBeNull()

    await ensureLanguageLoaded('typescript')
    const tokens = highlightBlockSync('typescript', ['const answer = 42'])
    expect(tokens).not.toBeNull()
    expect(tokens![0].length).toBeGreaterThan(1)
    expect(tokens![0][0].light).toMatch(/^#[0-9a-f]{6}$/i)
    expect(tokens![0][0].dark).toMatch(/^#[0-9a-f]{6}$/i)

    const merged = mergeTokensAndSpans(tokens![0], 'const answer = 42', [
      { text: 'const ', changed: false },
      { text: 'answer', changed: true },
      { text: ' = 42', changed: false }
    ])
    expect(merged.map((m) => m.text).join('')).toBe('const answer = 42')
    expect(merged.find((m) => m.text === 'answer')?.changed).toBe(true)
  })
})
