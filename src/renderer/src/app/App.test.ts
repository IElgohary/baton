import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DEFAULT_EPIC_STATUSES } from '../../../shared/epics/epicStatus'
import type { Attention, Board, BoardData, Column, Task } from '../../../shared/board/types'
import type { Epic } from '../../../shared/epics/types'
import type { OverviewResponse, OverviewSection, OverviewTaskItem } from '../../../shared/overview/types'
import { boardSummaries, pendingOverviewOpen, resolveOverviewOpen } from './App'
import { Sidebar } from './Sidebar'
import {
  EPIC_STATUS_FILTER_KEY,
  EpicStatusFilter,
  filterEpicsByStatus,
  loadEpicStatuses,
  saveEpicStatuses,
  toggleEpicStatus,
  type StorageLike,
} from '../epics/epicStatusFilter'
import {
  COLLAPSED_EPIC_SUBSECTIONS_KEY,
  EpicSubsections,
  epicSelectAction,
  getEpicAttention,
  groupEpicsByStatus,
  loadCollapsedEpicSubsections,
  saveCollapsedEpicSubsections,
  toggleEpicSubsection,
} from '../epics/epicSubsections'

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value)
    },
  }
}

function makeEpic(id: number, title: string): Epic {
  return {
    id,
    board_id: 1,
    title,
    description: '',
    color: '#6366f1',
    worktree_path: null,
    draft: null,
    attention: null,
  }
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'column_id' | 'epic_id'>): Task {
  return {
    board_id: 1,
    number: overrides.id,
    title: `Task ${overrides.id}`,
    description: '',
    position: overrides.id,
    status: 'idle',
    branch: null,
    pr_url: null,
    pr_number: null,
    merged_at: null,
    published_at: null,
    finished_at: null,
    worktree_path: null,
    artifacts: 0,
    blocked_by: [],
    blocked: false,
    resolved: false,
    auto_start: 0,
    merge_base: null,
    finish_error: null,
    archived_at: null,
    attention: null,
    failure_bounces: 0,
    blocker: null,
    harness: null,
    model: null,
    pr_comment_drafts: null,
    ...overrides,
  }
}

describe('epicStatusFilter storage helpers', () => {
  it('returns DEFAULT_EPIC_STATUSES when unset or storage is omitted', () => {
    expect(loadEpicStatuses(undefined)).toEqual([...DEFAULT_EPIC_STATUSES])
    expect(loadEpicStatuses(createMemoryStorage())).toEqual(['created', 'ready', 'in_progress'])
  })

  it('falls back to DEFAULT_EPIC_STATUSES on malformed, non-array, invalid, or throwing storage', () => {
    expect(loadEpicStatuses(createMemoryStorage({ [EPIC_STATUS_FILTER_KEY]: '{not-json' }))).toEqual([
      ...DEFAULT_EPIC_STATUSES,
    ])
    expect(loadEpicStatuses(createMemoryStorage({ [EPIC_STATUS_FILTER_KEY]: '{}' }))).toEqual([
      ...DEFAULT_EPIC_STATUSES,
    ])
    expect(loadEpicStatuses(createMemoryStorage({ [EPIC_STATUS_FILTER_KEY]: '"done"' }))).toEqual([
      ...DEFAULT_EPIC_STATUSES,
    ])
    expect(loadEpicStatuses(createMemoryStorage({ [EPIC_STATUS_FILTER_KEY]: '123' }))).toEqual([
      ...DEFAULT_EPIC_STATUSES,
    ])
    expect(
      loadEpicStatuses(createMemoryStorage({ [EPIC_STATUS_FILTER_KEY]: '["created","invalid"]' })),
    ).toEqual([...DEFAULT_EPIC_STATUSES])

    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error('storage disabled')
      },
      setItem: () => {
        throw new Error('storage disabled')
      },
    }
    expect(loadEpicStatuses(throwingStorage)).toEqual([...DEFAULT_EPIC_STATUSES])
    expect(() => saveEpicStatuses(['done'], throwingStorage)).not.toThrow()
  })

  it('round-trips valid status arrays including empty selection []', () => {
    const storage = createMemoryStorage()

    saveEpicStatuses(['done', 'created'], storage)
    expect(loadEpicStatuses(storage)).toEqual(['created', 'done'])

    saveEpicStatuses([], storage)
    expect(loadEpicStatuses(storage)).toEqual([])
  })
})

