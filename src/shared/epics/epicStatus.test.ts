import { describe, expect, test } from 'vitest'
import {
  DEFAULT_EPIC_STATUSES,
  EPIC_STATUSES,
  EPIC_STATUS_LABELS,
  deriveEpicStatus,
  deriveEpicStatuses,
  isEpicStatus,
} from './epicStatus'
import type { Column, Task, TaskStatus } from '../board/types'
import type { Epic } from './types'

function makeColumn(overrides: Partial<Column> & Pick<Column, 'id' | 'position'>): Column {
  return {
    board_id: 1,
    name: `Col ${overrides.id}`,
    is_done: 0,
    finish_on_enter: 0,
    trigger: null,
    verify: null,
    ...overrides,
  }
}

function makeTask(overrides: Partial<Task> & Pick<Task, 'id' | 'column_id'>): Task {
  return {
    board_id: 1,
    number: overrides.id,
    epic_id: null,
    title: `Task ${overrides.id}`,
    description: '',
    position: 0,
    status: 'idle',
    branch: null,
    worktree_path: null,
    pr_url: null,
    pr_number: null,
    finished_at: null,
    archived_at: null,
    artifacts: 0,
    blocked_by: [],
    blocked: false,
    resolved: false,
    auto_start: 0,
    merge_base: null,
    finish_error: null,
    attention: null,
    failure_bounces: 0,
    blocker: null,
    harness: null,
    model: null,
    pr_comment_drafts: null,
    ...overrides,
  }
}

function makeEpic(overrides: Partial<Epic> & Pick<Epic, 'id'>): Epic {
  return {
    board_id: 1,
    title: `Epic ${overrides.id}`,
    description: '',
    color: '#000000',
    worktree_path: null,
    draft: null,
    attention: null,
    ...overrides,
  }
}

describe('epicStatus constants and type guard', () => {
  test('exports expected constants and labels', () => {
    expect(EPIC_STATUSES).toEqual(['created', 'ready', 'in_progress', 'done'])
    expect(EPIC_STATUS_LABELS).toEqual({
      created: 'Created',
      ready: 'Ready',
      in_progress: 'In progress',
      done: 'Done',
    })
    expect(DEFAULT_EPIC_STATUSES).toEqual(['created', 'ready', 'in_progress'])
  })

  test('isEpicStatus validates EpicStatus values', () => {
    for (const status of EPIC_STATUSES) {
      expect(isEpicStatus(status)).toBe(true)
    }
    expect(isEpicStatus('unknown')).toBe(false)
    expect(isEpicStatus('')).toBe(false)
    expect(isEpicStatus(null)).toBe(false)
    expect(isEpicStatus(undefined)).toBe(false)
    expect(isEpicStatus(123)).toBe(false)
    expect(isEpicStatus({})).toBe(false)
  })
})

