import { type HarnessInfo } from '../../../shared/harnesses/types'
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react'
import type { SearchResult, SearchSubHit } from '../../../shared/search/types'
import { MARK_END, MARK_START } from '../../../shared/search/text'
import { call } from '../app/api'
import { Pill } from '../ui/Pill'
import { StatusBadge } from '../board/StatusBadge'

export interface TaskOpenTarget {
  taskId: number
  boardId: number
  tab?: 'overview' | 'activity' | 'artifacts'
  runId?: number
  artifactName?: string
}

export type SearchSelection =
  | ({ kind: 'task' } & TaskOpenTarget)
  | { kind: 'epic'; boardId: number; epicId: number }

/** Render `\u0001…\u0002` sentinel pairs as `<mark>` elements without HTML parsing. */
export function renderSnippet(text: string): ReactNode {
  if (!text.includes(MARK_START)) return text
  const out: ReactNode[] = []
  let i = 0
  let key = 0
  while (i < text.length) {
    const start = text.indexOf(MARK_START, i)
    if (start < 0) {
      out.push(text.slice(i))
      break
    }
    if (start > i) out.push(text.slice(i, start))
    const end = text.indexOf(MARK_END, start + 1)
    if (end < 0) {
      out.push(text.slice(start + 1))
      break
    }
    out.push(
      <mark key={key++} className="rounded-xs bg-amber-200/80 px-0.5 text-inherit dark:bg-amber-500/35">
        {text.slice(start + 1, end)}
      </mark>
    )
    i = end + 1
  }
  return out
}

function subHitTarget(boardId: number, taskId: number, hit: SearchSubHit): TaskOpenTarget {
  if (hit.kind === 'session') return { boardId, taskId, tab: 'activity', runId: hit.runId }
  if (hit.kind === 'artifact') return { boardId, taskId, tab: 'artifacts', artifactName: hit.artifactName }
  return { boardId, taskId, tab: 'overview' }
}

/** Flatten grouped results into keyboard-navigable selections in visual top-to-bottom order. */
export function flattenSearchSelections(results: readonly SearchResult[]): { key: string; target: SearchSelection }[] {
  const flat: { key: string; target: SearchSelection }[] = []
  for (const r of results) {
    if (r.kind === 'epic') {
      flat.push({ key: `epic-${r.epicId}`, target: { kind: 'epic', boardId: r.boardId, epicId: r.epicId } })
      continue
    }
    flat.push({
      key: `task-${r.taskId}`,
      target: { kind: 'task', boardId: r.boardId, taskId: r.taskId, tab: 'overview' }
    })
    r.hits.forEach((h, idx) => {
      const subKey = h.kind === 'session'
        ? `task-${r.taskId}-run-${h.runId ?? idx}`
        : h.kind === 'artifact'
          ? `task-${r.taskId}-art-${h.artifactName ?? idx}`
          : `task-${r.taskId}-desc-${idx}`
      flat.push({ key: subKey, target: { kind: 'task', ...subHitTarget(r.boardId, r.taskId, h) } })
    })
  }
  return flat
}

interface Props {
  boardId: number | null
  boardName: string | null
  harnesses?: readonly HarnessInfo[]
  initialQuery?: string
  initialResults?: SearchResult[]
  onOpenTask: (target: TaskOpenTarget) => void
  onOpenEpic: (boardId: number, epicId: number) => void
  onClose: () => void
}

