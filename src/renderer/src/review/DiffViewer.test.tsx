// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PrCommentDraft, PrInlineComment } from '../../../shared/review/types'
import { DiffViewer } from './DiffViewer'
import { buildChangesEntries } from '../board/TaskDialog'
import { clickDom, flushDom, mountDom } from '../testDom'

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

const entries = buildChangesEntries(sampleDiff)

const comment = (overrides: Partial<PrInlineComment>): PrInlineComment => ({
  id: 1,
  path: 'src/app.ts',
  line: 3,
  original_line: 3,
  side: 'RIGHT',
  author: 'octocat',
  body: 'Please rename this.',
  ...overrides
})

const draft = (overrides: Partial<PrCommentDraft>): PrCommentDraft => ({
  id: 'd1',
  kind: 'inline',
  path: 'src/app.ts',
  line: 3,
  side: 'RIGHT',
  body: 'Local draft body.',
  status: 'approved',
  ...overrides
})

function render(
  props: Partial<Parameters<typeof DiffViewer>[0]> = {}
): string {
  return renderToStaticMarkup(
    <DiffViewer
      entries={entries}
      layout="unified"
      viewedFiles={new Set()}
      onToggleViewed={() => {}}
      {...props}
    />
  )
}

/** Index of the callout for `id`, so tests can tell which anchor area it rendered in. */
const indexOfComment = (html: string, id: number | string) => html.indexOf(`data-comment-id="${id}"`)
const indexOfDraft = (html: string, id: string) => html.indexOf(`data-draft-id="${id}"`)

describe('DiffViewer PR inline comments', () => {
  it('anchors a RIGHT GitHub comment to its added line in unified layout', () => {
    const html = render({ prInlineComments: [comment({ id: 101, line: 3, side: 'RIGHT' })] })

    expect(html).toContain('data-diff-anchor="line"')
    expect(html).not.toContain('data-diff-anchor="file"')
    expect(html).toContain('data-comment-id="101"')
    expect(html).toContain('data-side="RIGHT"')
    expect(html).toContain('data-line="3"')
    expect(html).toContain('@octocat')
    expect(html).toContain('Line 3 (RIGHT)')
    expect(html).toContain('Please rename this.')
  })

  it('anchors a LEFT GitHub comment to its deleted line and keeps it in the left split column', () => {
    const html = render({
      layout: 'split',
      prInlineComments: [comment({ id: 202, line: 2, side: 'LEFT', body: 'Why delete this?' })]
    })

    expect(html).toContain('data-diff-anchor="line"')
    expect(html).toContain('data-side="LEFT"')
    expect(html).toContain('Line 2 (LEFT)')
    expect(html).toContain('Why delete this?')

    const leftCell = html.indexOf('data-side="LEFT" colSpan="3"')
    const rightCell = html.indexOf('data-side="RIGHT" colSpan="3"')
    const anchored = indexOfComment(html, 202)
    expect(anchored).toBeGreaterThan(leftCell)
    expect(anchored).toBeLessThan(rightCell) // the old (left) column, not the new one
  })

  it('keeps a RIGHT split comment in the right column', () => {
    const html = render({
      layout: 'split',
      prInlineComments: [comment({ id: 203, line: 2, side: 'RIGHT' })]
    })

    const rightCell = html.indexOf('data-side="RIGHT" colSpan="3"')
    expect(indexOfComment(html, 203)).toBeGreaterThan(rightCell)
  })

  it('places LEFT and RIGHT comments on the same context line in their own split columns', () => {
    const html = render({
      layout: 'split',
      prInlineComments: [
        // `export { a, b }` is old line 3 and new line 4: one comment per side.
        comment({ id: 701, line: 3, side: 'LEFT', body: 'Old side note.' }),
        comment({ id: 702, line: 4, side: 'RIGHT', body: 'New side note.' })
      ]
    })

    const leftCell = html.indexOf('data-side="LEFT" colSpan="3"')
    const rightCell = html.indexOf('data-side="RIGHT" colSpan="3"')
    expect(indexOfComment(html, 701)).toBeGreaterThan(leftCell)
    expect(indexOfComment(html, 701)).toBeLessThan(rightCell)
    expect(indexOfComment(html, 702)).toBeGreaterThan(rightCell)
  })

  it('falls back to the file card for a comment outside the visible hunks', () => {
    const html = render({ prInlineComments: [comment({ id: 303, line: 999 })] })

    expect(html).toContain('data-diff-anchor="file"')
    expect(html).not.toContain('data-diff-anchor="line"')
    expect(indexOfComment(html, 303)).toBeGreaterThan(html.indexOf('data-diff-anchor="file"'))
  })

  it('anchors an outdated comment through original_line and marks it outdated', () => {
    const html = render({
      prInlineComments: [comment({ id: 404, line: null, original_line: 3, body: 'Outdated note.' })]
    })

    expect(html).toContain('data-diff-anchor="line"')
    expect(html).toContain('data-comment-id="404"')
    expect(html).toContain('data-outdated="true"')
    expect(html).toContain('Outdated')
    expect(html).not.toContain('data-diff-anchor="file"')
  })

  it('shows an unanchorable outdated comment in the file fallback rather than dropping it', () => {
    const html = render({
      prInlineComments: [comment({ id: 405, line: null, original_line: 999, body: 'Too old to place.' })]
    })

    expect(html).toContain('data-diff-anchor="file"')
    expect(html).toContain('data-comment-id="405"')
    expect(html).toContain('Too old to place.')
  })

  it('renders a comment-only file card for a path that is not in the local diff', () => {
    const html = render({
      prInlineComments: [
        comment({ id: 505, path: 'src/not-in-diff.ts', line: 5, original_line: 5, body: 'On another file.' })
      ]
    })

    expect(html).toContain('id="diff-file-src_not-in-diff_ts"')
    expect(html).toContain('data-file="src/not-in-diff.ts"')
    expect(indexOfComment(html, 505)).toBeGreaterThan(html.indexOf('data-file="src/not-in-diff.ts"'))
    // The diff's own cards still render.
    expect(html).toContain('id="diff-file-src_app_ts"')
  })

  it('offers View on GitHub for a GitHub comment when it has an html_url', () => {
    const html = render({
      prInlineComments: [comment({ id: 606, html_url: 'https://github.com/o/r/pull/1#discussion_r1' })],
      onOpenExternal: () => {}
    })
    expect(html).toContain('View on GitHub')
  })
})

