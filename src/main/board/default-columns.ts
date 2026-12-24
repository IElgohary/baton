import { STOCK_BUILD_PROMPT, STOCK_PLAN_PROMPT, STOCK_REVIEW_PROMPT } from '../../shared/board/workflowTemplates'
import { ADHOC_PROMPT } from '../../shared/board/columns'
import type { SharedColumnRole, Trigger } from '../../shared/board/types'

/** Default columns for a new board. Triggers use `harness` (the first registered one). Each ⚡ column sends successes to the next
 * column; a `failBack` column sends failures to the previous one (a failed review goes back to Build). */
export function defaultColumns(harness: string): { name: string; is_done?: number; trigger?: Trigger; failBack?: true; shared_role?: SharedColumnRole }[] {
  const t = (permission: Trigger['permission'], prompt: string): Trigger =>
    ({ harness, model: '', permission, prompt, onSuccess: null, onFailure: null })
  return [
    { name: 'Backlog', shared_role: 'backlog' },
    { name: 'Plan', trigger: t('read', STOCK_PLAN_PROMPT) },
    { name: 'Build', trigger: t('full', STOCK_BUILD_PROMPT) },
    { name: 'Review', failBack: true, trigger: t('read', STOCK_REVIEW_PROMPT) },
    { name: 'Done', is_done: 1, shared_role: 'done' },
    // Where verify cards and one-off tasks wait. Last on purpose: auto-start moves cards to the next ⚡ column to
    // the right of Backlog, which must stay Plan.
    { name: 'Ad-hoc', trigger: t('full', ADHOC_PROMPT) }
  ]
}
