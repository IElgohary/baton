import type { Attention } from '../../shared/board/types'
import type { OverviewSection } from '../../shared/overview/types'

/** The order of the Overview's sections, top to bottom. */
export const SECTION_ORDER: OverviewSection[] = ['needs', 'failed', 'finished', 'running', 'active']

/**
 * The section an Overview item appears in. Attention wins over running/active; only the remaining running cards and
 * live epics reach the fallbacks.
 */
export function sectionOf(item: { kind: 'task' | 'epic'; attention: Attention | null }): OverviewSection {
  if (item.attention === 'question' || item.attention === 'blocked') return 'needs'
  if (item.attention === 'failed') return 'failed'
  if (item.attention === 'done') return 'finished'
  return item.kind === 'task' ? 'running' : 'active'
}

/** Sort order of Overview items: by section, then board id, then item id. */
export function compareOverviewItems(
  a: { section: OverviewSection; board: { id: number }; id: number },
  b: { section: OverviewSection; board: { id: number }; id: number }
): number {
  return SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section)
    || a.board.id - b.board.id || a.id - b.id
}
