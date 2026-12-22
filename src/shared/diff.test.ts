import { describe, expect, it } from 'vitest'
import {
  anchorComments,
  diffLines,
  inlineDiffSpans,
  parseUnifiedDiff,
  resolveStepFileView,
  toSplitRows
} from './diff'
import type { ReviewGuideComment, ReviewGuideStep } from './reviewGuide'

const SAMPLE_DIFF = `diff --git a/src/auth.ts b/src/auth.ts
index 1111111..2222222 100644
--- a/src/auth.ts
+++ b/src/auth.ts
@@ -1,5 +1,6 @@
 import { hash } from './crypto'
+import { rateLimit } from './limiter'
 
 export function verifyPin(pin: string) {
-  return hash(pin) === 'abc'
+  return rateLimit(() => hash(pin) === 'abc')
 }
@@ -40,4 +41,5 @@ export function resetPin() {
   const ok = true
+  console.log('reset')
   return ok
 }
\\ No newline at end of file
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
index 0000000..3333333
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+export const added = 1
+export const second = 2
diff --git a/src/old.ts b/src/old.ts
deleted file mode 100644
index 4444444..0000000
--- a/src/old.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-const obsolete = true
-export default obsolete
diff --git a/src/before.ts b/src/after.ts
similarity index 90%
rename from src/before.ts
rename to src/after.ts
index 5555555..6666666 100644
--- a/src/before.ts
+++ b/src/after.ts
@@ -1 +1 @@
-export const v = 1
+export const v = 2
diff --git a/assets/logo.png b/assets/logo.png
index 7777777..8888888 100644
Binary files a/assets/logo.png and b/assets/logo.png differ

New untracked files:
scratch.txt
… (diff truncated)`

describe('parseUnifiedDiff', () => {
  it('parses modified, added, deleted, renamed, and binary files while stripping git.ts footers', () => {
    const files = parseUnifiedDiff(SAMPLE_DIFF)
    expect(files).toHaveLength(5)

    const [mod, added, deleted, renamed, binary] = files
    expect(mod).toMatchObject({
      path: 'src/auth.ts',
      status: 'modified',
      binary: false,
      additions: 3,
      deletions: 1
    })
    expect(mod.hunks).toHaveLength(2)
    expect(mod.hunks[0].lines.map((l) => [l.kind, l.oldLine, l.newLine])).toEqual([
      ['context', 1, 1],
      ['add', null, 2],
      ['context', 2, 3],
      ['context', 3, 4],
      ['del', 4, null],
      ['add', null, 5],
      ['context', 5, 6]
    ])
    expect(mod.hunks[1].lines.at(-1)?.noNewline).toBe(true)

    expect(added).toMatchObject({ path: 'src/new.ts', status: 'added', additions: 2, deletions: 0 })
    expect(deleted).toMatchObject({ path: 'src/old.ts', status: 'deleted', additions: 0, deletions: 2 })
    expect(renamed).toMatchObject({
      oldPath: 'src/before.ts',
      newPath: 'src/after.ts',
      path: 'src/after.ts',
      status: 'renamed',
      additions: 1,
      deletions: 1
    })
    expect(binary).toMatchObject({ path: 'assets/logo.png', binary: true, hunks: [] })
  })

  it('returns empty array on (no changes), (no branch yet), or untracked-only output', () => {
    expect(parseUnifiedDiff('')).toEqual([])
    expect(parseUnifiedDiff('(no changes)')).toEqual([])
    expect(parseUnifiedDiff('(no branch yet)')).toEqual([])
    expect(parseUnifiedDiff('\nNew untracked files:\nfoo.ts\n')).toEqual([])
  })
})

describe('toSplitRows & inlineDiffSpans', () => {
  it('pairs consecutive del/add runs and computes intra-line changed spans', () => {
    const [mod] = parseUnifiedDiff(SAMPLE_DIFF)
    const rows = toSplitRows(mod.hunks[0].lines)

    // 1 context, 1 pure add, 2 context, 1 paired del+add, 1 context = 6 rows
    expect(rows).toHaveLength(6)
    expect(rows[0].left).toBe(rows[0].right) // shared context
    expect(rows[1].left).toBeNull()
    expect(rows[1].right?.kind).toBe('add')

    const paired = rows[4]
    expect(paired.left?.content).toBe("  return hash(pin) === 'abc'")
    expect(paired.right?.content).toBe("  return rateLimit(() => hash(pin) === 'abc')")
    expect(paired.rightSpans?.some((s) => s.changed && s.text.includes('rateLimit'))).toBe(true)
    expect(paired.leftSpans?.some((s) => !s.changed && s.text.includes('return'))).toBe(true)
  })

  it('highlights indentation changes cleanly', () => {
    const spans = inlineDiffSpans('  const a = 1', '    const a = 1')
    expect(spans.left[0]).toEqual({ text: '  ', changed: true })
    expect(spans.right[0]).toEqual({ text: '    ', changed: true })
    expect(spans.right[1]).toEqual({ text: 'const a = 1', changed: false })
  })
})

