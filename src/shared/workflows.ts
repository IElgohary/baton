import type { Column, SharedColumnRole, Workflow } from './types'

/** The board's default workflow: the lane whose entry column comes first (or the first created). */
export function defaultWorkflow(
  workflows: readonly Workflow[],
  columns: readonly Pick<Column, 'id' | 'position'>[] = []
): Workflow | undefined {
  if (workflows.length === 0) return undefined
  const position = new Map(columns.map((c) => [c.id, c.position]))
  return [...workflows].sort((a, b) =>
    (position.get(a.entry_column_id) ?? Number.MAX_SAFE_INTEGER) -
    (position.get(b.entry_column_id) ?? Number.MAX_SAFE_INTEGER) || a.id - b.id
  )[0]
}

/** The workflow that owns a column, if it is an exclusive stage. */
export function workflowForColumn(workflows: readonly Workflow[], column: Pick<Column, 'workflow_id'>): Workflow | undefined {
  return column.workflow_id == null ? undefined : workflows.find((w) => w.id === column.workflow_id)
}

/** The workflow whose entry column is `columnId`. */
export function workflowByEntry(workflows: readonly Workflow[], columnId: number): Workflow | undefined {
  return workflows.find((w) => w.entry_column_id === columnId)
}

/** A workflow's exclusive stages, in board order. */
export function laneColumns(columns: readonly Column[], workflowId: number): Column[] {
  return columns.filter((c) => c.workflow_id === workflowId).sort((a, b) => a.position - b.position || a.id - b.id)
}

/** The board's shared column for a role, if it has one. */
export function sharedColumn(columns: readonly Column[], role: SharedColumnRole): Column | undefined {
  return columns.find((c) => c.shared_role === role)
}

/** Workflows ordered by their entry column (the same order their lanes are shown in). */
export function orderedWorkflows(workflows: readonly Workflow[], columns: readonly Column[]): Workflow[] {
  const position = new Map(columns.map((c) => [c.id, c.position]))
  return [...workflows].sort((a, b) =>
    (position.get(a.entry_column_id) ?? Number.MAX_SAFE_INTEGER) -
    (position.get(b.entry_column_id) ?? Number.MAX_SAFE_INTEGER) || a.id - b.id
  )
}

/**
 * The columns shown for one lane: shared Backlog, the lane's exclusive stages, then shared Done.
 * With no lane selected, returns all columns in their original board order (the single-workflow view).
 */
export function laneColumnOrder(columns: readonly Column[], workflowId: number | null): Column[] {
  if (workflowId === null) return [...columns].sort((a, b) => a.position - b.position || a.id - b.id)
  const backlog = sharedColumn(columns, 'backlog')
  const done = sharedColumn(columns, 'done')
  return [
    ...(backlog ? [backlog] : []),
    ...laneColumns(columns, workflowId),
    ...(done ? [done] : [])
  ]
}

/** True when a column is the entry stage of its workflow. */
export function isEntryColumn(workflows: readonly Workflow[], column: Pick<Column, 'id' | 'workflow_id'>): boolean {
  return workflows.some((w) => w.id === column.workflow_id && w.entry_column_id === column.id)
}
