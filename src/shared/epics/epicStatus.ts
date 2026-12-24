import type { BoardData, Column, Task } from '../board/types'
import type { EpicStatus } from './types'

export const EPIC_STATUSES = ['created', 'ready', 'in_progress', 'done'] as const

export const EPIC_STATUS_LABELS: Record<EpicStatus, string> = {
  created: 'Created',
  ready: 'Ready',
  in_progress: 'In progress',
  done: 'Done',
}

export const DEFAULT_EPIC_STATUSES: readonly EpicStatus[] = ['created', 'ready', 'in_progress']

export function isEpicStatus(v: unknown): v is EpicStatus {
  return typeof v === 'string' && (EPIC_STATUSES as readonly string[]).includes(v)
}

function isUnstartedTask(task: Task, firstColumnId: number): boolean {
  if (task.uses_epic_context && task.blocked && !task.branch) return true // the combined card only waits for the others
  return (
    task.column_id === firstColumnId &&
    task.status === 'idle' &&
    task.branch === null &&
    task.pr_url === null &&
    task.finished_at === null
  )
}

/** The one definition of a done card: it sits in a done column and its finish didn't fail. */
export function isTaskDone(task: Pick<Task, 'column_id' | 'finish_error'>, doneColumnIds: ReadonlySet<number>): boolean {
  return doneColumnIds.has(task.column_id) && !task.finish_error
}

function deriveFromPrecomputed(
  epicTasks: readonly Task[],
  doneColumnIds: ReadonlySet<number>,
  firstColumn: Column | undefined,
): EpicStatus {
  if (epicTasks.length === 0) {
    return 'created'
  }

  if (epicTasks.every((task) => isTaskDone(task, doneColumnIds))) {
    return 'done'
  }

  if (
    firstColumn &&
    firstColumn.is_done === 0 &&
    epicTasks.every((task) => isUnstartedTask(task, firstColumn.id))
  ) {
    return 'ready'
  }

  return 'in_progress'
}

export function deriveEpicStatus(
  epicId: number,
  columns: readonly Column[],
  tasks: readonly Task[],
): EpicStatus {
  const epicTasks = tasks.filter((task) => task.epic_id === epicId)
  if (epicTasks.length === 0) {
    return 'created'
  }

  const sortedColumns = [...columns].sort((a, b) => a.position - b.position)
  const doneColumnIds = new Set(sortedColumns.filter((col) => col.is_done === 1).map((col) => col.id))
  return deriveFromPrecomputed(epicTasks, doneColumnIds, sortedColumns[0])
}

export function deriveEpicStatuses(
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>,
): Map<number, EpicStatus> {
  const sortedColumns = [...data.columns].sort((a, b) => a.position - b.position)
  const doneColumnIds = new Set(sortedColumns.filter((col) => col.is_done === 1).map((col) => col.id))
  const firstColumn = sortedColumns[0]

  const tasksByEpic = new Map<number, Task[]>()
  for (const task of data.tasks) {
    if (task.epic_id === null) continue
    let list = tasksByEpic.get(task.epic_id)
    if (!list) {
      list = []
      tasksByEpic.set(task.epic_id, list)
    }
    list.push(task)
  }

  const result = new Map<number, EpicStatus>()
  for (const epic of data.epics) {
    const epicTasks = tasksByEpic.get(epic.id) ?? []
    result.set(epic.id, deriveFromPrecomputed(epicTasks, doneColumnIds, firstColumn))
  }
  return result
}
