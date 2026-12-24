import { useState } from 'react'
import type { AnalyticsGroup } from '../../../shared/usage/analytics'
import type { BoardSummary } from '../../../shared/board/types'
import type { AnalyticsNavAction, AnalyticsPath } from './analytics-navigation'
import { UsageAtGlance } from './UsageAtGlance'

const CARD_PAGE_SIZE = 5

export function CardUsageList({ groups, boards, path, onNavigate }: {
  groups: AnalyticsGroup[]; boards: BoardSummary[]; path: AnalyticsPath; onNavigate: (action: AnalyticsNavAction) => void
}) {
  const [page, setPage] = useState(0)
  const cards = groups.filter((group) => group.ticketId !== null)
  if (cards.length === 0) return <p className="text-sm text-neutral-500">No card usage in this selection.</p>
  const current = Math.min(page, Math.ceil(cards.length / CARD_PAGE_SIZE) - 1)
  const start = current * CARD_PAGE_SIZE
  const visible = cards.slice(start, start + CARD_PAGE_SIZE)
  return <>
    <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">{visible.map((group) => <li key={group.key} className="py-3">
      {(group.boardId ?? path.boardId) ? <button className="mb-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400" onClick={() => onNavigate({ type: 'openTicket', boardId: group.boardId ?? path.boardId, ticketId: group.ticketId!, ticketTitle: group.ticketTitle })}>
        {path.scope === 'global' && <span>{boards.find((board) => board.id === group.boardId)?.name ?? `Project #${group.boardId}`} · </span>}{group.ticketTitle ?? `Deleted card #${group.ticketId}`}
      </button> : <p className="mb-1 font-medium">{group.ticketTitle ?? `Deleted card #${group.ticketId}`}</p>}
      <UsageAtGlance rollup={group.totals} />
    </li>)}</ul>
    {cards.length > CARD_PAGE_SIZE && <div className="mt-3 flex items-center gap-2 text-xs text-neutral-500">
      <span className="flex-1">Showing {start + 1}–{start + visible.length} of {cards.length} cards</span>
      <button type="button" className="btn" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</button>
      <button type="button" className="btn" disabled={start + CARD_PAGE_SIZE >= cards.length} onClick={() => setPage(current + 1)}>Next</button>
    </div>}
  </>
}
