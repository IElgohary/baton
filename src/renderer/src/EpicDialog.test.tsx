// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Breakdown, DraftTask, Epic, PushEvent } from '../../shared/types'
import type { Act } from './api'
import { EpicDialog } from './EpicDialog'
import { flushDom, mountDom, typeInto } from './testDom'

const baseEpic: Epic = {
  id: 7,
  board_id: 1,
  title: 'Search',
  description: '',
  color: '#6366f1',
  worktree_path: null,
  draft: null,
  attention: null,
}

const dummyAct: Act = async (p) => { await p; return undefined }
const passAct: Act = (p) => p

let mounted: Awaited<ReturnType<typeof mountDom>> | undefined
afterEach(async () => {
  await mounted?.unmount()
  mounted = undefined
  vi.restoreAllMocks()
})

describe('EpicDialog combined worktree', () => {
  it('shows the combined worktree path and actions when the epic has one', () => {
    const html = renderToStaticMarkup(
      <EpicDialog
        epic={{ ...baseEpic, worktree_path: '/tmp/worktrees/1/epic-7-combined' }}
        columns={[]}
        harnesses={[]}
        act={dummyAct}
        onClose={() => {}}
      />
    )
    expect(html).toContain('Combined worktree')
    expect(html).toContain('/tmp/worktrees/1/epic-7-combined')
    expect(html).toContain('Open worktree')
    expect(html).toContain('Remove worktree')
  })

  it('hides the combined worktree section when there is none', () => {
    const html = renderToStaticMarkup(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={dummyAct} onClose={() => {}} />
    )
    expect(html).not.toContain('Combined worktree')
  })
})

describe('EpicDialog proposed tasks scrolling', () => {
  const sampleDraft: DraftTask[] = [
    { title: 'Add schema', description: 'Line 1\nLine 2\nLine 3\nLine 4\nLine 5', blockedBy: [] },
    { title: 'Wire IPC', description: 'Expose breakdown handlers\nand cover edge cases', blockedBy: [0] },
  ]

  it('prevents nested textarea scroll traps in proposed tasks and constrains modal height', async () => {
    window.api = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
        if (channel === 'listEpicAttachments') return []
        return undefined
      }),
      on: () => () => {},
    }

    mounted = await mountDom(
      <EpicDialog
        epic={{ ...baseEpic, description: 'Long epic spec', draft: sampleDraft }}
        columns={[]}
        harnesses={[]}
        act={passAct}
        onClose={() => {}}
      />
    )
    await flushDom()

    const dialog = mounted.container.querySelector('[role="dialog"]')!
    expect(dialog.className).toContain('max-h-[calc(100dvh-3rem)]')
    expect(dialog.className).toContain('overflow-hidden')

    const epicTextarea = mounted.container.querySelector('textarea')!
    expect(epicTextarea.className).toContain('overflow-y-hidden')
    expect(epicTextarea.className).toContain('focus:overflow-y-auto')

    const draftTextareas = [...mounted.container.querySelectorAll('[data-proposed-tasks] textarea')] as HTMLTextAreaElement[]
    expect(draftTextareas).toHaveLength(2)
    for (const ta of draftTextareas) {
      expect(ta.classList.contains('field-sizing-content')).toBe(true)
      expect(ta.classList.contains('overflow-hidden')).toBe(true)
      expect(ta.classList.contains('h-16')).toBe(false)
      expect(ta.classList.contains('min-h-16')).toBe(true)
    }
  })

  it('auto-sizes proposed task textareas via scrollHeight fallback when CSS field-sizing is unavailable', async () => {
    vi.stubGlobal('CSS', { supports: () => false })
    const scrollHeightSpy = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockReturnValue(148)
    window.api = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
        if (channel === 'listEpicAttachments') return []
        return undefined
      }),
      on: () => () => {},
    }

    mounted = await mountDom(
      <EpicDialog
        epic={{ ...baseEpic, draft: [sampleDraft[0]] }}
        columns={[]}
        harnesses={[]}
        act={passAct}
        onClose={() => {}}
      />
    )
    await flushDom()

    const ta = mounted.container.querySelector('[data-proposed-tasks] textarea') as HTMLTextAreaElement
    expect(ta.style.height).toBe('148px')

    scrollHeightSpy.mockReturnValue(210)
    await typeInto(ta, 'Expanded multi-line task description')
    await flushDom()
    expect(ta.style.height).toBe('210px')
  })

  it('scrolls proposed tasks into view once a running breakdown finishes delivering a draft', async () => {
    let breakdown: Breakdown = { running: true, events: [{ kind: 'info', text: 'running' }], error: null, question: null }
    const listeners = new Set<(e: PushEvent) => void>()
    window.api = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'getBreakdown') return breakdown
        if (channel === 'listEpicAttachments') return []
        return undefined
      }),
      on: (cb) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    }

    const scrollSpy = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollSpy

    mounted = await mountDom(
      <EpicDialog
        epic={{ ...baseEpic, description: 'Epic description', draft: null }}
        columns={[]}
        harnesses={[]}
        act={passAct}
        onClose={() => {}}
      />
    )
    await flushDom()
    expect(scrollSpy).not.toHaveBeenCalled()

    // Draft arrives via board overview refresh slightly before getBreakdown flips running -> false
    await mounted.rerender(
      <EpicDialog
        epic={{ ...baseEpic, description: 'Epic description', draft: sampleDraft }}
        columns={[]}
        harnesses={[]}
        act={passAct}
        onClose={() => {}}
      />
    )
    await flushDom()
    expect(scrollSpy).not.toHaveBeenCalled()

    // Breakdown finishes; Session details collapse and Proposed tasks reveals cleanly
    breakdown = { running: false, events: [{ kind: 'info', text: 'done' }], error: null, question: null }
    for (const cb of listeners) cb({ type: 'changed' })
    await flushDom()

    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })

    // Editing a proposed task does not re-trigger scrollIntoView
    const ta = mounted.container.querySelector('[data-proposed-tasks] textarea') as HTMLTextAreaElement
    await typeInto(ta, 'Updated task details')
    await flushDom()
    expect(scrollSpy).toHaveBeenCalledTimes(1)
  })
})

describe('EpicDialog tabs', () => {
  it('has Overview, Activity and Artifacts tabs like a card, and no message box before there is a chat', () => {
    const html = renderToStaticMarkup(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={dummyAct} onClose={() => {}} />
    )
    for (const name of ['Overview', 'Activity', 'Artifacts']) expect(html).toMatch(new RegExp(`role="tab"[^>]*>${name}`))
    expect(html).not.toContain('Proposed tasks</button>') // only with a draft
    expect(html).not.toContain('aria-label="Message"')
    expect(html).toContain('No documents yet')
  })

  it('offers a Proposed tasks tab when there is a draft', () => {
    const html = renderToStaticMarkup(
      <EpicDialog epic={{ ...baseEpic, description: 'd', draft: [{ title: 'A', description: '', blockedBy: [] }] }} columns={[]} harnesses={[]} act={dummyAct} onClose={() => {}} />
    )
    expect(html).toMatch(/role="tab"[^>]*>Proposed tasks/)
  })
})