describe('toggleEpicStatus', () => {
  it('toggles statuses in canonical order and supports empty selection', () => {
    const withoutReady = toggleEpicStatus(['created', 'ready', 'in_progress'], 'ready')
    expect(withoutReady).toEqual(['created', 'in_progress'])

    const withDone = toggleEpicStatus(withoutReady, 'done')
    expect(withDone).toEqual(['created', 'in_progress', 'done'])

    expect(toggleEpicStatus(['done'], 'done')).toEqual([])
  })
})

describe('filterEpicsByStatus', () => {
  const columns: Column[] = [
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null, verify: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null, verify: null },
  ]
  const data: Pick<BoardData, 'epics' | 'columns' | 'tasks'> = {
    columns,
    epics: [
      makeEpic(1, 'Created Epic'),
      makeEpic(2, 'Ready Epic'),
      makeEpic(3, 'In Progress Epic'),
      makeEpic(4, 'Done Epic'),
    ],
    tasks: [
      makeTask({ id: 10, column_id: 1, epic_id: 2 }),
      makeTask({ id: 11, column_id: 1, epic_id: 3, status: 'running' }),
      makeTask({ id: 12, column_id: 2, epic_id: 4 }),
    ],
  }

  it('filters epics by derived status', () => {
    expect(filterEpicsByStatus(data, DEFAULT_EPIC_STATUSES).map((e) => e.id)).toEqual([1, 2, 3])
    expect(filterEpicsByStatus(data, ['done']).map((e) => e.id)).toEqual([4])
    expect(filterEpicsByStatus(data, [])).toEqual([])
  })
})

describe('EpicStatusFilter', () => {
  it('renders all four status buttons with accurate aria-pressed states', () => {
    const defaultHtml = renderToStaticMarkup(
      createElement(EpicStatusFilter, {
        selected: DEFAULT_EPIC_STATUSES,
        onToggle: () => {},
      }),
    )
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*?Created<\/span><\/button>/)
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*?Ready<\/span><\/button>/)
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*?In progress<\/span><\/button>/)
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>.*?Done<\/span><\/button>/)

    const emptyHtml = renderToStaticMarkup(
      createElement(EpicStatusFilter, {
        selected: [],
        onToggle: () => {},
      }),
    )
    expect(emptyHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>.*?Created<\/span><\/button>/)
    expect(emptyHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>.*?Done<\/span><\/button>/)
  })
})


describe('groupEpicsByStatus', () => {
  const columns: Column[] = [
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null, verify: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null, verify: null },
  ]
  const data: Pick<BoardData, 'epics' | 'columns' | 'tasks'> = {
    columns,
    epics: [
      makeEpic(4, 'Done Epic'),
      makeEpic(2, 'Ready Epic'),
      makeEpic(1, 'Created Epic'),
      makeEpic(3, 'In Progress Epic'),
    ],
    tasks: [
      makeTask({ id: 10, column_id: 1, epic_id: 2 }),
      makeTask({ id: 11, column_id: 1, epic_id: 3, status: 'running' }),
      makeTask({ id: 12, column_id: 2, epic_id: 4 }),
    ],
  }

  it('orders subsections strictly by lifecycle regardless of input epic or enabledStatuses order', () => {
    const subsections = groupEpicsByStatus(data, ['done', 'in_progress', 'ready', 'created'])
    expect(subsections.map((s) => s.status)).toEqual(['created', 'ready', 'in_progress', 'done'])
    expect(subsections.map((s) => s.label)).toEqual(['Created', 'Ready', 'In progress', 'Done'])
    expect(subsections.map((s) => s.epics.map((e) => e.id))).toEqual([[1], [2], [3], [4]])
  })

  it('omits disabled statuses and enabled statuses with zero epics', () => {
    const withoutDone = groupEpicsByStatus(data, ['created', 'ready', 'in_progress'])
    expect(withoutDone.map((s) => s.status)).toEqual(['created', 'ready', 'in_progress'])

    const onlyCreatedAndDone: Pick<BoardData, 'epics' | 'columns' | 'tasks'> = {
      columns,
      epics: [makeEpic(1, 'Created Epic'), makeEpic(4, 'Done Epic')],
      tasks: [makeTask({ id: 12, column_id: 2, epic_id: 4 })],
    }
    const nonEmpty = groupEpicsByStatus(onlyCreatedAndDone, ['created', 'ready', 'in_progress', 'done'])
    expect(nonEmpty.map((s) => s.status)).toEqual(['created', 'done'])
  })
})

