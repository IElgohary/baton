import type { Task } from '../../../shared/board/types'

/** The panel's tabs. */
export type CardTab = 'overview' | 'activity' | 'artifacts' | 'changes' | 'browser'

/** Whether a press on `target` should close the panel: not inside it, not on a card, not in a dialog on top. */
export function closesPanel(target: Element | null, panel: Pick<Node, 'contains'> | null): boolean {
  if (!target || panel?.contains(target)) return false
  return !target.closest('[data-card], [aria-modal="true"]')
}

/** Statuses where the latest session is what you want to see first. */
export const ACTIVITY_FIRST: Task['status'][] = ['queued', 'running', 'waiting', 'failed']

/** PR context belongs to the Changes tab and only exists for cards linked to a PR. */
export function shouldLoadPrDetails(tab: CardTab, prNumber: number | null | undefined): boolean {
  return tab === 'changes' && prNumber != null
}
