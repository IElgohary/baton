/**
 * Which workflow (lane) a card belongs to. These functions only pick the id; the repository looks the workflow up and
 * checks that it is on the card's board. `null` means "no workflow".
 */

/** A workflow must be on the card's board. */
export function assertWorkflowOnBoard(workflow: { board_id: number }, boardId: number): void {
  if (workflow.board_id !== boardId) throw new Error('Workflow is on another board')
}

/**
 * A new card's workflow. `requested` undefined: the column's workflow, else the board's default. `null`: none. An id:
 * that id.
 */
export function workflowForNewTask(
  requested: number | null | undefined,
  column: { workflow_id?: number | null },
  defaultWorkflowId: number | null
): number | null {
  if (requested !== undefined) return requested
  return column.workflow_id ?? defaultWorkflowId
}

/**
 * A moved card's workflow. An explicit `requested` id or `null` wins. With `undefined`, the target's workflow wins when
 * the card leaves the shared Backlog or has none; otherwise the card keeps its own, then takes the target's, then the
 * board's default.
 */
export function workflowForMovedTask(input: {
  requested: number | null | undefined
  task: { workflow_id?: number | null }
  sourceSharedRole: string | null
  target: { workflow_id?: number | null }
  defaultWorkflowId: number | null
}): number | null {
  const { requested, task, sourceSharedRole, target, defaultWorkflowId } = input
  if (requested !== undefined) return requested
  if (target.workflow_id != null && (sourceSharedRole === 'backlog' || task.workflow_id == null)) return target.workflow_id
  return task.workflow_id ?? target.workflow_id ?? defaultWorkflowId
}