describe('epicSubsections collapse-state persistence', () => {
  it('defaults to [] (all expanded) when unset or storage is omitted', () => {
    expect(loadCollapsedEpicSubsections(undefined)).toEqual([])
    expect(loadCollapsedEpicSubsections(createMemoryStorage())).toEqual([])
  })

  it('falls back to [] on malformed, non-array, invalid, or throwing storage', () => {
    expect(
      loadCollapsedEpicSubsections(createMemoryStorage({ [COLLAPSED_EPIC_SUBSECTIONS_KEY]: '{bad-json' })),
    ).toEqual([])
    expect(
      loadCollapsedEpicSubsections(createMemoryStorage({ [COLLAPSED_EPIC_SUBSECTIONS_KEY]: '{}' })),
    ).toEqual([])
    expect(
      loadCollapsedEpicSubsections(createMemoryStorage({ [COLLAPSED_EPIC_SUBSECTIONS_KEY]: '"ready"' })),
    ).toEqual([])
    expect(
      loadCollapsedEpicSubsections(
        createMemoryStorage({ [COLLAPSED_EPIC_SUBSECTIONS_KEY]: '["ready","bogus"]' }),
      ),
    ).toEqual([])

    const throwingStorage: StorageLike = {
      getItem: () => {
        throw new Error('storage disabled')
      },
      setItem: () => {
        throw new Error('storage disabled')
      },
    }
    expect(loadCollapsedEpicSubsections(throwingStorage)).toEqual([])
    expect(() => saveCollapsedEpicSubsections(['ready'], throwingStorage)).not.toThrow()
  })

  it('round-trips and toggles collapsed statuses in canonical order', () => {
    const storage = createMemoryStorage()
    saveCollapsedEpicSubsections(['done', 'created', 'done'], storage)
    expect(loadCollapsedEpicSubsections(storage)).toEqual(['created', 'done'])

    const collapsed = toggleEpicSubsection(['created'], 'in_progress')
    expect(collapsed).toEqual(['created', 'in_progress'])
    expect(toggleEpicSubsection(collapsed, 'created')).toEqual(['in_progress'])
  })
})

describe('EpicSubsections', () => {
  const columns: Column[] = [
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null, verify: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null, verify: null },
  ]
  const data: Pick<BoardData, 'epics' | 'columns' | 'tasks'> = {
    columns,
    epics: [
      { ...makeEpic(1, 'Draft Created Epic'), color: '#10b981', draft: [{ title: 'Draft task', description: '', blockedBy: [] }] },
      { ...makeEpic(2, 'In Progress Epic'), color: '#ef4444' },
    ],
    tasks: [
      makeTask({ id: 10, column_id: 1, epic_id: 2 }),
      makeTask({ id: 11, column_id: 2, epic_id: 2, archived_at: '2026-01-01T00:00:00Z' }),
    ],
  }

  it('renders collapsible headers, indicators, counts, and hides rows when collapsed', () => {
    const html = renderToStaticMarkup(
      createElement(EpicSubsections, {
        data,
        enabledStatuses: ['created', 'ready', 'in_progress', 'done'],
        collapsedStatuses: ['created'],
        epicFilter: 2,
        onToggleCollapse: () => {},
        onSelectEpic: () => {},
        onEditEpic: () => {},
      }),
    )

    // Collapsed 'Created' subsection: header visible with ▸, count 1, aria-expanded="false", row hidden
    expect(html).toMatch(/<button[^>]*aria-expanded="false"[^>]*>.*▸.*Created.*1<\/span><\/button>/)
    expect(html).not.toContain('Draft Created Epic')

    // Expanded 'In progress' subsection: header visible with ▾, count 1, aria-expanded="true", row visible
    expect(html).toMatch(/<button[^>]*aria-expanded="true"[^>]*>.*▾.*In progress.*1<\/span><\/button>/)
    expect(html).toContain('In Progress Epic')
    expect(html).toContain('background:#ef4444')
    // Counts all tasks for the epic including archived tasks (1 done / 2 total)
    expect(html).toContain('1/2')
    // The epic row's task list keeps each card's board-local number
    expect(html).toContain('#10 Task 10')
    expect(html).toContain('#11 Task 11')
    // Selected highlight and edit button
    expect(html).toContain('bg-neutral-200 dark:bg-neutral-800')
    expect(html).toContain('title="Edit epic"')
    expect(html).toContain('✎')
  })

  it('renders ✨ for draft epics when expanded', () => {
    const html = renderToStaticMarkup(
      createElement(EpicSubsections, {
        data,
        enabledStatuses: ['created'],
        collapsedStatuses: [],
        epicFilter: null,
        onToggleCollapse: () => {},
        onSelectEpic: () => {},
        onEditEpic: () => {},
      }),
    )

    expect(html).toContain('Draft Created Epic')
    expect(html).toContain('background:#10b981')
    expect(html).toContain('✨')
  })
})

