import type { BoardData, Column, Task, Workflow } from '../../../shared/board/types'
import type { Epic, EpicStatus } from '../../../shared/epics/types'
import { deriveEpicStatuses } from '../../../shared/epics/epicStatus'
import { laneColumnOrder, laneColumns, orderedWorkflows, sharedColumn } from '../../../shared/board/workflows'

/** A column's cards in order. Archived cards are hidden and not part of the ordering (same as the main process). */
export const tasksIn = (tasks: Task[], columnId: number) =>
  tasks.filter((t) => t.column_id === columnId && !t.archived_at).sort((a, b) => a.position - b.position)
export const archivedIn = (tasks: Task[], columnId: number) =>
  tasks.filter((t) => t.column_id === columnId && t.archived_at).sort((a, b) => b.archived_at!.localeCompare(a.archived_at!) || b.id - a.id)

/** Same reordering the main process does, applied locally so the drop doesn't flicker. */
export function moveLocal(tasks: Task[], id: number, columnId: number, index: number): Task[] {
  const moved = tasks.find((t) => t.id === id)!
  const target = tasksIn(tasks, columnId).filter((t) => t.id !== id)
  target.splice(index, 0, { ...moved, column_id: columnId })
  const source = moved.column_id === columnId ? [] : tasksIn(tasks, moved.column_id).filter((t) => t.id !== id)
  const updated = new Map([...target.map((t, i) => ({ ...t, position: i })), ...source.map((t, i) => ({ ...t, position: i }))]
    .map((t) => [t.id, t]))
  return tasks.map((t) => updated.get(t.id) ?? t)
}

/** Filter board tasks for display: selected epic shows all its tasks; All tasks keeps unassigned tasks and filters assigned tasks by enabled epic statuses. */
export function visibleTasks(
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>,
  epicFilter: number | null,
  enabledStatuses: readonly EpicStatus[],
): Task[] {
  if (epicFilter !== null) return data.tasks.filter((t) => t.epic_id === epicFilter)
  const statusMap = deriveEpicStatuses(data)
  const enabled = new Set(enabledStatuses)
  return data.tasks.filter((t) => t.epic_id === null || enabled.has(statusMap.get(t.epic_id)!))
}

/** Columns in display order: original board order for one lane, grouped/shared order when lanes are shown. */
export function columnDisplayOrder(columns: Column[], workflows: Workflow[], laneFilter: number | null): Column[] {
  if (workflows.length <= 1) return [...columns].sort((a, b) => a.position - b.position || a.id - b.id)
  if (laneFilter !== null) return laneColumnOrder(columns, laneFilter)
  const backlog = sharedColumn(columns, 'backlog')
  const done = sharedColumn(columns, 'done')
  return [
    ...(backlog ? [backlog] : []),
    ...orderedWorkflows(workflows, columns).flatMap((w) => laneColumns(columns, w.id)),
    ...(done ? [done] : [])
  ]
}

/** Per-card extras: its epic and its board's name (for the number's tooltip). */
export type Meta = Map<number, { epic?: Epic; boardName?: string }>
