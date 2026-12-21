// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Breakdown, DraftTask, Epic, EpicSessionSummary, PushEvent } from '../../shared/types'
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

describe('EpicDialog session history', () => {
  it('shows empty state when there are no stored sessions', async () => {
    window.api = {
      invoke: async (channel: string) => {
        if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
        if (channel === 'listEpicSessions') return []
        return []
      },
      on: () => () => {},
    } as never

    mounted = await mountDom(<EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />)
    await flushDom()

    expect(mounted.container.textContent).toContain('No chat sessions yet')
  })

  it('lists sessions newest first, opens a read-only transcript with artifacts, and refreshes on changed', async () => {
    let sessions: EpicSessionSummary[] = [
      { id: 2, epic_id: 1, mode: 'breakdown', harness_id: 'fake', model: 'm2', status: 'done', started_at: '2026-01-02T10:00:00Z', ended_at: '2026-01-02T10:05:00Z', event_count: 1 },
      { id: 1, epic_id: 1, mode: 'brainstorm', harness_id: 'fake', model: 'm1', status: 'done', started_at: '2026-01-01T10:00:00Z', ended_at: '2026-01-01T10:05:00Z', event_count: 2 },
    ]
    const listeners = new Set<(e: PushEvent) => void>()
    const detail1 = {
      id: 1,
      epic_id: 1,
      mode: 'brainstorm',
      harness_id: 'fake',
      model: 'm1',
      status: 'done',
      started_at: '2026-01-01T10:00:00Z',
      ended_at: '2026-01-01T10:05:00Z',
      events: [
        { kind: 'text', text: 'What is the goal?' },
        { kind: 'user', text: 'Keep all sessions' },
      ],
      artifacts: [
        { id: 10, session_id: 1, name: 'epic.md', content: '# Updated Epic', created_at: '2026-01-01T10:04:00Z' },
        { id: 11, session_id: 1, name: 'tasks.json', content: '[{"title":"Task A"}]', created_at: '2026-01-01T10:05:00Z' },
      ],
    }

    window.api = {
      invoke: async (channel: string, ...args: unknown[]) => {
        if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
        if (channel === 'listEpicSessions') return sessions
        if (channel === 'getEpicSession' && args[0] === 1) return detail1
        return []
      },
      on: (cb: (e: PushEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    } as never

    mounted = await mountDom(<EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />)
    await flushDom()

    const items = [...mounted.container.querySelectorAll('ul button')]
    expect(items).toHaveLength(2)
    expect(items[0].textContent).toContain('Breakdown')
    expect(items[0].textContent).toContain('1 events')
    expect(items[1].textContent).toContain('Brainstorm')
    expect(items[1].textContent).toContain('2 events')

    // Open the Brainstorm session
    items[1].dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()

    expect(mounted.container.textContent).toContain('What is the goal?')
    expect(mounted.container.textContent).toContain('Keep all sessions')
    expect(mounted.container.textContent).toContain('Updated Epic')
    expect(mounted.container.textContent).toContain('"title": "Task A"')
    // Read-only: no Stop button or answer input box
    const buttons = [...mounted.container.querySelectorAll('button')].map((b) => b.textContent)
    expect(buttons.some((t) => t?.includes('Stop'))).toBe(false)
    expect(mounted.container.querySelector('input[placeholder*="Answer"], textarea[placeholder*="Answer"]')).toBeNull()

    // Return to the list
    const backBtn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Back'))!
    backBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()
    expect(mounted.container.querySelectorAll('ul button')).toHaveLength(2)

    // Refresh on changed push event
    sessions = [
      { id: 3, epic_id: 1, mode: 'breakdown', harness_id: 'fake', model: 'm2', status: 'running', started_at: '2026-01-03T10:00:00Z', ended_at: null, event_count: 0 },
      ...sessions,
    ]
    for (const cb of listeners) cb({ type: 'changed' })
    await flushDom()
    expect(mounted.container.querySelectorAll('ul button')).toHaveLength(3)
  })
})
