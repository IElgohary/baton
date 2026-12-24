import { clickDom } from '../ui/testDom'
import { type Task } from '../../../shared/board/types'
import { Markdown } from '../ui/Markdown'
import { type HarnessInfo } from '../../../shared/harnesses/types'
import { DESIGN_DOC_TEMPLATE, type EpicDesignVersion, type EpicDesignVersionMeta, type EpicSessionSummary } from '../../../shared/epics/types'
// @vitest-environment happy-dom
import { act } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Breakdown, DraftTask, Epic } from '../../../shared/epics/types'
import type { PushEvent } from '../../../shared/app/types'
import type { Act } from '../app/api'
import { EpicDialog } from './EpicDialog'
import { flushDom, mountDom, typeInto } from '../ui/testDom'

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

describe('EpicDialog effort', () => {
  const harnesses: HarnessInfo[] = [
    { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '', added: false,
      models: ['opus', 'haiku'], efforts: ['low', 'high'], modelEfforts: { opus: ['low', 'max'] } },
    { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1', loggedIn: true, authDetail: '', added: false,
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
    await clickDom(button(c, 'Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'claude', '', '')
    await choose(effortSelect(c), 'low')
    await clickDom(button(c, 'Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'claude', '', 'low')
  })

  it('sends the chosen level with an epic chat message too', async () => {
    const { c, invoke } = await mountEpic()
    await choose(effortSelect(c), 'high')
    await typeInto(c.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message to the epic agent"]')!, 'Hello')
    await clickDom(button(c, 'Start epic chat'))
    expect(invoke).toHaveBeenCalledWith('sendEpicChat', 7, 'claude', '', 'Hello', 'high')
  })

  it('keeps the level when the model changes', async () => {
    const { c, invoke } = await mountEpic()
    await choose(effortSelect(c), 'low')
    await typeInto(modelInput(c), 'haiku')
    expect(effortSelect(c).value).toBe('low')
    await clickDom(button(c, 'Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'claude', 'haiku', 'low')
  })

  it('resets the level when the harness changes', async () => {
    const { c, invoke } = await mountEpic()
    await choose(effortSelect(c), 'low')
    await choose(fieldSelect(c, 'Harness'), 'codex')
    expect(effortSelect(c).value).toBe('')
    await clickDom(button(c, 'Break down'))
    expect(invoke).toHaveBeenLastCalledWith('startBreakdown', 7, 'codex', '', '')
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

describe('EpicDialog design doc', () => {
  it('shows empty state when no design doc exists', async () => {
    (window as unknown as { api: unknown }).api = {
      invoke: vi.fn(async (method: string) => {
        if (method === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
        if (method === 'listEpicAttachments') return []
        if (method === 'listEpicSessions') return []
        if (method === 'listEpicDesignVersions') return []
        return undefined
      }),
      on: vi.fn(() => () => {}),
    }

    mounted = await mountDom(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()

    expect(mounted.container.textContent).toContain('No design doc yet')
    const buttons = [...mounted.container.querySelectorAll('button')].map((b) => b.textContent)
    expect(buttons).not.toContain('Source')
  })

  it('shows latest version with metadata, switches to older version, toggles source, links to session, and refreshes on changed', async () => {
    const listeners = new Set<(e: PushEvent) => void>()
    let versionsMeta: EpicDesignVersionMeta[] = [
      { version: 3, author: 'agent', change_note: 'added diagram', session_id: 42, created_at: '2025-01-02T10:00:00Z' },
      { version: 2, author: 'user', change_note: 'refined scope', session_id: null, created_at: '2025-01-01T12:00:00Z' },
    ]
    const versionDocs: Record<number, EpicDesignVersion> = {
      3: { id: 30, epic_id: baseEpic.id, ...versionsMeta[0], content: '## Architecture\n\nLatest **design**' },
      2: { id: 20, epic_id: baseEpic.id, ...versionsMeta[1], content: '## Context\n\nOlder *draft*' },
    }
    const sessions: EpicSessionSummary[] = [
      { id: 42, epic_id: baseEpic.id, mode: 'brainstorm', harness_id: 'fake', model: 'm1', status: 'done', started_at: '2025-01-02T09:50:00Z', ended_at: '2025-01-02T10:00:00Z', event_count: 1 },
    ]

    ;(window as unknown as { api: unknown }).api = {
      invoke: vi.fn(async (method: string, ...args: unknown[]) => {
        if (method === 'getBreakdown') return { running: false, events: [], error: null, question: null } satisfies Breakdown
        if (method === 'listEpicAttachments') return []
        if (method === 'listEpicSessions') return sessions
        if (method === 'listEpicDesignVersions') return versionsMeta
        if (method === 'getEpicDesignVersion') return versionDocs[args[1] as number] ?? null
        if (method === 'getEpicSession') {
          return {
            ...sessions[0],
            events: [{ kind: 'text', text: 'Agent session transcript' }],
            artifacts: [],
          }
        }
        return undefined
      }),
      on: vi.fn((cb: (e: PushEvent) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      }),
    }

    mounted = await mountDom(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()

    // Latest version metadata and rendered content
    expect(mounted.container.textContent).toContain('v3 · by agent ·')
    expect(mounted.container.textContent).toContain('added diagram')
    expect(mounted.container.textContent).toContain('Latest design')
    expect(mounted.container.textContent).toContain('Agent')
    expect(mounted.container.textContent).toContain('User')

    // Toggle raw source
    const sourceBtn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent === 'Source')!
    sourceBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()
    expect(mounted.container.querySelector('pre')?.textContent).toContain('Latest **design**')

    // Toggle back to rendered
    const renderedBtn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent === 'Rendered')!
    renderedBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()

    // Click "View session" link to open read-only session transcript
    const viewSessionBtn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent === 'View session')!
    viewSessionBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()
    expect(mounted.container.textContent).toContain('Agent session transcript')

    // Switch to older version v2
    const v2Btn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('v2') && b.textContent?.includes('refined scope'))!
    v2Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()
    expect(mounted.container.textContent).toContain('Viewing v2 (not latest)')
    expect(mounted.container.textContent).toContain('Older draft')

    // Refresh on changed push event preserves explicitly selected older version v2
    versionsMeta = [
      { version: 4, author: 'user', change_note: 'new v4', session_id: null, created_at: '2025-01-03T10:00:00Z' },
      ...versionsMeta,
    ]
    versionDocs[4] = { id: 40, epic_id: baseEpic.id, ...versionsMeta[0], content: '## V4\n\nNewest' }
    for (const cb of listeners) cb({ type: 'changed' })
    await flushDom()
    expect(mounted.container.textContent).toContain('Viewing v2 (not latest)')
    expect(mounted.container.textContent).toContain('Older draft')

    // Return to latest (now v4)
    const backLatestBtn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('Back to latest (v4)'))!
    backLatestBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()
    expect(mounted.container.textContent).not.toContain('Viewing v2 (not latest)')
    expect(mounted.container.textContent).toContain('Newest')
  })

  it('ignores stale version responses when switching quickly', async () => {
    const versionsMeta: EpicDesignVersionMeta[] = [
      { version: 2, author: 'user', change_note: 'v2 note', session_id: null, created_at: '2025-01-02T10:00:00Z' },
      { version: 1, author: 'user', change_note: 'v1 note', session_id: null, created_at: '2025-01-01T10:00:00Z' },
    ]
    let resolveV2!: (doc: EpicDesignVersion) => void
    let resolveV1!: (doc: EpicDesignVersion) => void
    let v2Calls = 0

    ;(window as unknown as { api: unknown }).api = {
      invoke: vi.fn((method: string, ...args: unknown[]) => {
        if (method === 'getBreakdown') return Promise.resolve({ running: false, events: [], error: null, question: null } satisfies Breakdown)
        if (method === 'listEpicAttachments') return Promise.resolve([])
        if (method === 'listEpicSessions') return Promise.resolve([])
        if (method === 'listEpicDesignVersions') return Promise.resolve(versionsMeta)
        if (method === 'getEpicDesignVersion') {
          const ver = args[1] as number
          if (ver === 2) {
            v2Calls++
            if (v2Calls === 1) return new Promise<EpicDesignVersion>((r) => { resolveV2 = r })
          }
          if (ver === 1) return new Promise<EpicDesignVersion>((r) => { resolveV1 = r })
        }
        return Promise.resolve(undefined)
      }),
      on: vi.fn(() => () => {}),
    }

    mounted = await mountDom(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()

    // Select v1 before v2 resolves
    const v1Btn = [...mounted.container.querySelectorAll('button')].find((b) => b.textContent?.includes('v1') && b.textContent?.includes('v1 note'))!
    v1Btn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushDom()

    resolveV1({ id: 10, epic_id: baseEpic.id, ...versionsMeta[1], content: 'Version 1 content' })
    await flushDom()
    resolveV2({ id: 20, epic_id: baseEpic.id, ...versionsMeta[0], content: 'Stale Version 2 content' })
    await flushDom()

    expect(mounted.container.textContent).toContain('Version 1 content')
    expect(mounted.container.textContent).not.toContain('Stale Version 2 content')
  })

  it('keeps Mermaid source readable when diagram rendering fails', async () => {
    mounted = await mountDom(
      <Markdown text={'```mermaid\ninvalid %%% diagram syntax\n```'} />
    )
    await vi.waitFor(() => {
      expect(mounted!.container.textContent).toContain('invalid %%% diagram syntax')
    })
  })

  it('shows an error instead of empty state when act resolves listEpicDesignVersions to undefined', async () => {
    (window as unknown as { api: unknown }).api = {
      invoke: vi.fn(async () => undefined),
      on: vi.fn(() => () => {}),
    }

    mounted = await mountDom(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()

    expect(mounted.container.textContent).toContain('Failed to load design versions.')
    expect(mounted.container.textContent).not.toContain('No design doc yet')
  })

  it('compares selected version with previous by default, supports choosing another base, and shows No changes', async () => {
    const versions = [
      { id: 3, epic_id: 1, version: 3, author: 'agent' as const, session_id: 10, change_note: 'Add gateway', created_at: '2026-04-02T12:00:00Z' },
      { id: 2, epic_id: 1, version: 2, author: 'user' as const, session_id: null, change_note: 'Initial draft', created_at: '2026-04-01T12:00:00Z' },
      { id: 1, epic_id: 1, version: 1, author: 'user' as const, session_id: null, change_note: 'Seed', created_at: '2026-03-31T12:00:00Z' },
    ]
    const contents: Record<number, string> = {
      1: '# Design\nOld line',
      2: '# Design\nBase line',
      3: '# Design\nUpdated line',
    }
    const invoke = vi.fn(async (channel: string, _epicId: number, version?: number) => {
      if (channel === 'listEpicDesignVersions') return versions
      if (channel === 'getEpicDesignVersion' && version !== undefined) {
        const meta = versions.find((v) => v.version === version)
        return meta ? { ...meta, content: contents[version] } : null
      }
      return undefined
    })
    ;(window as unknown as { api: unknown }).api = { invoke, on: vi.fn(() => () => {}) }

    mounted = await mountDom(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()

    const compareBtn = await vi.waitFor(() => {
      const btn = Array.from(mounted!.container.querySelectorAll('button')).find((b) => b.textContent === 'Compare')
      expect(btn).toBeTruthy()
      return btn!
    })
    compareBtn.click()
    await flushDom()

    expect(mounted.container.textContent).toContain('v2 → v3')
    expect(mounted.container.textContent).toContain('v2 by user (Initial draft)')
    expect(mounted.container.textContent).toContain('v3 by agent (Add gateway)')
    expect(mounted.container.textContent).toContain('-Base line')
    expect(mounted.container.textContent).toContain('+Updated line')

    // Choose v3 as base -> No changes
    const baseSelect = mounted.container.querySelector('select[aria-label="Compare base version"]') as HTMLSelectElement
    expect(baseSelect).toBeTruthy()
    baseSelect.value = '3'
    baseSelect.dispatchEvent(new Event('change', { bubbles: true }))
    await flushDom()
    expect(mounted.container.textContent).toContain('No changes')

    // Switch target to v1 -> Empty document -> v1 with all lines added
    const v1Btn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.includes('v1') && b.textContent?.includes('Seed'))
    expect(v1Btn).toBeTruthy()
    v1Btn!.click()
    await flushDom()
    expect(mounted.container.textContent).toContain('Empty document → v1')
    expect(mounted.container.textContent).toContain('+# Design')
    expect(mounted.container.textContent).toContain('+Old line')
  })

  it('shows an error when loading the comparison base version fails', async () => {
    const versions = [
      { id: 2, epic_id: 1, version: 2, author: 'user' as const, session_id: null, change_note: 'Second', created_at: '2026-04-01T12:00:00Z' },
      { id: 1, epic_id: 1, version: 1, author: 'user' as const, session_id: null, change_note: 'First', created_at: '2026-03-31T12:00:00Z' },
    ]
    const invoke = vi.fn(async (channel: string, _epicId: number, version?: number) => {
      if (channel === 'listEpicDesignVersions') return versions
      if (channel === 'getEpicDesignVersion') {
        if (version === 2) return { ...versions[0], content: '# v2' }
        if (version === 1) throw new Error('Base fetch failed')
      }
      return undefined
    })
    ;(window as unknown as { api: unknown }).api = { invoke, on: vi.fn(() => () => {}) }

    mounted = await mountDom(
      <EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />
    )
    await flushDom()

    const compareBtn = await vi.waitFor(() => {
      const btn = Array.from(mounted!.container.querySelectorAll('button')).find((b) => b.textContent === 'Compare')
      expect(btn).toBeTruthy()
      return btn!
    })
    compareBtn.click()
    await flushDom()

    expect(mounted.container.textContent).toContain('Base fetch failed')
  })

  it('prefills template on Create design doc, requires change note, and selects saved v1', async () => {
    const savedV1: EpicDesignVersion = {
      id: 1,
      version: 1,
      epic_id: 7,
      author: 'user',
      session_id: null,
      change_note: 'Initial design',
      created_at: '2026-06-01T10:00:00.000Z',
      content: `${DESIGN_DOC_TEMPLATE}\nExtra detail`,
    }
    const saveCalls: unknown[][] = []
    window.api = {
      invoke: (async (channel: string, ...args: unknown[]) => {
        if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null }
        if (channel === 'listEpicAttachments') return []
        if (channel === 'listEpicSessions') return []
        if (channel === 'listEpicDesignVersions') return saveCalls.length > 0 ? [savedV1] : []
        if (channel === 'saveEpicDesign') {
          saveCalls.push(args)
          return savedV1
        }
        return undefined
      }) as typeof window.api.invoke,
      on: vi.fn(() => () => {}),
    }

    mounted = await mountDom(<EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />)
    await flushDom()

    const createBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Create design doc')
    expect(createBtn).toBeDefined()
    createBtn!.click()
    await flushDom()

    expect(mounted.container.textContent).toContain('Saving creates a new version.')
    const editor = mounted.container.querySelector('#design-doc-editor') as HTMLTextAreaElement
    expect(editor.value).toBe(DESIGN_DOC_TEMPLATE)

    const saveBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Save') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)

    const noteInput = mounted.container.querySelector('#design-change-note') as HTMLInputElement
    await typeInto(noteInput, '  Initial design  ')
    await flushDom()
    expect(saveBtn.disabled).toBe(false)

    await typeInto(editor, `${DESIGN_DOC_TEMPLATE}\nExtra detail`)
    await flushDom()
    saveBtn.click()
    await new Promise((r) => setTimeout(r, 0))
    await flushDom()

    expect(saveCalls).toEqual([[7, `${DESIGN_DOC_TEMPLATE}\nExtra detail`, 'Initial design']])
    expect(mounted.container.textContent).toContain('v1 · by user')
    expect(mounted.container.textContent).toContain('Extra detail')
    expect(mounted.container.querySelector('#design-doc-editor')).toBeNull()
    mounted.unmount()
  })

  it('edits from latest version even when an older version is selected, disables Save when unchanged, and allows Cancel', async () => {
    const v2Meta: EpicDesignVersionMeta = { version: 2, author: 'agent', session_id: 10, change_note: 'Latest', created_at: '2026-06-02T10:00:00.000Z' }
    const v1Meta: EpicDesignVersionMeta = { version: 1, author: 'user', session_id: null, change_note: 'First', created_at: '2026-06-01T10:00:00.000Z' }
    const v2: EpicDesignVersion = { ...v2Meta, id: 2, epic_id: 7, content: '# Latest v2' }
    const v1: EpicDesignVersion = { ...v1Meta, id: 1, epic_id: 7, content: '# Older v1' }
    const v3: EpicDesignVersion = { id: 3, version: 3, epic_id: 7, author: 'user', session_id: null, change_note: 'Refined', created_at: '2026-06-03T10:00:00.000Z', content: '# Refined v3' }
    let saveCalled = false

    window.api = {
      invoke: (async (channel: string, ...args: unknown[]) => {
        if (channel === 'getBreakdown') return { running: true, events: [], error: null, question: null }
        if (channel === 'listEpicAttachments') return []
        if (channel === 'listEpicSessions') return []
        if (channel === 'listEpicDesignVersions') return saveCalled ? [v3, v2Meta, v1Meta] : [v2Meta, v1Meta]
        if (channel === 'getEpicDesignVersion') return args[1] === 1 ? v1 : v2
        if (channel === 'saveEpicDesign') {
          saveCalled = true
          return v3
        }
        return undefined
      }) as typeof window.api.invoke,
      on: vi.fn(() => () => {}),
    }

    mounted = await mountDom(<EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />)
    await flushDom()

    const v1Btn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent?.includes('v1') && b.textContent?.includes('First'))
    v1Btn!.click()
    await flushDom()
    expect(mounted.container.textContent).toContain('Viewing v1 (not latest)')

    const editBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Edit')
    editBtn!.click()
    await flushDom()

    const editor = mounted.container.querySelector('#design-doc-editor') as HTMLTextAreaElement
    expect(editor.value).toBe('# Latest v2')

    const noteInput = mounted.container.querySelector('#design-change-note') as HTMLInputElement
    await typeInto(noteInput, 'Refined')
    await flushDom()

    const saveBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Save') as HTMLButtonElement
    expect(saveBtn.disabled).toBe(true)

    const cancelBtn = Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Cancel') as HTMLButtonElement
    cancelBtn.click()
    await flushDom()
    expect(saveCalled).toBe(false)
    expect(mounted.container.querySelector('#design-doc-editor')).toBeNull()
    expect(mounted.container.textContent).toContain('Viewing v1 (not latest)')

    Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Edit')!.click()
    await flushDom()
    await typeInto(mounted.container.querySelector('#design-doc-editor') as HTMLTextAreaElement, '# Refined v3')
    await typeInto(mounted.container.querySelector('#design-change-note') as HTMLInputElement, 'Refined')
    await flushDom()
    Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Save')!.click()
    await new Promise((r) => setTimeout(r, 0))
    await flushDom()

    expect(saveCalled).toBe(true)
    expect(mounted.container.textContent).toContain('v3 · by user')
    expect(mounted.container.textContent).toContain('Refined v3')
    mounted.unmount()
  })

  it('shows inline error when saveEpicDesign fails and retains draft', async () => {
    window.api = {
      invoke: (async (channel: string) => {
        if (channel === 'getBreakdown') return { running: false, events: [], error: null, question: null }
        if (channel === 'listEpicAttachments') return []
        if (channel === 'listEpicSessions') return []
        if (channel === 'listEpicDesignVersions') return []
        if (channel === 'saveEpicDesign') throw new Error('Save failed on server')
        return undefined
      }) as typeof window.api.invoke,
      on: vi.fn(() => () => {}),
    }

    mounted = await mountDom(<EpicDialog epic={baseEpic} columns={[]} harnesses={[]} act={passAct} onClose={() => {}} />)
    await flushDom()

    Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Create design doc')!.click()
    await flushDom()

    await typeInto(mounted.container.querySelector('#design-change-note') as HTMLInputElement, 'Attempt 1')
    await flushDom()
    Array.from(mounted.container.querySelectorAll('button')).find((b) => b.textContent === 'Save')!.click()
    await new Promise((r) => setTimeout(r, 0))
    await flushDom()

    expect(mounted.container.textContent).toContain('Save failed on server')
    expect((mounted.container.querySelector('#design-doc-editor') as HTMLTextAreaElement).value).toBe(DESIGN_DOC_TEMPLATE)
    mounted.unmount()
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