describe('epic attention & unread UI', () => {
  const columns: Column[] = [
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null, verify: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null, verify: null },
  ]

  it('derives getEpicAttention priority across epic and task questions, failures, and updates', () => {
    const base = makeEpic(1, 'Auth')
    expect(getEpicAttention(base, [])).toBeNull()

    // Epic question takes highest priority
    expect(getEpicAttention({ ...base, attention: 'question' }, [])).toEqual({
      kind: 'question',
      dot: 'bg-amber-500 animate-pulse',
      label: 'Waiting for your answer',
    })

    // Non-archived task question surfaces on the epic row; archived task question does not
    const openQuestionTask = makeTask({ id: 10, column_id: 1, epic_id: 1, attention: 'question' })
    expect(getEpicAttention({ ...base, attention: 'done' }, [openQuestionTask])).toEqual({
      kind: 'question',
      dot: 'bg-amber-500 animate-pulse',
      label: 'A task in this epic is waiting for your answer',
    })
    const archivedQuestionTask = { ...openQuestionTask, archived_at: '2026-01-01T00:00:00Z' }
    expect(getEpicAttention(base, [archivedQuestionTask])).toBeNull()

    // Environment-blocked task, and an epic-level blocked mark
    expect(getEpicAttention(base, [makeTask({ id: 11, column_id: 1, epic_id: 1, attention: 'blocked' })])).toEqual({
      kind: 'blocked',
      dot: 'bg-amber-500',
      label: 'A task in this epic is environment-blocked',
    })
    expect(getEpicAttention({ ...base, attention: 'blocked' }, [])).toEqual({
      kind: 'blocked',
      dot: 'bg-amber-500',
      label: 'A task in this epic is environment-blocked',
    })

    // Failed session
    expect(getEpicAttention({ ...base, attention: 'failed' }, [])).toEqual({
      kind: 'failed',
      dot: 'bg-red-500',
      label: 'Session failed: open epic to see why',
    })

    // Done: draft ready vs lifecycle/brainstorm update
    expect(
      getEpicAttention(
        { ...base, attention: 'done', draft: [{ title: 'T1', description: '', blockedBy: [] }] },
        [],
      ),
    ).toEqual({
      kind: 'done',
      dot: 'bg-green-500',
      label: 'Breakdown ready to review',
    })
    expect(getEpicAttention({ ...base, attention: 'done' }, [])).toEqual({
      kind: 'done',
      dot: 'bg-green-500',
      label: 'Unread epic update',
    })
  })

  it('chooses epicSelectAction so questions, failures, drafts, and 0-task specs open EpicDialog', () => {
    const base = makeEpic(1, 'Auth')
    expect(epicSelectAction(undefined, false)).toBe('none')
    expect(epicSelectAction(base, true)).toBe('none')
    expect(epicSelectAction({ ...base, attention: 'question' }, true)).toBe('open_dialog')
    expect(epicSelectAction({ ...base, attention: 'failed' }, true)).toBe('open_dialog')
    expect(epicSelectAction({ ...base, attention: 'blocked' }, true)).toBe('open_dialog')
    expect(
      epicSelectAction(
        { ...base, attention: 'done', draft: [{ title: 'T', description: '', blockedBy: [] }] },
        true,
      ),
    ).toBe('open_dialog')
    expect(epicSelectAction({ ...base, attention: 'done' }, false)).toBe('open_dialog')
    expect(epicSelectAction({ ...base, attention: 'done' }, true)).toBe('mark_seen')
  })

  it('keeps unread or selected Done epics visible even when Done is unchecked in status filter', () => {
    const unreadDone = { ...makeEpic(4, 'Finished Epic'), attention: 'done' as const }
    const readDone = makeEpic(5, 'Old Done Epic')
    const data: Pick<BoardData, 'epics' | 'columns' | 'tasks'> = {
      columns,
      epics: [unreadDone, readDone],
      tasks: [
        makeTask({ id: 40, column_id: 2, epic_id: 4 }),
        makeTask({ id: 50, column_id: 2, epic_id: 5 }),
      ],
    }

    const withUnread = groupEpicsByStatus(data, DEFAULT_EPIC_STATUSES)
    expect(withUnread.map((s) => [s.status, s.epics.map((e) => e.id)])).toEqual([['done', [4]]])

    const withSelected = groupEpicsByStatus(
      { ...data, epics: [{ ...unreadDone, attention: null }, readDone] },
      DEFAULT_EPIC_STATUSES,
      5,
    )
    expect(withSelected.map((s) => [s.status, s.epics.map((e) => e.id)])).toEqual([['done', [5]]])
  })

  it('renders attention dots on expanded epic rows and collapsed subsection headers', () => {
    const data: Pick<BoardData, 'epics' | 'columns' | 'tasks'> = {
      columns,
      epics: [
        { ...makeEpic(1, 'Asking Epic'), attention: 'question' },
        { ...makeEpic(2, 'Done Epic'), attention: 'done' },
      ],
      tasks: [makeTask({ id: 20, column_id: 2, epic_id: 2 })],
    }

    const expandedHtml = renderToStaticMarkup(
      createElement(EpicSubsections, {
        data,
        enabledStatuses: DEFAULT_EPIC_STATUSES,
        collapsedStatuses: [],
        epicFilter: null,
        onToggleCollapse: () => {},
        onSelectEpic: () => {},
        onEditEpic: () => {},
      }),
    )
    expect(expandedHtml).toContain('aria-label="Waiting for your answer"')
    expect(expandedHtml).toContain('bg-amber-500 animate-pulse')
    // Unread Done epic is still rendered even though DEFAULT_EPIC_STATUSES excludes 'done'
    expect(expandedHtml).toContain('Done Epic')
    expect(expandedHtml).toContain('aria-label="Unread epic update"')
    expect(expandedHtml).toContain('bg-green-500')

    const collapsedHtml = renderToStaticMarkup(
      createElement(EpicSubsections, {
        data,
        enabledStatuses: DEFAULT_EPIC_STATUSES,
        collapsedStatuses: ['created', 'done'],
        epicFilter: null,
        onToggleCollapse: () => {},
        onSelectEpic: () => {},
        onEditEpic: () => {},
      }),
    )
    expect(collapsedHtml).not.toContain('Asking Epic')
    expect(collapsedHtml).not.toContain('Done Epic')
    expect(collapsedHtml).toContain('aria-label="Waiting for your answer"')
    expect(collapsedHtml).toContain('aria-label="Unread epic update"')
  })
})

