import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { DEFAULT_EPIC_STATUSES } from '../../shared/epicStatus'
import type { BoardData, Column, Epic, Task } from '../../shared/types'
import {
  EPIC_STATUS_FILTER_KEY,
  EpicStatusFilter,
  filterEpicsByStatus,
  loadEpicStatuses,
  saveEpicStatuses,
  toggleEpicStatus,
  type StorageLike,
} from './epicStatusFilter'
import {
  COLLAPSED_EPIC_SUBSECTIONS_KEY,
  EpicSubsections,
  groupEpicsByStatus,
  loadCollapsedEpicSubsections,
  saveCollapsedEpicSubsections,
  toggleEpicSubsection,
} from './epicSubsections'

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
    draft: null,
  }
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'column_id' | 'epic_id'>): Task {
  return {
    board_id: 1,
    title: `Task ${overrides.id}`,
    description: '',
    position: overrides.id,
    status: 'idle',
    branch: null,
    pr_url: null,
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
    harness: null,
    model: null,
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
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null },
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
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null },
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
    { id: 1, board_id: 1, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null },
    { id: 2, board_id: 1, name: 'Done', position: 1, is_done: 1, finish_on_enter: 0, trigger: null },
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
