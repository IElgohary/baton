import { useCallback, useEffect, useState } from 'react'
import type { BoardData, BoardSummary } from '../../../shared/board/types'
import type { EpicStatus } from '../../../shared/epics/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { OverviewItem, OverviewResponse } from '../../../shared/overview/types'
import { call, onPush } from './api'
import { AnalyticsView } from '../usage/AnalyticsView'
import { Board, type OpenTaskRequest } from '../board/Board'
import { EpicDialog } from '../epics/EpicDialog'
import {
  EpicStatusFilter,
  loadEpicStatuses,
  saveEpicStatuses,
  toggleEpicStatus,
} from '../epics/epicStatusFilter'
import {
  EpicSubsections,
  epicSelectAction,
  loadCollapsedEpicSubsections,
  saveCollapsedEpicSubsections,
  toggleEpicSubsection,
} from '../epics/epicSubsections'
import { Overview } from '../overview/Overview'
import { createOverviewLoader, refetchesOn } from '../overview/overviewRefresh'
import { PrsView } from '../review/PrsView'
import { SearchModal } from '../search/SearchModal'
import { Settings } from '../settings/Settings'
import { Sidebar, type View } from './Sidebar'

const LAST_BOARD = 'lastBoardId'
const store = {
  get: () => { try { return Number(localStorage.getItem(LAST_BOARD)) || null } catch { return null } },
  set: (id: number) => { try { localStorage.setItem(LAST_BOARD, String(id)) } catch { /* ignore */ } }
}

/** What "Open" on an Overview or Search row asks the shell to show. */
export interface OverviewOpenTarget {
  kind: OverviewItem['kind']
  id: number
  boardId: number
  /** The item lives on another board, so the shell must select it before opening the dialog. */
  switchesBoard: boolean
  deepLink?: Omit<OpenTaskRequest, 'taskId'>
}

/** Overview rows carry their owning board, so Open can route a card or epic across boards. */
export function resolveOverviewOpen(
  item: { kind: OverviewItem['kind']; id: number; board: OverviewItem['board'] },
  selectedBoardId: number | null,
): OverviewOpenTarget {
  const boardId = item.board.id
  return { kind: item.kind, id: item.id, boardId, switchesBoard: boardId !== selectedBoardId }
}

/**
 * A requested Overview dialog is only ready once its owning board is the loaded one: opening the card id on the
 * old board would consume and clear the request. Reports whether the item is missing from that board too.
 */
export function pendingOverviewOpen(
  target: OverviewOpenTarget | null,
  data: BoardData | null,
): { status: 'wait' } | { status: 'missing' } | { status: 'open'; kind: OverviewItem['kind']; id: number } {
  if (!target || data?.board.id !== target.boardId) return { status: 'wait' }
  const found = target.kind === 'task'
    ? data.tasks.some((t) => t.id === target.id)
    : data.epics.some((e) => e.id === target.id)
  return found ? { status: 'open', kind: target.kind, id: target.id } : { status: 'missing' }
}

/**
 * The sidebar's per-board badges, derived from the same unified items as the Overview page's sections:
 * one source of truth, so a board's count can never disagree with what the page lists.
 */
export function boardSummaries(overview: OverviewResponse): BoardSummary[] {
  return overview.boards.map(({ board }) => {
    const waiting = overview.items.filter((i) => i.board.id === board.id && i.attention !== null)
    return {
      ...board,
      attention: waiting.length,
      questions: waiting.filter((i) => i.attention === 'question').length
    }
  })
}