export function SearchModal({
  boardId,
  boardName,
  harnesses = [],
  initialQuery = '',
  initialResults = [],
  onOpenTask,
  onOpenEpic,
  onClose
}: Props) {
  const [query, setQuery] = useState(initialQuery)
  const [allBoards, setAllBoards] = useState(boardId === null)
  const [includeArchived, setIncludeArchived] = useState(false)
  const [results, setResults] = useState<SearchResult[]>(initialResults)
  const [loading, setLoading] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const seq = useRef(0)

  const effectiveAllBoards = allBoards || boardId === null

  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  useEffect(() => {
    const q = query.trim()
    const n = ++seq.current
    if (!q) {
      setResults([])
      setLoading(false)
      setActiveIndex(0)
      return
    }
    setLoading(true)
    const timer = setTimeout(() => {
      call('listSearchResults', q, {
        boardId: effectiveAllBoards ? null : boardId,
        includeArchived
      }).then(
        (res) => {
          if (n !== seq.current) return
          setResults(res)
          setActiveIndex(0)
          setLoading(false)
        },
        () => {
          if (n === seq.current) setLoading(false)
        }
      )
    }, 50)
    return () => clearTimeout(timer)
  }, [query, effectiveAllBoards, boardId, includeArchived])

  const selections = useMemo(() => flattenSearchSelections(results), [results])
  const clampedIndex = selections.length === 0 ? -1 : Math.min(activeIndex, selections.length - 1)
  const activeKey = clampedIndex >= 0 ? selections[clampedIndex].key : null

  useEffect(() => {
    if (!activeKey || !listRef.current) return
    const el = listRef.current.querySelector<HTMLElement>(`[data-search-key="${CSS.escape(activeKey)}"]`)
    el?.scrollIntoView({ block: 'nearest' })
  }, [activeKey])

  const activate = (sel: SearchSelection) => {
    if (sel.kind === 'epic') onOpenEpic(sel.boardId, sel.epicId)
    else onOpenTask(sel)
  }

  const onInputKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (selections.length > 0) setActiveIndex((i) => (i + 1) % selections.length)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (selections.length > 0) setActiveIndex((i) => (i - 1 + selections.length) % selections.length)
    } else if (e.key === 'Enter' && clampedIndex >= 0) {
      e.preventDefault()
      activate(selections[clampedIndex].target)
    }
  }

  const indexByKey = useMemo(() => new Map(selections.map((s, i) => [s.key, i])), [selections])

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/40 md:p-6 md:pt-[10vh]" onMouseDown={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Search tickets and sessions"
        onMouseDown={(e) => e.stopPropagation()}
        className="mobile-modal flex h-full max-h-full w-full max-w-2xl flex-col overflow-hidden md:h-auto md:max-h-[75vh] md:rounded-lg border border-neutral-200 bg-white shadow-2xl dark:border-neutral-800 dark:bg-neutral-900"
      >
        <div className="flex flex-col gap-2.5 border-b border-neutral-200 px-4 py-3 dark:border-neutral-800">
          <div className="flex items-center gap-2">
            <span className="text-sm text-neutral-400" aria-hidden="true">⌕</span>
            <input
              ref={inputRef}
              type="text"
              role="searchbox"
              aria-label="Search tickets, sessions, artifacts, and epics"
              placeholder="Search tickets, conversations, artifacts, epics… (or #id)"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={onInputKeyDown}
              className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-neutral-400"
            />
            {query && (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => { setQuery(''); inputRef.current?.focus() }}
                className="rounded px-1.5 py-0.5 text-xs text-neutral-400 hover:bg-neutral-100 hover:text-neutral-700 dark:hover:bg-neutral-800 dark:hover:text-neutral-200"
              >
                ✕
              </button>
            )}
            <kbd className="rounded border border-neutral-200 px-1.5 py-0.5 text-[10px] text-neutral-400 dark:border-neutral-700">Esc</kbd>
          </div>

          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            {boardId !== null && (
              <div className="flex rounded-full bg-neutral-100 p-0.5 dark:bg-neutral-800" role="group" aria-label="Board scope">
                <button
                  type="button"
                  aria-pressed={!effectiveAllBoards}
                  onClick={() => setAllBoards(false)}
                  className={`rounded-full px-2.5 py-0.5 transition-colors ${!effectiveAllBoards ? 'bg-white font-medium text-neutral-900 shadow-2xs dark:bg-neutral-700 dark:text-neutral-100' : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}
                >
                  {boardName ? `Board: ${boardName}` : 'Current board'}
                </button>
                <button
                  type="button"
                  aria-pressed={effectiveAllBoards}
                  onClick={() => setAllBoards(true)}
                  className={`rounded-full px-2.5 py-0.5 transition-colors ${effectiveAllBoards ? 'bg-white font-medium text-neutral-900 shadow-2xs dark:bg-neutral-700 dark:text-neutral-100' : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}
                >
                  All boards
                </button>
              </div>
            )}
            <button
              type="button"
              aria-pressed={includeArchived}
              onClick={() => setIncludeArchived((v) => !v)}
              className={`rounded-full border px-2.5 py-0.5 transition-colors ${includeArchived ? 'border-indigo-300 bg-indigo-50 font-medium text-indigo-700 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300' : 'border-neutral-200 text-neutral-500 hover:text-neutral-800 dark:border-neutral-700 dark:hover:text-neutral-200'}`}
            >
              Include archived
            </button>
            <div className="flex-1" />
            {loading && <span className="text-[11px] text-neutral-400">Searching…</span>}
          </div>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
          {!query.trim() ? (
            <p className="px-3 py-8 text-center text-xs text-neutral-500">
              Type to search ticket titles, descriptions, session conversations, saved artifacts, and epics.
            </p>
          ) : results.length === 0 && !loading ? (
            <p className="px-3 py-8 text-center text-xs text-neutral-500">
              No matches found{!effectiveAllBoards && boardName ? ` on ${boardName}` : ''}{!includeArchived ? ' (archived cards hidden)' : ''}.
            </p>
          ) : (
            <div className="flex flex-col gap-2">
              {results.map((r) => {
                if (r.kind === 'epic') {
                  const eKey = `epic-${r.epicId}`
                  const selected = activeKey === eKey
                  return (
                    <button
                      key={eKey}
                      type="button"
                      data-search-key={eKey}
                      onMouseEnter={() => setActiveIndex(indexByKey.get(eKey) ?? 0)}
                      onClick={() => onOpenEpic(r.boardId, r.epicId)}
                      className={`flex w-full flex-col gap-1 rounded-md border px-3 py-2 text-left transition-colors ${selected ? 'border-indigo-400 bg-indigo-50/70 dark:border-indigo-700 dark:bg-indigo-950/40' : 'border-neutral-200 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-800/50'}`}
                    >
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="size-2.5 shrink-0 rounded-full" style={{ background: r.color }} />
                        <Pill tone="neutral" label="Epic" />
                        <span className="min-w-0 flex-1 truncate font-medium">
                          {r.titleSnippet ? renderSnippet(r.titleSnippet) : r.title}
                        </span>
                        {effectiveAllBoards && <span className="text-xs text-neutral-400">{r.boardName}</span>}
                      </div>
                      {r.snippet && (
                        <div className="truncate pl-4 text-xs text-neutral-500 dark:text-neutral-400">
                          {renderSnippet(r.snippet)}
                        </div>
                      )}
                    </button>
                  )
                }

                const tKey = `task-${r.taskId}`
                const taskSelected = activeKey === tKey
                return (
                  <div
                    key={tKey}
                    className="overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800"
                  >
                    <button
                      type="button"
                      data-search-key={tKey}
                      onMouseEnter={() => setActiveIndex(indexByKey.get(tKey) ?? 0)}
                      onClick={() => onOpenTask({ boardId: r.boardId, taskId: r.taskId, tab: 'overview' })}
                      className={`flex w-full flex-wrap items-center gap-2 px-3 py-2 text-left text-sm transition-colors ${taskSelected ? 'bg-indigo-50/80 dark:bg-indigo-950/45' : 'hover:bg-neutral-50 dark:hover:bg-neutral-800/50'}`}
                    >
                      <StatusBadge status={r.status} />
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {r.titleSnippet ? renderSnippet(r.titleSnippet) : r.title}
                      </span>
                      <span className="text-xs text-neutral-400">#{r.taskNumber ?? r.taskId}</span>
                      {r.prNumber != null && <Pill tone="neutral" label={`PR #${r.prNumber}`} />}
                      {r.archived && <Pill tone="neutral" label="Archived" />}
                      {r.epicTitle && (
                        <span className="flex items-center gap-1 truncate text-xs text-neutral-500">
                          <span className="size-2 shrink-0 rounded-full" style={{ background: r.epicColor ?? '#6366f1' }} />
                          <span className="max-w-28 truncate">{r.epicTitle}</span>
                        </span>
                      )}
                      <span className="text-xs text-neutral-500">{r.columnName}</span>
                      {effectiveAllBoards && <span className="text-xs text-neutral-400">· {r.boardName}</span>}
                    </button>

                    {r.hits.length > 0 && (
                      <div className="divide-y divide-neutral-100 border-t border-neutral-100 bg-neutral-50/50 dark:divide-neutral-800/70 dark:border-neutral-800 dark:bg-neutral-950/40">
                        {r.hits.map((h, idx) => {
                          const subKey = h.kind === 'session'
                            ? `task-${r.taskId}-run-${h.runId ?? idx}`
                            : h.kind === 'artifact'
                              ? `task-${r.taskId}-art-${h.artifactName ?? idx}`
                              : `task-${r.taskId}-desc-${idx}`
                          const subSelected = activeKey === subKey
                          return (
                            <button
                              key={subKey}
                              type="button"
                              data-search-key={subKey}
                              onMouseEnter={() => setActiveIndex(indexByKey.get(subKey) ?? 0)}
                              onClick={() => onOpenTask(subHitTarget(r.boardId, r.taskId, h))}
                              className={`flex w-full flex-col gap-0.5 py-1.5 pr-3 pl-7 text-left text-xs transition-colors ${subSelected ? 'bg-indigo-50/80 dark:bg-indigo-950/45' : 'hover:bg-neutral-100/70 dark:hover:bg-neutral-800/40'}`}
                            >
                              <div className="flex items-center gap-1.5 text-[11px] font-medium text-neutral-500 dark:text-neutral-400">
                                {h.kind === 'session' ? (
                                  <>
                                    <span>💬 Session</span>
                                    {h.columnName && <><span>·</span><span>{h.columnName}</span></>}
                                    {h.harness && <><span>·</span><span>{harnesses.find((x) => x.id === h.harness)?.name ?? h.harness}</span></>}
                                  </>
                                ) : h.kind === 'artifact' ? (
                                  <>
                                    <span>📎 Artifact</span>
                                    <span>·</span>
                                    <span className="font-mono text-neutral-700 dark:text-neutral-300">
                                      {h.artifactNameSnippet ? renderSnippet(h.artifactNameSnippet) : h.artifactName}
                                    </span>
                                  </>
                                ) : (
                                  <span>Description</span>
                                )}
                              </div>
                              {h.snippet && (
                                <div className="line-clamp-2 text-neutral-600 dark:text-neutral-300">
                                  {renderSnippet(h.snippet)}
                                </div>
                              )}
                            </button>
                          )
                        })}
                        {r.moreHits > 0 && (
                          <div className="py-1 pr-3 pl-7 text-[11px] text-neutral-400">
                            +{r.moreHits} more match{r.moreHits === 1 ? '' : 'es'} on this ticket
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-neutral-200 px-4 py-2 text-[11px] text-neutral-400 dark:border-neutral-800">
          <span>↑↓ Navigate · ↵ Open</span>
          <span>Click a session or artifact match to jump right to it</span>
        </div>
      </div>
    </div>
  )
}
