import { STOCK_BUILD_PROMPT, STOCK_PLAN_PROMPT, STOCK_REVIEW_PROMPT } from '../../shared/board/workflowTemplates'
import { ADHOC_PROMPT } from '../../shared/board/columns'
import type { SharedColumnRole, Trigger } from '../../shared/board/types'

export interface DefaultColumn {
  name: string
  is_done?: number
  finish_on_enter?: number
  trigger?: Trigger
  failBack?: true
  shared_role?: SharedColumnRole
  review_role?: 'review' | 'pr-review'
  build_role?: 'build'
}

/** Default columns for a new board. Triggers use `harness` (the first registered one). Each ⚡ column sends successes to the next
 * column; a `failBack` column sends failures to the previous one (a failed review goes back to Build). */
export function defaultColumns(harness: string): DefaultColumn[] {
  const t = (permission: Trigger['permission'], prompt: string): Trigger =>
    ({ harness, model: '', permission, prompt, onSuccess: null, onFailure: null })
  return [
    { name: 'Backlog', shared_role: 'backlog' },
    { name: 'Plan', trigger: t('read', STOCK_PLAN_PROMPT) },
    { name: 'Build', build_role: 'build', trigger: t('full', STOCK_BUILD_PROMPT) },
    { name: 'Review', failBack: true, review_role: 'review', trigger: t('read', STOCK_REVIEW_PROMPT) },
    // Done is where cards finish: reaching it finishes them.
    { name: 'Done', is_done: 1, finish_on_enter: 1, shared_role: 'done' },
    // Where verify cards and one-off tasks wait. Last on purpose: auto-start moves cards to the next ⚡ column to
    // the right of Backlog, which must stay Plan.
    { name: 'Ad-hoc', trigger: t('full', ADHOC_PROMPT) }
  ]
}

/** The index of the default workflow's entry: Plan, or the first exclusive column when there is no Plan. */
export function defaultEntryIndex(cols: readonly DefaultColumn[]): number {
  const planIndex = cols.findIndex((c) => !c.shared_role && c.name === 'Plan')
  return planIndex >= 0 ? planIndex : Math.max(0, cols.findIndex((c) => !c.shared_role))
}

/**
 * The persisted trigger of default column `i`, with its routes chained on the created column ids: on success the next
 * column, and a `failBack` column sends failures to the previous one. `null` for a column without a trigger.
 */
export function defaultTrigger(cols: readonly DefaultColumn[], ids: readonly number[], i: number): Trigger | null {
  const c = cols[i]
  if (!c.trigger) return null
  return { ...c.trigger, onSuccess: ids[i + 1] ?? null, onFailure: c.failBack ? ids[i - 1] ?? null : null }
}
