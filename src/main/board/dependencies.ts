/** A task as far as dependency rules are concerned. */
export interface DependencyTask {
  id: number
  board_id: number
}

/**
 * Whether `blocker` may block `task`: not itself, on the same board, and not already depending on `task`, directly or
 * through a chain of blockers. `blockersOf` maps a task id to the ids that block it (missing means none). Walks every
 * reachable blocker once, so it terminates even when the stored data already contains a cycle.
 */
export function assertBlockerAllowed(
  task: DependencyTask,
  blocker: DependencyTask & { title: string },
  blockersOf: ReadonlyMap<number, readonly number[]>
): void {
  if (blocker.id === task.id) throw new Error('A task cannot block itself')
  if (blocker.board_id !== task.board_id) throw new Error('Blocker is on another board')
  // Cycle: task must not be reachable from the blocker by following blocked_by edges.
  const seen = new Set<number>()
  const stack = [blocker.id]
  while (stack.length) {
    const x = stack.pop()!
    if (x === task.id) throw new Error(`"${blocker.title}" already depends on this task`)
    if (!seen.has(x)) {
      seen.add(x)
      stack.push(...(blockersOf.get(x) ?? []))
    }
  }
}
