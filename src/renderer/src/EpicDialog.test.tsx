// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Breakdown, DraftTask, Epic, HarnessInfo, PushEvent } from '../../shared/types'
import type { Act } from './api'
import { EpicDialog } from './EpicDialog'
import { clickDom, flushDom, mountDom, typeInto } from './testDom'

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

describe('EpicDialog effort', () => {
  const harnesses: HarnessInfo[] = [
    { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '',
      models: ['opus', 'haiku'], efforts: ['low', 'high'], modelEfforts: { opus: ['low', 'max'] } },
    { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1', loggedIn: true, authDetail: '',
      models: [], efforts: ['minimal', 'low'] },
  ]
  const epic: Epic = { ...baseEpic, description: 'Goals and constraints' }

  const mountEpic = async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
      if (channel === 'listEpicAttachments') return []
      return undefined
    })
    window.api = { invoke, on: () => () => {} }
    mounted = await mountDom(<EpicDialog epic={epic} columns={[]} harnesses={harnesses} act={passAct} onClose={() => {}} />)
    await flushDom()
    return { c: mounted.container, invoke }
  }
  const fieldSelect = (c: HTMLElement, name: string) =>
    [...c.querySelectorAll('label')].find((l) => l.querySelector(':scope > span')?.textContent === name)!.querySelector('select')!
  const effortSelect = (c: HTMLElement) => {
    const label = [...c.querySelectorAll('label')].find((l) => l.querySelector('span')?.textContent === 'Effort')!
    return c.querySelector<HTMLSelectElement>(`select[id="${label.htmlFor}"]`)!
  }
  const modelInput = (c: HTMLElement) => c.querySelector<HTMLInputElement>('input[list="epic-models"]')!
  const button = (c: HTMLElement, text: string) => [...c.querySelectorAll('button')].find((b) => b.textContent === text)!
  const choose = async (select: HTMLSelectElement, value: string) => {
    await clickDom(select)
    select.value = value
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flushDom()
  }

  it('shows a labelled Effort dropdown that defaults to the harness default', async () => {
    const { c } = await mountEpic()
    expect(effortSelect(c).value).toBe('')
    expect([...effortSelect(c).options].map((o) => o.textContent)).toEqual(['Harness default', 'low', 'high'])
  })

  it('sends no effort with Break down by default, and the chosen level once picked', async () => {
    const { c, invoke } = await mountEpic()
    await clickDom(button(c, '✨ Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'claude', '', '')
    await choose(effortSelect(c), 'low')
    await clickDom(button(c, '✨ Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'claude', '', 'low')
  })

  it('sends the chosen level with Brainstorm too', async () => {
    const { c, invoke } = await mountEpic()
    await choose(effortSelect(c), 'high')
    await clickDom(button(c, '💬 Brainstorm'))
    expect(invoke).toHaveBeenLastCalledWith('startBrainstorm', 7, 'claude', '', 'high')
  })

  it('keeps the level when the model changes', async () => {
    const { c, invoke } = await mountEpic()
    await choose(effortSelect(c), 'low')
    await typeInto(modelInput(c), 'haiku')
    expect(effortSelect(c).value).toBe('low')
    await clickDom(button(c, '✨ Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'claude', 'haiku', 'low')
  })

  it('resets the level when the harness changes', async () => {
    const { c, invoke } = await mountEpic()
    await choose(effortSelect(c), 'low')
    await choose(fieldSelect(c, 'Harness'), 'codex')
    expect(effortSelect(c).value).toBe('')
    await clickDom(button(c, '✨ Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'codex', '', '')
  })
})