describe('resolveOverviewOpen', () => {
  const board = (id: number): Board => ({
    id,
    name: `board ${id}`,
    repo_path: `/board-${id}`,
    base_branch: 'main',
    finish_mode: 'merge', verification_required: 0, verification_checks: []
  })

  it('routes a card to its own board and the requested card id', () => {
    const card = { kind: 'task' as const, id: 42, board: board(2) }
    expect(resolveOverviewOpen(card, 1)).toEqual({
      kind: 'task',
      id: 42,
      boardId: 2,
      switchesBoard: true
    })
  })

  it('routes an epic from another board, and keeps the current board when they match', () => {
    const epic = { kind: 'epic' as const, id: 7, board: board(3) }
    expect(resolveOverviewOpen(epic, 1)).toEqual({
      kind: 'epic',
      id: 7,
      boardId: 3,
      switchesBoard: true
    })
    expect(resolveOverviewOpen(epic, 3)).toEqual({
      kind: 'epic',
      id: 7,
      boardId: 3,
      switchesBoard: false
    })
  })

  const dataFor = (id: number, extra: Partial<BoardData> = {}): BoardData => ({
    board: board(id),
    columns: [],
    tasks: [],
    epics: [],
    ...extra
  })

  it('waits for the owning board before opening a card, then reports it missing if it is gone', () => {
    const target = resolveOverviewOpen({ kind: 'task', id: 42, board: board(2) }, 1)
    expect(pendingOverviewOpen(target, dataFor(1))).toEqual({ status: 'wait' })
    expect(pendingOverviewOpen(target, dataFor(2))).toEqual({ status: 'missing' })
    expect(pendingOverviewOpen(target, dataFor(2, {
      tasks: [makeTask({ id: 42, column_id: 1, epic_id: null })]
    }))).toEqual({ status: 'open', kind: 'task', id: 42 })
  })

  it('waits for the owning board before opening an epic from another board', () => {
    const target = resolveOverviewOpen({ kind: 'epic', id: 7, board: board(3) }, 1)
    expect(pendingOverviewOpen(target, dataFor(2))).toEqual({ status: 'wait' })
    expect(pendingOverviewOpen(target, dataFor(3))).toEqual({ status: 'missing' })
    expect(pendingOverviewOpen(target, dataFor(3, {
      epics: [makeEpic(7, 'Epic')]
    }))).toEqual({ status: 'open', kind: 'epic', id: 7 })
    expect(pendingOverviewOpen(null, dataFor(3))).toEqual({ status: 'wait' })
  })
})

