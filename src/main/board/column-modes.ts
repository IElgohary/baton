import type { Trigger } from '../../shared/board/types'
import type { ColumnScript } from '../../shared/verification/types'

/**
 * A column runs an agent or a script, never both, and a script column never finishes cards on entry. Checked on the
 * column's final state, so a mode switch that sets both sides of a patch is judged as one change.
 */
export function assertColumnModes(trigger: Trigger | null, script: ColumnScript | null, finishOnEnter: boolean): void {
  if (trigger && script) throw new Error('A column cannot both run an agent and a script')
  if (script && finishOnEnter) throw new Error('A script column cannot finish cards on entry')
}
