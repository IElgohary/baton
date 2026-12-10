import type { ReactNode } from 'react'
import type { BoardSummary, InboxItem } from '../../shared/types'
import { TONE } from './status'

export type View = 'inbox' | 'board' | 'prs' | 'analytics' | 'settings'

/** A count bubble: amber when something waits for an answer, quiet otherwise. */
function Count({ n, urgent, title }: { n: number; urgent: boolean; title?: string }) {
  if (!n) return null
  return (
    <span title={title} className={`rounded-full px-1.5 text-[10px] leading-4 font-semibold ${urgent ? `${TONE.attention.dot} text-white` : 'bg-neutral-300 text-neutral-700 dark:bg-neutral-700 dark:text-neutral-200'}`}>
      {n}
    </span>
  )
}

interface Props {
  boards: BoardSummary[]
  boardId: number | null
  view: View
  inbox: InboxItem[]
  onSelect: (view: View, boardId?: number) => void
  onNewBoard: () => void
  /** The selected board's epic list, shown under it while on the board view. */
  epics?: ReactNode
}

/** Inbox, boards (the selected one opens its Board / Pull requests pages), epics, settings. */
export function Sidebar({ boards, boardId, view, inbox, onSelect, onNewBoard, epics }: Props) {
  const current = (v: View, id?: number) => (view === v && (id === undefined || id === boardId) ? 'page' : undefined)
  const questions = inbox.filter((i) => i.attention === 'question').length

  return (
    <aside className="flex w-60 shrink-0 flex-col gap-4 overflow-y-auto border-r border-neutral-200 bg-neutral-100/60 p-3 dark:border-neutral-800 dark:bg-neutral-900/40">
      <div className="px-2 pt-1 text-sm font-semibold">Baton</div>

      <button className="nav-item" aria-current={current('inbox')} onClick={() => onSelect('inbox')}>
        <span className="flex-1">Inbox</span>
        <Count n={inbox.length} urgent={questions > 0} title={questions ? `${questions} waiting for your answer` : undefined} />
      </button>

      <button className="nav-item" aria-current={current('analytics')} onClick={() => onSelect('analytics')}>
        <span className="flex-1">Analytics</span>
      </button>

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
