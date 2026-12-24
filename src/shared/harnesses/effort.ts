import type { Task, Trigger } from '../board/types'

/**
 * A reasoning-effort value. '' means the harness default. Anything else becomes a CLI argument, so it must be a
 * plain word that cannot start with '-' or contain spaces. The levels are not checked against a list: the CLIs
 * change theirs, and a saved level that is no longer listed must stay valid.
 */
export const isEffort = (value: unknown): value is string =>
  value === '' || (typeof value === 'string' && /^[a-z][a-z0-9_-]{0,31}$/i.test(value))

/** A model with its effort, e.g. `opus · high effort`. The effort is shown only when it is not the default. */
export const modelLabel = (model: string, effort: string | null | undefined): string =>
  `${model || 'default model'}${effort ? ` · ${effort} effort` : ''}`

/**
 * The effort a card's run uses: the card's own effort, else the trigger's when it runs the same harness, else the
 * harness default ('').
 */
export function effectiveEffort(
  task: Pick<Task, 'effort'>,
  trigger: Pick<Trigger, 'harness' | 'effort'> | null | undefined,
  harnessId: string,
): string {
  return task.effort || (trigger && harnessId === trigger.harness ? trigger.effort ?? '' : '')
}
