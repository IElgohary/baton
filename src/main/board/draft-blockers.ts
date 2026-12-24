/**
 * The blockers of draft task `index` that count: unique integers pointing at an earlier task in the draft (0 to
 * index - 1), in first-seen order. Anything else (self, later, negative, fractional) is dropped.
 */
export function draftBlockers(blockedBy: readonly number[], index: number): number[] {
  return [...new Set(blockedBy)].filter((b) => Number.isInteger(b) && b >= 0 && b < index)
}
