/** A column as far as route rules are concerned: where it is, and which lane (workflow) owns it. */
export interface RouteColumn {
  board_id: number
  workflow_id?: number | null
}

/**
 * A route may stay in the same lane or reach a shared column (`workflow_id` null); it may never jump into another
 * lane. `null` means "stay" and is always allowed. `target` is the routed-to column, or undefined when it doesn't exist.
 * `kind` names the stage in the message ("Agent" or "Script").
 */
export function assertValidRoute(from: RouteColumn, route: number | null, target: RouteColumn | undefined, kind: string): void {
  if (route === null) return
  if (!target || target.board_id !== from.board_id) throw new Error(`${kind} route ${route} is not a column on this board`)
  // A shared column may route anywhere on its board; an exclusive stage may only stay in its lane or reach shared.
  if (from.workflow_id != null && target.workflow_id != null && target.workflow_id !== from.workflow_id) {
    throw new Error(`${kind} route ${route} belongs to another workflow`)
  }
}
