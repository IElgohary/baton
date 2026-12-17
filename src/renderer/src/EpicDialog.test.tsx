// @vitest-environment happy-dom
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Breakdown, DraftTask, Epic, PushEvent, Task } from '../../shared/types'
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

it('lists the epic cards that could not finish and opens them', async () => {
  window.api = { invoke: vi.fn(async (channel: string) => channel === 'getBreakdown'
    ? { running: false, events: [], error: null, question: null } : []), on: () => () => {} } as never
  const card = { id: 4, number: 12, title: 'Due dates', epic_id: baseEpic.id, finish_error: 'folder in use' } as Task
  const opened = vi.fn()
  mounted = await mountDom(<EpicDialog epic={baseEpic} columns={[]} tasks={[card, { ...card, id: 5, number: 13, finish_error: null }]}
    harnesses={[]} act={passAct} onOpenTask={opened} onClose={() => {}} />)
  const status = mounted.container.querySelector('[role="status"]')!
  expect(status.textContent).toBe("1 card couldn't finish:#12 Due dates")
  await act(async () => status.querySelector('button')!.click())
  expect(opened).toHaveBeenCalledWith(4)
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

describe('EpicDialog per-task workflow', () => {
  const column = (id: number, name: string) => ({ id, board_id: 1, name, position: id, is_done: 0, finish_on_enter: 0, trigger: null }) as never
  const workflows = [
    { id: 1, board_id: 1, name: 'Default', entry_column_id: 10 },
    { id: 2, board_id: 1, name: 'QA', entry_column_id: 20 },
  ]
  const open = async (draft: DraftTask[], lanes = workflows) => {
    const invoke = vi.fn(async (channel: string, ..._args: unknown[]) => {
      if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
      return channel === 'listEpicAttachments' || channel === 'approveDraft' ? [] : undefined
    })
    window.api = { invoke, on: () => () => {} }
    vi.stubGlobal('confirm', () => true)
    mounted = await mountDom(
      <EpicDialog epic={{ ...baseEpic, draft }} columns={[column(10, 'Plan'), column(20, 'Write tests')]} workflows={lanes}
        harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()
    const select = (i: number) => mounted!.container.querySelector(`[aria-label="Task ${i} workflow"]`) as HTMLSelectElement | null
    const create = () => [...mounted!.container.querySelectorAll('button')].find((b) => b.textContent?.startsWith('Create '))!
    const choose = async (i: number, value: string) => {
      await act(async () => {
        select(i)!.value = value
        select(i)!.dispatchEvent(new Event('change', { bubbles: true }))
      })
    }
    return { invoke, select, create, choose }
  }

  it('shows each choice, and approves the edited one', async () => {
    const { invoke, select, create, choose } = await open([
      { title: 'code', description: '', blockedBy: [] }, { title: 'tests', description: '', blockedBy: [0], workflow: 2 },
    ])
    expect([select(1)!.value, select(2)!.value]).toEqual(['', '2'])
    expect([...select(2)!.options].map((o) => o.text)).toEqual(['Same as above (Default)', 'Default → Plan', 'QA → Write tests'])
    await choose(1, '2')
    await choose(2, '')
    await act(async () => create().click())
    await flushDom()
    const call = invoke.mock.calls.find(([channel]) => channel === 'approveDraft')!
    expect((call[2] as DraftTask[]).map((t) => t.workflow)).toEqual([2, undefined])
    expect((call[2] as DraftTask[])[1].blockedBy).toEqual([0])
  })

  it('starts the tasks, or parks them in Backlog', async () => {
    for (const [label, start] of [['Create & start 1 task', true], ['Create in Backlog', false]] as const) {
      const { invoke } = await open([{ title: 'code', description: '', blockedBy: [] }], workflows.slice(0, 1))
      const button = [...mounted!.container.querySelectorAll('button')].find((b) => b.textContent === label)!
      await act(async () => button.click())
      await flushDom()
      expect(invoke.mock.calls.find(([channel]) => channel === 'approveDraft')![3]).toBe(start)
      await mounted!.unmount()
    }
  })

  it('flags an unavailable workflow and blocks creation until it is changed', async () => {
    const { select, create, choose } = await open([{ title: 'tests', description: '', blockedBy: [], workflow: 99 }])
    expect(select(1)!.selectedOptions[0].text).toBe('Unavailable: 99')
    expect(create().disabled).toBe(true)
    await choose(1, '')
    expect(create().disabled).toBe(false)
  })

  it('shows no picker on a board with one workflow', async () => {
    const { select } = await open([{ title: 'a', description: '', blockedBy: [] }], [workflows[0]])
    expect(select(1)).toBeNull()
  })
})