export function App() {
  const [boardId, setBoardId] = useState<number | null>(store.get())
  const [data, setData] = useState<BoardData | null>(null)
  const [view, setView] = useState<View>('board')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [overview, setOverview] = useState<OverviewResponse>({ items: [], boards: [] })
  /** A card or epic to open once its board's data is the one on screen (from the Overview or Search). */
  const [pendingOpen, setPendingOpen] = useState<OverviewOpenTarget | null>(null)
  const [openTaskTarget, setOpenTaskTarget] = useState<OpenTaskRequest | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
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
  useEffect(() => { setEpicFilter(null); setEditEpic(null); setOpenTaskTarget(null) }, [boardId])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setSearchOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // Only route the requested dialog once the owning board is actually loaded. Passing a task id to the old
  // board would make Board consume and clear it before the switch completes.
  useEffect(() => {
    if (!pendingOpen) return
    const result = pendingOverviewOpen(pendingOpen, data)
    if (result.status === 'wait') return
    if (result.status === 'missing') { setPendingOpen(null); return }
    if (result.kind === 'task') setOpenTaskTarget({ taskId: result.id, ...pendingOpen.deepLink })
    else setEditEpic(result.id)
    setPendingOpen(null)
  }, [data, pendingOpen])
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

  // Refreshes overlap (a burst of 'changed' pushes): only the latest may apply, or an older state wins.
  const [loadOverview] = useState(() => createOverviewLoader<OverviewResponse>())
  const refresh = useCallback(async () => {
    // One call returns the complete Overview, including every board's data.
    await loadOverview(() => call('listOverview'), (next) => {
      setOverview(next)
      const id = next.boards.some((b) => b.board.id === boardId) ? boardId : next.boards[0]?.board.id ?? null
      if (id !== boardId) setBoardId(id)
      setData(next.boards.find((b) => b.board.id === id) ?? null)
    })
  }, [boardId, loadOverview])

  useEffect(() => { act(refresh()) }, [refresh, act])
  useEffect(() => onPush((e) => { if (refetchesOn(e)) act(refresh()) }), [refresh, act])
  useEffect(() => { if (boardId) store.set(boardId) }, [boardId])

  const loadHarnesses = useCallback(async (refresh = false) => {
    const list = await act(call('listHarnesses', refresh))
    if (list) setHarnesses(list)
  }, [act])
  useEffect(() => { loadHarnesses() }, [loadHarnesses])

  useEffect(() => {
    if (!drawerOpen) return
    const close = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawerOpen(false) }
    window.addEventListener('keydown', close)
    return () => window.removeEventListener('keydown', close)
  }, [drawerOpen])

  function selectView(v: View, id?: number) {
    setPendingOpen(null)
    setOpenTaskTarget(null)
    if (id !== undefined) setBoardId(id)
    setView(v)
    setDrawerOpen(false)
  }

  async function newBoard() {
    const id = await act(call('newBoard'))
    if (id) selectView('board', id)
  }

  // The sidebar's board summaries come from the same Overview response: no separate listBoards call.
  const boards = boardSummaries(overview)

  function openFromOverview(item: OverviewItem) {
    const target = resolveOverviewOpen(item, boardId)
    setPendingOpen(target)
    setEditEpic(null)
    setOpenTaskTarget(null)
    setBoardId(target.boardId)
    setView('board')
  }

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      {drawerOpen && <button className="fixed inset-0 z-30 bg-black/40 md:hidden" aria-label="Close navigation" onClick={() => setDrawerOpen(false)} />}
      <Sidebar mobileOpen={drawerOpen} onClose={() => setDrawerOpen(false)} boards={boards} boardId={boardId} view={view} overview={overview} onNewBoard={newBoard}
        onSearch={() => { setDrawerOpen(false); setSearchOpen(true) }}
        onSelect={selectView}
        epics={data && view === 'board' && (
          <div className="flex flex-col gap-0.5">
            <div className="nav-heading mb-1">
              <span className="flex-1">Epics</span>
              <span className="mr-2 flex"><EpicStatusFilter selected={epicStatuses} onToggle={handleToggleEpicStatus} /></span>
              <button title="New epic" className="text-base leading-none hover:text-neutral-900 dark:hover:text-neutral-100"
                onClick={async () => {
                  const id = await act(call('createEpic', data.board.id, 'New epic'))
                  if (id) { setDrawerOpen(false); setEditEpic(id) }
                }}>+</button>
            </div>
            <button className="nav-item" aria-current={epicFilter === null ? 'page' : undefined} onClick={() => { setEpicFilter(null); setDrawerOpen(false) }}>
              All tasks
            </button>
            <EpicSubsections
              data={data}
              enabledStatuses={epicStatuses}
              collapsedStatuses={collapsedSubsections}
              epicFilter={epicFilter}
              onToggleCollapse={handleToggleSubsection}
              onSelectEpic={(id) => { handleSelectEpic(id); setDrawerOpen(false) }}
              onEditEpic={(id) => { setEditEpic(id); setDrawerOpen(false) }}
            />
          </div>
        )} />

      <header className="mobile-app-header flex shrink-0 items-center justify-between gap-3 border-b border-neutral-200 bg-white px-4 py-2 dark:border-neutral-800 dark:bg-neutral-900 md:hidden">
        <div className="flex min-w-0 items-center gap-2">
          <span className="text-base font-bold tracking-tight">Baton</span>
        </div>
        <button className="btn-ghost ml-auto shrink-0" onClick={() => setSearchOpen(true)}>Search</button>
        <button className="btn flex shrink-0 items-center gap-2" aria-expanded={drawerOpen} aria-controls="workspace-navigation" onClick={() => setDrawerOpen(true)}>
          <span aria-hidden="true">☰</span> Boards{view === 'board' ? ' & epics' : ''}
        </button>
      </header>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {error && (
          <div role="alert" className="mobile-error flex items-start gap-2 bg-red-100 px-4 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
            <span className="min-w-0 flex-1 break-words whitespace-pre-wrap">{error}</span>
            <button className="btn-ghost" aria-label="Dismiss error" onClick={() => setError(null)}>✕</button>
          </div>
        )}
        {view === 'overview' ? (
          <Overview overview={overview} harnesses={harnesses} act={act} onOpen={openFromOverview} />
        ) : view === 'settings' ? (
          <Settings harnesses={harnesses} reload={loadHarnesses} act={act} />
        ) : view === 'analytics' ? (
          <AnalyticsView boards={boards} harnesses={harnesses} act={act} />
        ) : view === 'prs' && data ? (
          <PrsView board={data.board} tasks={data.tasks} harnesses={harnesses} onOpenTask={(id) => { setOpenTaskTarget({ taskId: id }); setView('board') }} />
        ) : data ? (
          <Board onBrowseEpics={() => setDrawerOpen(true)} data={data} setData={setData} harnesses={harnesses} act={act} epicFilter={epicFilter} enabledStatuses={epicStatuses} initialOpenTask={openTaskTarget} onInitialOpenTaskHandled={() => setOpenTaskTarget(null)} onOpenEpic={setEditEpic} />
        ) : (
          <div className="m-auto text-center text-sm text-neutral-500">
            <p className="mb-3">No boards yet. A board points at a local git repository.</p>
            <button className="btn-primary" onClick={newBoard}>Choose a repository</button>
          </div>
        )}
      </main>
      <nav aria-label="Main navigation" className="mobile-bottom-nav grid shrink-0 grid-cols-5 border-t border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900 md:hidden">
        {([{ id: 'board', label: 'Board', icon: 'board' }, { id: 'overview', label: 'Overview', icon: 'inbox' }, { id: 'prs', label: 'PRs', icon: 'prs' }, { id: 'analytics', label: 'Analytics', icon: 'analytics' }, { id: 'settings', label: 'Settings', icon: 'settings' }] as const).map((item) => (
          <button key={item.id} type="button" aria-current={view === item.id ? 'page' : undefined}
            disabled={item.id === 'prs' && !data}
            className="mobile-nav-item relative flex flex-col items-center justify-center gap-1 py-2 text-xs font-medium text-neutral-500 disabled:opacity-40"
            onClick={() => selectView(item.id)}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {item.icon === 'board' && <><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m6-16v16"/></>}
              {item.icon === 'inbox' && <><path d="M4 4h16l2 10v5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-5z"/><path d="M2 14h6l2 3h4l2-3h6"/></>}
              {item.icon === 'prs' && <><circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="19" r="2"/><path d="M6 7v10m12 0V9a4 4 0 0 0-4-4h-2m2-2-2 2 2 2"/></>}
              {item.icon === 'analytics' && <><path d="M3 3v18h18M7 17v-5m5 5V8m5 9V5"/></>}
              {item.icon === 'settings' && <><circle cx="12" cy="12" r="3"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2"/><circle cx="12" cy="12" r="8"/></>}
            </svg>
            {item.label}
            {item.id === 'overview' && overview.items.some((i) => i.attention !== null) && <span className={`absolute top-1 left-[calc(50%+9px)] rounded-full px-1.5 text-[10px] text-white ${overview.items.some((i) => i.attention === 'question') ? 'bg-amber-600' : 'bg-indigo-600'}`}>{overview.items.filter((i) => i.attention !== null).length}</span>}
          </button>
        ))}
      </nav>
      {searchOpen && (
        <SearchModal
          harnesses={harnesses}
          boardId={boardId}
          boardName={boards.find((b) => b.id === boardId)?.name ?? null}
          onClose={() => setSearchOpen(false)}
          onOpenTask={(target) => {
            setSearchOpen(false)
            const deepLink = {
              tab: target.tab,
              runId: target.runId,
              artifactName: target.artifactName,
              nonce: Date.now()
            }
            if (data?.board.id === target.boardId) {
              setPendingOpen(null)
              setOpenTaskTarget({ taskId: target.taskId, ...deepLink })
              setView('board')
            } else {
              setPendingOpen({
                kind: 'task',
                id: target.taskId,
                boardId: target.boardId,
                switchesBoard: true,
                deepLink
              })
              setEditEpic(null)
              setOpenTaskTarget(null)
              setBoardId(target.boardId)
              setView('board')
            }
          }}
          onOpenEpic={(targetBoardId, epicId) => {
            setSearchOpen(false)
            if (data?.board.id === targetBoardId && data.epics.some((e) => e.id === epicId)) {
              setPendingOpen(null)
              setEditEpic(epicId)
              setView('board')
            } else {
              setPendingOpen({
                kind: 'epic',
                id: epicId,
                boardId: targetBoardId,
                switchesBoard: targetBoardId !== boardId
              })
              setEditEpic(null)
              setOpenTaskTarget(null)
              setBoardId(targetBoardId)
              setView('board')
            }
          }}
        />
      )}
      {(() => {
        const epic = data?.epics.find((e) => e.id === editEpic)
        return epic && <EpicDialog key={epic.id} epic={epic} columns={data?.columns ?? []} tasks={data?.tasks ?? []} workflows={data?.workflows ?? []} harnesses={harnesses} act={act}
          onOpenTask={(taskId) => { setOpenTaskTarget({ taskId }); setView('board') }} onClose={() => setEditEpic(null)} />
      })()}
    </div>
  )
}
