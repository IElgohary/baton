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
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Created<\/button>/)
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Ready<\/button>/)
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="true"[^>]*>In progress<\/button>/)
    expect(defaultHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>Done<\/button>/)

    const emptyHtml = renderToStaticMarkup(
      createElement(EpicStatusFilter, {
        selected: [],
        onToggle: () => {},
      }),
    )
    expect(emptyHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>Created<\/button>/)
    expect(emptyHtml).toMatch(/<button[^>]*aria-pressed="false"[^>]*>Done<\/button>/)
  })
})
