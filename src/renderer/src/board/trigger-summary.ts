import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { Trigger } from '../../../shared/board/types'
import { modelLabel } from '../../../shared/harnesses/effort'

/** A column's agent line: harness, model with its effort, and permission. */
export const triggerSummary = (t: Pick<Trigger, 'harness' | 'model' | 'effort' | 'permission'>, harnesses: Pick<HarnessInfo, 'id' | 'name'>[]): string =>
  `${harnesses.find((h) => h.id === t.harness)?.name ?? t.harness} · ${modelLabel(t.model, t.effort)} · ${t.permission === 'read' ? 'read-only' : 'full-auto'}`
