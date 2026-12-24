// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { PrCommentDraft } from '../../../shared/review/types'
import { PrCommentDraftsPanel } from './PrCommentDraftsPanel'
import { clickDom, mountDom } from '../ui/testDom'

const inlineDraft: PrCommentDraft = {
  id: 'inline-1',
  kind: 'inline',
  path: 'src/app.ts',
  line: 3,
  side: 'RIGHT',
  body: 'Keep this short.',
  status: 'approved'
}

const generalDraft: PrCommentDraft = {
  id: 'general-1',
  kind: 'general',
  body: 'Overall looks good.',
  status: 'approved'
}

function render(drafts: PrCommentDraft[], onGoToFile?: (location: { path: string; line: number; side: 'LEFT' | 'RIGHT' }) => void) {
  return renderToStaticMarkup(
    <PrCommentDraftsPanel
      taskId={10}
      prNumber={7}
      prUrl="https://github.com/o/r/pull/7"
      drafts={drafts}
      act={(p) => p}
      onGoToFile={onGoToFile}
    />
  )
}

describe('PrCommentDraftsPanel Go to file', () => {
  let mounted: Awaited<ReturnType<typeof mountDom>> | null = null

  afterEach(async () => {
    if (mounted) await mounted.unmount()
    mounted = null
  })

  it('renders Go to file for inline drafts only', () => {
    const html = render([inlineDraft, generalDraft], () => {})

    expect(html.match(/data-go-to-file=""/g)).toHaveLength(1)
    expect(html).toContain('Go to file')
  })

  it('omits Go to file when no navigation handler is supplied', () => {
    expect(render([inlineDraft])).not.toContain('data-go-to-file')
  })

  it('omits Go to file for inline drafts without a usable line', () => {
    const html = render([{ ...inlineDraft, line: undefined }], () => {})
    expect(html).not.toContain('data-go-to-file')
  })

  it('emits the draft path, line and side on click', async () => {
    const onGoToFile = vi.fn()
    mounted = await mountDom(
      <PrCommentDraftsPanel taskId={10} prNumber={7} drafts={[inlineDraft, generalDraft]} act={(p) => p} onGoToFile={onGoToFile} />
    )

    const button = mounted.container.querySelector('[data-pr-comment-drafts-panel] [data-go-to-file]')
    expect(button?.textContent).toBe('Go to file')
    await clickDom(button!)
    expect(onGoToFile).toHaveBeenCalledWith({ path: 'src/app.ts', line: 3, side: 'RIGHT' })
  })

  it('defaults a side-less inline draft to RIGHT', async () => {
    const onGoToFile = vi.fn()
    mounted = await mountDom(
      <PrCommentDraftsPanel
        taskId={10}
        prNumber={7}
        drafts={[{ ...inlineDraft, line: 9, side: undefined }]}
        act={(p) => p}
        onGoToFile={onGoToFile}
      />
    )

    await clickDom(mounted.container.querySelector('[data-pr-comment-drafts-panel] [data-go-to-file]')!)
    expect(onGoToFile).toHaveBeenCalledWith({ path: 'src/app.ts', line: 9, side: 'RIGHT' })
  })
})