describe('boardSummaries', () => {
  const board = (id: number): Board => ({
    id,
    name: `board ${id}`,
    repo_path: `/board-${id}`,
    base_branch: 'main',
    finish_mode: 'merge', verification_required: 0, verification_checks: []
  })

  const item = (boardId: number, id: number, attention: Attention, section: OverviewSection): OverviewTaskItem => ({
    kind: 'task',
    id,
    board: board(boardId),
    title: `task ${id}`,
    section,
    column: null,
    attention,
    detail: null,
    live: false,
    status: 'idle',
    task: makeTask({ id, column_id: 1, epic_id: null, board_id: boardId }),
    runs: []
  })

  const overview = (items: OverviewResponse['items']): OverviewResponse => ({
    items,
    boards: [1, 2].map((id) => ({ board: board(id), columns: [], tasks: [], epics: [] }))
  })

  it('counts each board\'s attention and questions from the same unified items', () => {
    const res = overview([
      item(1, 1, 'question', 'needs'),
      item(1, 2, 'failed', 'failed'),
      item(2, 3, 'done', 'finished')
    ])
    expect(boardSummaries(res)).toMatchObject([
      { id: 1, attention: 2, questions: 1 },
      { id: 2, attention: 1, questions: 0 }
    ])
  })

  it('gives every board one row of counts, in the Overview response order', () => {
    expect(boardSummaries(overview([])).map((b) => b.id)).toEqual([1, 2])
  })

  it('the per-board badges add up to the Overview badge in the sidebar (one source of truth)', () => {
    const res = overview([
      item(1, 1, 'question', 'needs'),
      item(1, 2, 'failed', 'failed'),
      item(2, 3, 'done', 'finished')
    ])
    const boards = boardSummaries(res)
    const html = renderToStaticMarkup(
      createElement(Sidebar, {
        boards,
        boardId: 1,
        view: 'board',
        overview: res,
        onSelect: () => {},
        onNewBoard: () => {}
      })
    )
    // Overview badge first, then one per board: the totals are exactly the items, counted once.
    const counts = [...html.matchAll(/data-attention-count="(\d+)"/g)].map((m) => Number(m[1]))
    expect(counts).toEqual([3, 2, 1])
    expect(counts.slice(1).reduce((a, b) => a + b, 0)).toBe(counts[0])
    expect(counts[0]).toBe(res.items.filter((i) => i.attention !== null).length)
  })
})
