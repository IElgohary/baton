import { useCallback, useEffect, useRef, useState } from 'react'
import type { BoardData, BoardSummary, EpicStatus, HarnessInfo, InboxItem, OverviewResponse } from '../../shared/types'
import { call, onPush } from './api'
import { Board } from './Board'
import { EpicDialog } from './EpicDialog'
import {
  EpicStatusFilter,
  loadEpicStatuses,
  saveEpicStatuses,
  toggleEpicStatus,
} from './epicStatusFilter'
import {
  EpicSubsections,
  epicSelectAction,
  loadCollapsedEpicSubsections,
  saveCollapsedEpicSubsections,
  toggleEpicSubsection,
} from './epicSubsections'
import { Overview } from './Inbox'
import { PrsView } from './PrsView'
import { Settings } from './Settings'
import { Sidebar, type View } from './Sidebar'

const LAST_BOARD = 'lastBoardId'
const store = {
  get: () => { try { return Number(localStorage.getItem(LAST_BOARD)) || null } catch { return null } },
  set: (id: number) => { try { localStorage.setItem(LAST_BOARD, String(id)) } catch { /* ignore */ } }
}

export function App() {
  const [boards, setBoards] = useState<BoardSummary[]>([])
  const [boardId, setBoardId] = useState<number | null>(store.get())
  const [data, setData] = useState<BoardData | null>(null)
  const [view, setView] = useState<View>('board')
  const [inbox, setInbox] = useState<InboxItem[]>([])
  const [overview, setOverview] = useState<OverviewResponse>({ items: [], activeEpics: [], boards: [] })
  /** An epic to open once its board has loaded (from the Overview). */
  const [epicToOpen, setEpicToOpen] = useState<number | null>(null)
  const [openTaskId, setOpenTaskId] = useState<number | null>(null)
  const [harnesses, setHarnesses] = useState<HarnessInfo[]>([])
  const [error, setError] = useState<string | null>(null)
  const [epicFilter, setEpicFilter] = useState<number | null>(null)
  const [editEpic, setEditEpic] = useState<number | null>(null)
  const [epicStatuses, setEpicStatuses] = useState<EpicStatus[]>(() => loadEpicStatuses())
  const [collapsedSubsections, setCollapsedSubsections] = useState<EpicStatus[]>(() =>
    loadCollapsedEpicSubsections(),
  )
  const handleToggleEpicStatus = useCallback((status: EpicStatus) => {
    setEpicStatuses((prev) => {
      const next = toggleEpicStatus(prev, status)
      saveEpicStatuses(next)
      return next
    })
  }, [])
  const handleToggleSubsection = useCallback((status: EpicStatus) => {
    setCollapsedSubsections((prev) => {
      const next = toggleEpicSubsection(prev, status)
      saveCollapsedEpicSubsections(next)
      return next
    })
  }, [])
  useEffect(() => { setEpicFilter(null); setEditEpic(null) }, [boardId])
  useEffect(() => {
    if (epicToOpen && data?.epics.some((e) => e.id === epicToOpen)) { setEditEpic(epicToOpen); setEpicToOpen(null) }
  }, [data, epicToOpen])
  useEffect(() => { // the filtered epic was deleted
    if (epicFilter && data && !data.epics.some((e) => e.id === epicFilter)) setEpicFilter(null)
  }, [data, epicFilter])

  /** Run an IPC call, surfacing failures in the error bar. */
  const act = useCallback(<T,>(p: Promise<T>) => p.catch((e: Error) => { setError(e.message); return undefined }), [])

  const handleSelectEpic = useCallback((id: number) => {
    setEpicFilter(id)
    const epic = data?.epics.find((e) => e.id === id)
    const hasTasks = data?.tasks.some((t) => t.epic_id === id) ?? false
    const action = epicSelectAction(epic, hasTasks)
    if (action === 'open_dialog') setEditEpic(id)
    else if (action === 'mark_seen') act(call('seenEpic', id))
  }, [data, act])

  // Refreshes overlap (a burst of 'changed' pushes): only the latest may apply, or an older board state wins.
  const latest = useRef(0)
  const refresh = useCallback(async () => {
    const n = ++latest.current
    const [list, items, summary] = await Promise.all([call('listBoards'), call('listInbox'), call('listOverview')])
    if (n !== latest.current) return
    setBoards(list)
    setInbox(items)
    setOverview(summary)
    const id = list.some((b) => b.id === boardId) ? boardId : list[0]?.id ?? null
    if (id !== boardId) setBoardId(id)
    const board = id ? await call('getBoard', id) : null
    if (n === latest.current) setData(board)
  }, [boardId])

  useEffect(() => { act(refresh()) }, [refresh, act])
  useEffect(() => onPush((e) => { if (e.type === 'changed') act(refresh()) }), [refresh, act])
  useEffect(() => { if (boardId) store.set(boardId) }, [boardId])

  const loadHarnesses = useCallback(async (refresh = false) => {
    const list = await act(call('listHarnesses', refresh))
    if (list) setHarnesses(list)
  }, [act])
  useEffect(() => { loadHarnesses() }, [loadHarnesses])

  async function newBoard() {
    const id = await act(call('newBoard'))
    if (id) { setBoardId(id); setView('board') }
  }

  return (
    <div className="flex h-full">
      <Sidebar boards={boards} boardId={boardId} view={view} inbox={inbox} onNewBoard={newBoard}
        onSelect={(v, id) => { if (id !== undefined) setBoardId(id); setView(v) }}
        epics={data && view === 'board' && (
          <div className="flex flex-col gap-0.5">
            <div className="nav-heading mb-1">
              <span className="flex-1">Epics</span>
              <span className="mr-2 flex"><EpicStatusFilter selected={epicStatuses} onToggle={handleToggleEpicStatus} /></span>
              <button title="New epic" className="text-base leading-none hover:text-neutral-900 dark:hover:text-neutral-100"
                onClick={async () => {
                  const id = await act(call('createEpic', data.board.id, 'New epic'))
                  if (id) setEditEpic(id)
                }}>+</button>
            </div>
            <button className="nav-item" aria-current={epicFilter === null ? 'page' : undefined} onClick={() => setEpicFilter(null)}>
              All tasks
            </button>
            <EpicSubsections
              data={data}
              enabledStatuses={epicStatuses}
              collapsedStatuses={collapsedSubsections}
              epicFilter={epicFilter}
              onToggleCollapse={handleToggleSubsection}
              onSelectEpic={handleSelectEpic}
              onEditEpic={setEditEpic}
            />
          </div>
        )} />

      <main className="flex min-w-0 flex-1 flex-col">
        {error && (
          <div className="flex items-start gap-2 bg-red-100 px-4 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
            <span className="flex-1 whitespace-pre-wrap">{error}</span>
            <button onClick={() => setError(null)}>✕</button>
          </div>
        )}
        {view === 'overview' ? (
          <Overview overview={overview} details={inbox} harnesses={harnesses} act={act} onOpen={(i) => {
            setBoardId(i.board.id)
            setView('board')
            if (i.kind === 'task') setOpenTaskId(i.id)
            else setEpicToOpen(i.id)
          }} />
        ) : view === 'settings' ? (
          <Settings harnesses={harnesses} reload={loadHarnesses} act={act} />
        ) : view === 'prs' && data ? (
          <PrsView board={data.board} tasks={data.tasks} harnesses={harnesses} onOpenTask={(id) => { setOpenTaskId(id); setView('board') }} />
        ) : data ? (
          <Board data={data} setData={setData} harnesses={harnesses} act={act} epicFilter={epicFilter} enabledStatuses={epicStatuses} initialOpenTask={openTaskId} onInitialOpenTaskHandled={() => setOpenTaskId(null)} />
        ) : (
          <div className="m-auto text-center text-sm text-neutral-500">
            <p className="mb-3">No boards yet. A board points at a local git repository.</p>
            <button className="btn-primary" onClick={newBoard}>Choose a repository</button>
          </div>
        )}
      </main>
      {(() => {
        const epic = data?.epics.find((e) => e.id === editEpic)
        return epic && <EpicDialog key={epic.id} epic={epic} columns={data?.columns ?? []} harnesses={harnesses} act={act} onClose={() => setEditEpic(null)} />
      })()}
    </div>
  )
}
