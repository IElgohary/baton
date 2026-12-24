import type { ReactNode } from 'react'
import type { BoardSummary } from '../../../shared/board/types'
import type { OverviewResponse } from '../../../shared/overview/types'
import { TONE } from '../ui/tones'

export type View = 'overview' | 'board' | 'prs' | 'analytics' | 'settings'

/** A count bubble: amber when something waits for an answer, quiet otherwise. */
function Count({ n, urgent, title }: { n: number; urgent: boolean; title?: string }) {
  if (!n) return null
  return (
    <span data-attention-count={n} title={title} className={`rounded-full px-1.5 text-[10px] leading-4 font-semibold ${urgent ? `${TONE.attention.dot} text-white` : 'bg-neutral-300 text-neutral-700 dark:bg-neutral-700 dark:text-neutral-200'}`}>
      {n}
    </span>
  )
}

/** Quiet play bubble: how much work is moving right now. Hidden when nothing is running. */
function RunningCount({ n }: { n: number }) {
  if (!n) return null
  const label = `${n} running or queued ${n === 1 ? 'card' : 'cards'} or live ${n === 1 ? 'session' : 'sessions'}`
  return (
    <span data-running-count={n} title={label} aria-label={label}
      className="flex items-center gap-0.5 rounded-full bg-neutral-200 px-1.5 text-[10px] leading-4 font-semibold text-neutral-600 dark:bg-neutral-800 dark:text-neutral-300">
      <span aria-hidden="true">▶</span>{n}
    </span>
  )
}

/** How many cards are running/queued plus epics whose session is live. */
export const runningCount = (overview: OverviewResponse) =>
  overview.items.filter((i) => (i.kind === 'task' ? i.status === 'running' || i.status === 'queued' : i.live)).length

interface Props {
  mobileOpen?: boolean
  onClose?: () => void
  boards: BoardSummary[]
  boardId: number | null
  view: View
  overview: OverviewResponse
  onSelect: (view: View, boardId?: number) => void
  onNewBoard: () => void
  onSearch?: () => void
  /** The selected board's epic list, shown under it while on the board view. */
  epics?: ReactNode
}

const IS_MAC = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')

/** Overview, boards (the selected one opens its Board / Pull requests pages), epics, settings. */
export function Sidebar({ boards, boardId, view, overview, onSelect, onNewBoard, onSearch, epics, mobileOpen, onClose }: Props) {
  const current = (v: View, id?: number) => (view === v && (id === undefined || id === boardId) ? 'page' : undefined)
  const attention = overview.items.filter((i) => i.attention !== null).length
  const questions = overview.items.filter((i) => i.attention === 'question').length

  return (
    <aside id="workspace-navigation" className={`${mobileOpen ? 'flex' : 'hidden'} mobile-drawer fixed inset-y-0 left-0 z-40 w-[min(340px,88vw)] shrink-0 flex-col gap-4 overflow-y-auto border-r border-neutral-200 bg-neutral-50 p-3 dark:border-neutral-800 dark:bg-neutral-900 md:static md:z-auto md:flex md:w-60 md:bg-neutral-100/60 md:dark:bg-neutral-900/40`}>
      <div className="flex items-center justify-between px-2 pt-1 text-sm font-semibold">Baton<button className="btn-ghost md:hidden" aria-label="Close navigation" onClick={onClose}>✕</button></div>

      <div className="flex flex-col gap-0.5">
        {onSearch && (
          <button type="button" className="nav-item text-neutral-500 dark:text-neutral-400" onClick={onSearch} title={`Search tickets and sessions (${IS_MAC ? '⌘K' : 'Ctrl+K'})`}>
            <span className="flex-1">Search…</span>
            <kbd className="rounded border border-neutral-300 px-1 text-[10px] leading-4 text-neutral-500 dark:border-neutral-700">{IS_MAC ? '⌘K' : 'Ctrl+K'}</kbd>
          </button>
        )}
        <button className="nav-item" aria-current={current('overview')} onClick={() => onSelect('overview')}>
          <span className="flex-1">Overview</span>
          <Count n={attention} urgent={questions > 0} title={questions ? `${questions} waiting for your answer` : undefined} />
          <RunningCount n={runningCount(overview)} />
        </button>

        <button className="nav-item" aria-current={current('analytics')} onClick={() => onSelect('analytics')}>
          <span className="flex-1">Analytics</span>
        </button>
      </div>

      <nav className="flex flex-col gap-0.5">
        <div className="nav-heading mb-1">
          <span className="flex-1">Boards</span>
          <button title="New board: choose a git repository" className="text-base leading-none hover:text-neutral-900 dark:hover:text-neutral-100" onClick={onNewBoard}>+</button>
        </div>
        {boards.map((b) => {
          const open = b.id === boardId && (view === 'board' || view === 'prs')
          return (
            <div key={b.id}>
              <button className="nav-item" title={b.repo_path} aria-current={open && view === 'board' ? 'page' : undefined}
                onClick={() => onSelect('board', b.id)}>
                <span className="flex-1 truncate">{b.name}</span>
                <Count n={b.attention} urgent={b.questions > 0} />
              </button>
              {open && (
                <button className="nav-item mt-0.5 pl-5 text-xs" aria-current={current('prs', b.id)} onClick={() => onSelect('prs', b.id)}>
                  Pull requests
                </button>
              )}
            </div>
          )
        })}
        {!boards.length && <p className="px-2 text-xs text-neutral-500">No boards yet.</p>}
      </nav>

      {epics}

      <div className="flex-1" />
      <button className="nav-item" aria-current={current('settings')} onClick={() => onSelect('settings')}>Settings</button>
    </aside>
  )
}