describe('deriveEpicStatus', () => {
  const colBacklog = makeColumn({ id: 1, position: 0, name: 'Backlog', is_done: 0 })
  const colDoing = makeColumn({ id: 2, position: 1, name: 'Doing', is_done: 0 })
  const colDone = makeColumn({ id: 3, position: 2, name: 'Done', is_done: 1 })
  const columns = [colBacklog, colDoing, colDone]

  test('returns "created" when 0 tasks belong to the epic (ignoring unassigned and other epics)', () => {
    const tasks = [
      makeTask({ id: 1, column_id: colBacklog.id, epic_id: null }),
      makeTask({ id: 2, column_id: colDoing.id, epic_id: 99 }),
    ]
    expect(deriveEpicStatus(1, columns, tasks)).toBe('created')
  })

  test('returns "created" in deriveEpicStatuses whether epic.draft is null or non-null', () => {
    const epicNoDraft = makeEpic({ id: 1, draft: null })
    const epicWithDraft = makeEpic({
      id: 2,
      draft: [
        {
          title: 'Draft task',
          description: 'desc',
          blockedBy: [],
        },
      ],
    })
    const result = deriveEpicStatuses({
      epics: [epicNoDraft, epicWithDraft],
      columns,
      tasks: [],
    })
    expect(result.get(1)).toBe('created')
    expect(result.get(2)).toBe('created')
  })

  test('returns "ready" when all tasks are untouched in the first column', () => {
    const tasks = [
      makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1 }),
      makeTask({ id: 2, column_id: colBacklog.id, epic_id: 1 }),
    ]
    expect(deriveEpicStatus(1, columns, tasks)).toBe('ready')
  })

  test('sorts columns by position ascending internally', () => {
    const unsortedColumns = [colDone, colDoing, colBacklog]
    const tasks = [makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1 })]
    expect(deriveEpicStatus(1, unsortedColumns, tasks)).toBe('ready')
  })

  test('returns "in_progress" when any task has status !== "idle"', () => {
    const nonIdleStatuses: TaskStatus[] = ['queued', 'running', 'waiting', 'succeeded', 'failed']
    for (const status of nonIdleStatuses) {
      const tasks = [
        makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1 }),
        makeTask({ id: 2, column_id: colBacklog.id, epic_id: 1, status }),
      ]
      expect(deriveEpicStatus(1, columns, tasks)).toBe('in_progress')
    }
  })

  test('returns "in_progress" when any task has branch !== null', () => {
    const tasks = [
      makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1, branch: 'feat/x' }),
    ]
    expect(deriveEpicStatus(1, columns, tasks)).toBe('in_progress')
  })

  test('returns "in_progress" when any task is moved to a later non-done column', () => {
    const tasks = [
      makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1 }),
      makeTask({ id: 2, column_id: colDoing.id, epic_id: 1 }),
    ]
    expect(deriveEpicStatus(1, columns, tasks)).toBe('in_progress')
  })

  test('a combined card waiting for parked cards leaves the epic ready', () => {
    const parked = makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1 })
    const combined = makeTask({ id: 2, column_id: colBacklog.id, epic_id: 1, uses_epic_context: true, status: 'queued', blocked: true })
    expect(deriveEpicStatus(1, columns, [parked, combined])).toBe('ready')
    expect(deriveEpicStatus(1, columns, [parked, { ...combined, blocked: false, status: 'running' }])).toBe('in_progress')
  })

  test('returns "in_progress" when any task has pr_url or finished_at set', () => {
    const fields: Array<Partial<Task>> = [
      { pr_url: 'https://github.com/org/repo/pull/1' },
      { finished_at: '2026-01-02T00:00:00Z' },
    ]
    for (const field of fields) {
      const tasks = [makeTask({ id: 1, column_id: colBacklog.id, epic_id: 1, ...field })]
      expect(deriveEpicStatus(1, columns, tasks)).toBe('in_progress')
    }
  })

  test('returns "in_progress" for partially completed epics', () => {
    const tasks = [
      makeTask({ id: 1, column_id: colDone.id, epic_id: 1 }),
      makeTask({ id: 2, column_id: colBacklog.id, epic_id: 1 }),
    ]
    expect(deriveEpicStatus(1, columns, tasks)).toBe('in_progress')
  })

  test('returns "done" when every task in the epic is in a done column', () => {
    const tasks = [
      makeTask({ id: 1, column_id: colDone.id, epic_id: 1 }),
      makeTask({ id: 2, column_id: colDone.id, epic_id: 1 }),
    ]
    expect(deriveEpicStatus(1, columns, tasks)).toBe('done')
  })

  test('includes archived tasks (archived_at !== null) when deriving done status', () => {
    const allArchivedDone = [
      makeTask({ id: 1, column_id: colDone.id, epic_id: 1, archived_at: '2026-01-03T00:00:00Z' }),
    ]
    expect(deriveEpicStatus(1, columns, allArchivedDone)).toBe('done')

    const mixedArchivedAndActiveDone = [
      makeTask({ id: 1, column_id: colDone.id, epic_id: 1, archived_at: '2026-01-03T00:00:00Z' }),
      makeTask({ id: 2, column_id: colDone.id, epic_id: 1, archived_at: null }),
    ]
    expect(deriveEpicStatus(1, columns, mixedArchivedAndActiveDone)).toBe('done')
  })
})

describe('deriveEpicStatuses', () => {
  test('derives statuses for multiple epics on a board', () => {
    const col1 = makeColumn({ id: 1, position: 0, is_done: 0 })
    const col2 = makeColumn({ id: 2, position: 1, is_done: 0 })
    const col3 = makeColumn({ id: 3, position: 2, is_done: 1 })

    const epics = [
      makeEpic({ id: 10 }),
      makeEpic({ id: 20 }),
      makeEpic({ id: 30 }),
      makeEpic({ id: 40 }),
    ]
    const tasks = [
      // Epic 10: no tasks -> created
      // Epic 20: untouched in col1 -> ready
      makeTask({ id: 1, column_id: col1.id, epic_id: 20 }),
      // Epic 30: moved to col2 -> in_progress
      makeTask({ id: 2, column_id: col2.id, epic_id: 30 }),
      // Epic 40: archived in col3 -> done
      makeTask({ id: 3, column_id: col3.id, epic_id: 40, archived_at: '2026-01-04T00:00:00Z' }),
      // Unassigned task ignored
      makeTask({ id: 4, column_id: col2.id, epic_id: null }),
    ]

    const result = deriveEpicStatuses({
      epics,
      columns: [col3, col1, col2],
      tasks,
    })

    expect(result).toEqual(
      new Map([
        [10, 'created'],
        [20, 'ready'],
        [30, 'in_progress'],
        [40, 'done'],
      ]),
    )
  })
})