describe('DiffViewer PR comment drafts', () => {
  it('anchors an inline draft to its diff line with its status badge and actions', () => {
    const approved = render({
      prDrafts: [draft({ id: 'approved-1', status: 'approved' })],
      onUpdatePrDraft: () => {},
      onPostPrDraft: () => {}
    })
    expect(approved).toContain('data-diff-anchor="line"')
    expect(approved).toContain('data-draft-status="approved"')
    expect(approved).toContain('Local draft body.')
    for (const action of ['Edit', 'Post', 'Discard']) expect(approved).toContain(`>${action}<`)

    const draftStatus = render({
      prDrafts: [draft({ id: 'draft-1', status: 'draft' })],
      onUpdatePrDraft: () => {}
    })
    expect(draftStatus).toContain('data-draft-status="draft"')
    expect(draftStatus).toContain('>Approve<')
    expect(draftStatus).toContain('>Discard<')
    expect(draftStatus).not.toContain('>Post<')

    const posted = render({
      prDrafts: [draft({ id: 'posted-1', status: 'posted', url: 'https://github.com/o/r/pull/1#c1' })],
      onOpenExternal: () => {}
    })
    expect(posted).toContain('data-draft-status="posted"')
    expect(posted).toContain('View on GitHub')
  })

  it('keeps an unanchorable inline draft in the file card fallback', () => {
    const html = render({
      prDrafts: [draft({ id: 'unanchored-1', line: 999 })],
      onUpdatePrDraft: () => {}
    })

    expect(html).toContain('data-diff-anchor="file"')
    expect(html).not.toContain('data-diff-anchor="line"')
    expect(indexOfDraft(html, 'unanchored-1')).toBeGreaterThan(html.indexOf('data-diff-anchor="file"'))
  })

  it('shows a draft with no line in the file fallback instead of dropping it', () => {
    const html = render({ prDrafts: [draft({ id: 'no-line-1', line: undefined })] })

    expect(html).toContain('data-diff-anchor="file"')
    expect(html).toContain('data-draft-id="no-line-1"')
  })

  it('omits discarded drafts from inline rendering', () => {
    const html = render({ prDrafts: [draft({ id: 'discarded-1', status: 'discarded' })] })

    expect(html).not.toContain('data-draft-id="discarded-1"')
    expect(html).not.toContain('data-diff-anchor="line"')
  })

  it('keeps a draft for another file in that file’s own card, not the app card', () => {
    const html = render({ prDrafts: [draft({ id: 'other-file-1', path: 'src/other.ts' })] })

    const appCardEnd = html.indexOf('</section>')
    expect(html.indexOf('data-draft-id="other-file-1"')).toBeGreaterThan(appCardEnd)
    expect(html).toContain('data-file="src/other.ts"')
  })

  it('puts a LEFT draft in the left split column', () => {
    const html = render({
      layout: 'split',
      prDrafts: [draft({ id: 'left-1', line: 2, side: 'LEFT' })]
    })

    const leftCell = html.indexOf('data-side="LEFT" colSpan="3"')
    const rightCell = html.indexOf('data-side="RIGHT" colSpan="3"')
    const anchored = indexOfDraft(html, 'left-1')
    expect(anchored).toBeGreaterThan(leftCell)
    expect(anchored).toBeLessThan(rightCell)
  })
})

