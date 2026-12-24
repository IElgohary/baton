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

  async function newBoard() {
    const id = await act(call('newBoard'))
    if (id) { setPendingOpen(null); setBoardId(id); setView('board') }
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
    <div className="flex h-full">
      <Sidebar boards={boards} boardId={boardId} view={view} overview={overview} onNewBoard={newBoard}
        onSearch={() => setSearchOpen(true)}
        onSelect={(v, id) => {
          setPendingOpen(null)
          setOpenTaskTarget(null)
          if (id !== undefined) setBoardId(id)
          setView(v)
        }}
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
          <Overview overview={overview} harnesses={harnesses} act={act} onOpen={openFromOverview} />
        ) : view === 'settings' ? (
          <Settings harnesses={harnesses} reload={loadHarnesses} act={act} />
        ) : view === 'analytics' ? (
          <AnalyticsView boards={boards} act={act} />
        ) : view === 'prs' && data ? (
          <PrsView board={data.board} tasks={data.tasks} harnesses={harnesses} onOpenTask={(id) => { setOpenTaskTarget({ taskId: id }); setView('board') }} />
        ) : data ? (
          <Board data={data} setData={setData} harnesses={harnesses} act={act} epicFilter={epicFilter} enabledStatuses={epicStatuses} initialOpenTask={openTaskTarget} onInitialOpenTaskHandled={() => setOpenTaskTarget(null)} />
        ) : (
          <div className="m-auto text-center text-sm text-neutral-500">
            <p className="mb-3">No boards yet. A board points at a local git repository.</p>
            <button className="btn-primary" onClick={newBoard}>Choose a repository</button>
          </div>
        )}
      </main>
      {searchOpen && (
        <SearchModal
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
        return epic && <EpicDialog key={epic.id} epic={epic} columns={data?.columns ?? []} workflows={data?.workflows ?? []} harnesses={harnesses} act={act} onClose={() => setEditEpic(null)} />
      })()}
    </div>
  )
}