describe('resolveStepFileView & anchorComments', () => {
  it('filters to overlapping step hunks (plus commented hunks) and reports hiddenHunkCount', () => {
    const [authDiff] = parseUnifiedDiff(SAMPLE_DIFF)
    const step: ReviewGuideStep = {
      id: 's1',
      title: 'Verify PIN rate limit',
      description: 'Focuses on hunk 1',
      files: ['src/auth.ts'],
      hunks: [{ file: 'src/auth.ts', startLine: 4, endLine: 5 }],
      comments: []
    }

    const view = resolveStepFileView(authDiff, step)
    expect(view.visibleHunks).toHaveLength(1)
    expect(view.hiddenHunkCount).toBe(1)
    expect(view.defaultCollapsed).toBe(false)

    // Both the deleted line at new-pos 5 and added line 5 inside [4, 5] are highlighted
    const highlightedContents = authDiff.hunks[0].lines
      .filter((l) => view.highlightedLines.has(l))
      .map((l) => l.content)
    expect(highlightedContents).toEqual([
      'export function verifyPin(pin: string) {',
      "  return hash(pin) === 'abc'",
      "  return rateLimit(() => hash(pin) === 'abc')"
    ])
  })

  it('keeps a non-hunk-referenced test file expanded when step has hunks, and collapses files on checklist steps', () => {
    const [, addedDiff] = parseUnifiedDiff(SAMPLE_DIFF)

    const stepWithOtherHunks: ReviewGuideStep = {
      id: 's1',
      title: 'Code + test',
      description: '',
      files: ['src/auth.ts', 'src/new.ts'],
      hunks: [{ file: 'src/auth.ts', startLine: 1, endLine: 5 }],
      comments: []
    }
    const testView = resolveStepFileView(addedDiff, stepWithOtherHunks)
    expect(testView.visibleHunks).toHaveLength(1)
    expect(testView.defaultCollapsed).toBe(false)

    const checklistStep: ReviewGuideStep = {
      id: 's2',
      title: 'Manual QA',
      description: 'Run manual test',
      files: ['src/new.ts'],
      hunks: [],
      comments: []
    }
    const checklistView = resolveStepFileView(addedDiff, checklistStep)
    expect(checklistView.defaultCollapsed).toBe(true)
  })

  it('anchors comments by newLine, falls back to oldLine, and collects unanchored comments', () => {
    const [authDiff, , deletedDiff] = parseUnifiedDiff(SAMPLE_DIFF)
    const comments: ReviewGuideComment[] = [
      { id: 'c-new', file: 'src/auth.ts', line: 5, severity: 'warning', body: 'New line 5 warning' },
      { id: 'c-out', file: 'src/auth.ts', line: 999, severity: 'info', body: 'Outside diff context' }
    ]

    const anchored = anchorComments(authDiff.hunks, comments)
    expect(anchored.byLine.size).toBe(1)
    const [targetLine, attached] = [...anchored.byLine.entries()][0]
    expect(targetLine.newLine).toBe(5)
    expect(attached.map((c) => c.id)).toEqual(['c-new'])
    expect(anchored.unanchored.map((c) => c.id)).toEqual(['c-out'])

    // Deleted file has only oldLine numbers
    const delComments: ReviewGuideComment[] = [
      { id: 'c-old', file: 'src/old.ts', line: 2, severity: 'error', body: 'Deleted export' }
    ]
    const delAnchored = anchorComments(deletedDiff.hunks, delComments)
    expect(delAnchored.byLine.size).toBe(1)
    expect([...delAnchored.byLine.keys()][0].oldLine).toBe(2)
    expect(delAnchored.unanchored).toEqual([])
  })
})

describe('diffLines', () => {
  it('returns all unchanged lines for identical strings and empty for two empty strings', () => {
    expect(diffLines('', '')).toEqual([])
    expect(diffLines('alpha\nbeta', 'alpha\nbeta')).toEqual([
      { kind: 'unchanged', text: 'alpha' },
      { kind: 'unchanged', text: 'beta' },
    ])
  })

  it('handles empty to non-empty and non-empty to empty', () => {
    expect(diffLines('', 'line 1\nline 2')).toEqual([
      { kind: 'added', text: 'line 1' },
      { kind: 'added', text: 'line 2' },
    ])
    expect(diffLines('line 1\nline 2', '')).toEqual([
      { kind: 'removed', text: 'line 1' },
      { kind: 'removed', text: 'line 2' },
    ])
  })

  it('detects added, removed, and changed lines in order', () => {
    const a = 'one\ntwo\nthree\nfour'
    const b = 'one\nTWO\nthree\nfive\nfour'
    expect(diffLines(a, b)).toEqual([
      { kind: 'unchanged', text: 'one' },
      { kind: 'removed', text: 'two' },
      { kind: 'added', text: 'TWO' },
      { kind: 'unchanged', text: 'three' },
      { kind: 'added', text: 'five' },
      { kind: 'unchanged', text: 'four' },
    ])
  })

  it('diffs Mermaid blocks as raw text lines', () => {
    const a = [
      '# Architecture',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[Client] --> B[Server]',
      '```',
    ].join('\n')
    const b = [
      '# Architecture',
      '',
      '```mermaid',
      'flowchart LR',
      '  A[Client] --> C[Gateway]',
      '  C --> B[Server]',
      '```',
    ].join('\n')
    expect(diffLines(a, b)).toEqual([
      { kind: 'unchanged', text: '# Architecture' },
      { kind: 'unchanged', text: '' },
      { kind: 'unchanged', text: '```mermaid' },
      { kind: 'unchanged', text: 'flowchart LR' },
      { kind: 'removed', text: '  A[Client] --> B[Server]' },
      { kind: 'added', text: '  A[Client] --> C[Gateway]' },
      { kind: 'added', text: '  C --> B[Server]' },
      { kind: 'unchanged', text: '```' },
    ])
  })

  it('handles repeated lines and trailing newlines deterministically', () => {
    expect(diffLines('x\ny\nx', 'x\nx')).toEqual([
      { kind: 'unchanged', text: 'x' },
      { kind: 'removed', text: 'y' },
      { kind: 'unchanged', text: 'x' },
    ])
    expect(diffLines('a', 'a\n')).toEqual([
      { kind: 'unchanged', text: 'a' },
      { kind: 'added', text: '' },
    ])
  })
})