describe('DiffViewer go-to-file navigation', () => {
  let scrollIntoView: ReturnType<typeof vi.fn>
  let mounted: Awaited<ReturnType<typeof mountDom>> | null = null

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
    delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
  })

  it('offers Go to file on an inline draft callout and emits its location', async () => {
    const onGoToFile = vi.fn()
    mounted = await mountDom(
      <DiffViewer
        entries={entries}
        layout="unified"
        viewedFiles={new Set()}
        onToggleViewed={() => {}}
        prDrafts={[draft({ id: 'go-1', path: 'src/app.ts', line: 3, side: 'RIGHT' })]}
        onGoToFile={onGoToFile}
      />
    )

    const button = mounted.container.querySelector('[data-diff-callout="pr-draft"] [data-go-to-file]')
    expect(button?.textContent).toBe('Go to file')
    await clickDom(button!)

    expect(onGoToFile).toHaveBeenCalledWith({ path: 'src/app.ts', line: 3, side: 'RIGHT' })
  })

  it('defaults a side-less draft location to RIGHT', async () => {
    const onGoToFile = vi.fn()
    mounted = await mountDom(
      <DiffViewer
        entries={entries}
        layout="unified"
        viewedFiles={new Set()}
        onToggleViewed={() => {}}
        prDrafts={[draft({ id: 'go-leftless', side: undefined, path: 'src/app.ts', line: 3 })]}
        onGoToFile={onGoToFile}
      />
    )

    await clickDom(mounted.container.querySelector('[data-diff-callout="pr-draft"] [data-go-to-file]')!)
    expect(onGoToFile).toHaveBeenCalledWith({ path: 'src/app.ts', line: 3, side: 'RIGHT' })
  })

  for (const layout of ['unified', 'split'] as const) {
    it(`expands a collapsed card, scrolls to and highlights the target line in ${layout} layout`, async () => {
      const collapsed = entries.map((entry) => ({ ...entry, defaultCollapsed: true }))
      mounted = await mountDom(
        <DiffViewer
          entries={collapsed}
          layout={layout}
          viewedFiles={new Set()}
          onToggleViewed={() => {}}
          navigationTarget={{ path: 'src/app.ts', line: 3, side: 'RIGHT', requestId: 1 }}
        />
      )

      const card = mounted.container.querySelector('#diff-file-src_app_ts')
      expect(card?.querySelector('[aria-label="Collapse src/app.ts"]')).toBeTruthy() // expanded
      expect(card?.querySelector('[aria-label="Expand src/app.ts"]')).toBeNull()

      const target = card?.querySelector('[data-diff-new-line="3"]')
      expect(target?.getAttribute('data-nav-highlight')).toBe('true')
      await flushDom()
      expect(scrollIntoView).toHaveBeenCalled()
      expect(scrollIntoView.mock.contexts.at(-1)).toBe(target)
    })
  }

  it('highlights a LEFT navigation target on its deleted line', async () => {
    mounted = await mountDom(
      <DiffViewer
        entries={entries}
        layout="unified"
        viewedFiles={new Set()}
        onToggleViewed={() => {}}
        navigationTarget={{ path: 'src/app.ts', line: 2, side: 'LEFT', requestId: 7 }}
      />
    )

    const target = mounted.container.querySelector('[data-diff-old-line="2"]')
    expect(target?.getAttribute('data-nav-highlight')).toBe('true')
  })
})
