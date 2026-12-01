import { useCallback, useEffect, useRef, useState } from 'react'
import type { Board, HarnessInfo, PrCheckStatus, PrReviewDecision, PrState, PrSummary, Task } from '../../shared/types'
import { call } from './api'
import { HarnessModelPicker } from './TaskDialog'

export function formatRelativeTime(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso)
  if (Number.isNaN(ts)) return iso
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000))
  if (diffSec < 60) return 'just now'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin}m ago`
  const diffHr = Math.floor(diffMin / 60)
  if (diffHr < 24) return `${diffHr}h ago`
  const diffDay = Math.floor(diffHr / 24)
  if (diffDay < 30) return `${diffDay}d ago`
  const diffMo = Math.floor(diffDay / 30)
  if (diffMo < 12) return `${diffMo}mo ago`
  const diffYr = Math.floor(diffDay / 365)
  return `${diffYr}y ago`
}

export function formatPrBranch(
  pr: Pick<PrSummary, 'headRefName' | 'headRepositoryOwner' | 'isCrossRepository'>,
): string {
  if (pr.isCrossRepository && pr.headRepositoryOwner) {
    return `${pr.headRepositoryOwner}:${pr.headRefName}`
  }
  return pr.headRefName
}

export function formatCheckStatus(checks: PrCheckStatus): { label: string; className: string } {
  switch (checks) {
    case 'passing':
      return {
        label: 'Checks passing',
        className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
      }
    case 'failing':
      return {
        label: 'Checks failing',
        className: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
      }
    case 'pending':
      return {
        label: 'Checks pending',
        className: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
      }
    case 'none':
      return {
        label: 'No checks',
        className: 'bg-neutral-100 text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400',
      }
  }
}

export function formatReviewDecision(
  decision: PrReviewDecision | null,
): { label: string; className: string } | null {
  switch (decision) {
    case 'APPROVED':
      return {
        label: 'Approved',
        className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
      }
    case 'CHANGES_REQUESTED':
      return {
        label: 'Changes requested',
        className: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
      }
    case 'REVIEW_REQUIRED':
      return {
        label: 'Review required',
        className: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300',
      }
    case null:
      return null
  }
}

export function formatPrState(state: PrState): { label: string; className: string } {
  switch (state) {
    case 'OPEN':
      return {
        label: 'Open',
        className: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
      }
    case 'MERGED':
      return {
        label: 'Merged',
        className: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300',
      }
    case 'CLOSED':
      return {
        label: 'Closed',
        className: 'bg-neutral-200 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300',
      }
  }
}

export function PrsView({
  board,
  tasks = [],
  harnesses = [],
  onOpenTask
}: {
  board: Board
  tasks?: Task[]
  harnesses?: HarnessInfo[]
  onOpenTask?: (taskId: number) => void
}) {
  const [prs, setPrs] = useState<PrSummary[]>([])
  const [includeClosed, setIncludeClosed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [pickerPr, setPickerPr] = useState<number | null>(null)
  const [selectedHarness, setSelectedHarness] = useState<string>(() => harnesses.find((h) => h.path)?.id ?? harnesses[0]?.id ?? '')
  const [selectedModel, setSelectedModel] = useState<string>('')
  const [openingPr, setOpeningPr] = useState<number | null>(null)
  const [startingGuide, setStartingGuide] = useState<number | null>(null)
  const [rowError, setRowError] = useState<{ prNumber: number; message: string } | null>(null)
  const latest = useRef(0)

  useEffect(() => {
    if (!selectedHarness && harnesses.length > 0) {
      setSelectedHarness(harnesses.find((h) => h.path)?.id ?? harnesses[0].id)
    }
  }, [harnesses, selectedHarness])

  const openSession = async (prNumber: number) => {
    if (!selectedHarness) {
      setRowError({ prNumber, message: 'No harness selected. Check Settings.' })
      return
    }
    setOpeningPr(prNumber)
    setRowError(null)
    try {
      const res = await call('openPrSession', board.id, prNumber, selectedHarness, selectedModel)
      setPickerPr(null)
      onOpenTask?.(res.task.id)
    } catch (e) {
      setRowError({ prNumber, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setOpeningPr(null)
    }
  }

  const startGuide = async (prNumber: number) => {
    if (!selectedHarness) {
      setRowError({ prNumber, message: 'No harness selected. Check Settings.' })
      return
    }
    setStartingGuide(prNumber)
    setRowError(null)
    try {
      const res = await call('startReviewGuide', board.id, prNumber, {
        harness: selectedHarness,
        model: selectedModel
      })
      setPickerPr(null)
      onOpenTask?.(res.taskId)
    } catch (e) {
      setRowError({ prNumber, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setStartingGuide(null)
    }
  }

  const loadPrs = useCallback(async () => {
    const n = ++latest.current
    setLoading(true)
    setError(null)
    try {
      const list = await call('listPrs', board.id, { includeClosed })
      if (n !== latest.current) return
      setPrs(list)
    } catch (e) {
      if (n !== latest.current) return
      setError(e instanceof Error ? e.message : String(e))
      setPrs([])
    } finally {
      if (n === latest.current) setLoading(false)
    }
  }, [board.id, includeClosed])

  useEffect(() => {
    void loadPrs()
  }, [loadPrs])

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
        <h1 className="shrink-0 text-lg font-semibold">{board.name} — PRs</h1>
        <span className="min-w-0 flex-1 truncate text-xs text-neutral-500" title={board.repo_path}>
          {board.repo_path}
        </span>
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-400">
          <input
            type="checkbox"
            checked={includeClosed}
            onChange={(e) => setIncludeClosed(e.target.checked)}
          />
          Include closed &amp; merged
        </label>
        <button className="btn shrink-0" onClick={() => void loadPrs()} disabled={loading}>
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>
      </header>

      <div className="flex-1 overflow-y-auto p-4">
        {loading && prs.length === 0 ? (
          <div className="py-12 text-center text-sm text-neutral-500">
            Loading pull requests…
          </div>
        ) : error ? (
          <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
            <div className="font-medium">Unable to load pull requests</div>
            <div className="mt-1 whitespace-pre-wrap">{error}</div>
          </div>
        ) : prs.length === 0 ? (
          <div className="py-12 text-center text-sm text-neutral-500">
            {includeClosed ? 'No pull requests found.' : 'No open pull requests.'}
          </div>
        ) : (
          <div className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {prs.map((pr) => {
              const stateBadge = formatPrState(pr.state)
              const checkBadge = formatCheckStatus(pr.checks)
              const reviewBadge = formatReviewDecision(pr.reviewDecision)
              const branch = formatPrBranch(pr)
              return (
                <div
                  key={pr.number}
                  className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm hover:bg-neutral-50 dark:hover:bg-neutral-900/50"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs text-neutral-500">#{pr.number}</span>
                      <span className="truncate font-medium">{pr.title}</span>
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${stateBadge.className}`}>
                        {stateBadge.label}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500">
                      <span>{pr.author || 'unknown'}</span>
                      <span className="rounded bg-neutral-100 px-1.5 py-0.5 font-mono text-[11px] dark:bg-neutral-800">
                        {branch}
                      </span>
                      <span title={pr.updatedAt}>Updated {formatRelativeTime(pr.updatedAt)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${checkBadge.className}`}>
                      {checkBadge.label}
                    </span>
                    {reviewBadge && (
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${reviewBadge.className}`}>
                        {reviewBadge.label}
                      </span>
                    )}
                    {(() => {
                      const existingTask = tasks.find((t) => t.pr_number === pr.number)
                      return (
                        <>
                          {existingTask && (
                            <span className="rounded-full bg-purple-100 px-2 py-0.5 text-[11px] font-medium text-purple-800 dark:bg-purple-950/60 dark:text-purple-200">
                              PR session exists
                            </span>
                          )}
                          <button
                            type="button"
                            className="btn text-xs"
                            onClick={() => {
                              setRowError(null)
                              setPickerPr(pickerPr === pr.number ? null : pr.number)
                            }}
                            disabled={openingPr === pr.number || startingGuide === pr.number}
                          >
                            {startingGuide === pr.number ? 'Generating…' : 'Review guide'}
                          </button>
                          <button
                            type="button"
                            className="btn-primary text-xs"
                            onClick={() => {
                              setRowError(null)
                              if (existingTask) {
                                onOpenTask?.(existingTask.id)
                                return
                              }
                              setPickerPr(pickerPr === pr.number ? null : pr.number)
                            }}
                            disabled={openingPr === pr.number || startingGuide === pr.number}
                          >
                            Open session
                          </button>
                        </>
                      )
                    })()}
                    <button
                      type="button"
                      className="btn text-xs"
                      onClick={() => void loadPrs()}
                      disabled={loading}
                    >
                      Refresh
                    </button>
                    <a
                      href={pr.url}
                      onClick={(e) => {
                        e.preventDefault()
                        void call('openExternal', pr.url)
                      }}
                      className="btn text-xs text-indigo-600 hover:text-indigo-500 dark:text-indigo-400 dark:hover:text-indigo-300"
                    >
                      Open on GitHub
                    </a>
                  </div>
                  {pickerPr === pr.number && (
                    <div className="mt-2 w-full rounded-md border border-neutral-200 bg-neutral-50 p-3 dark:border-neutral-800 dark:bg-neutral-900">
                      <HarnessModelPicker
                        harness={selectedHarness}
                        model={selectedModel}
                        harnesses={harnesses}
                        listId={`pr-models-${pr.number}`}
                        onHarnessChange={(h) => {
                          setSelectedHarness(h)
                          setSelectedModel('')
                        }}
                        onModelChange={setSelectedModel}
                      />
                      <div className="mt-3 flex justify-end gap-2">
                        <button
                          type="button"
                          className="btn text-xs"
                          onClick={() => setPickerPr(null)}
                          disabled={openingPr === pr.number || startingGuide === pr.number}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn text-xs"
                          onClick={() => void startGuide(pr.number)}
                          disabled={openingPr === pr.number || startingGuide === pr.number || !selectedHarness}
                        >
                          {startingGuide === pr.number ? 'Generating…' : 'Generate review guide'}
                        </button>
                        <button
                          type="button"
                          className="btn-primary text-xs"
                          onClick={() => void openSession(pr.number)}
                          disabled={openingPr === pr.number || startingGuide === pr.number || !selectedHarness}
                        >
                          {openingPr === pr.number ? 'Opening…' : 'Start session'}
                        </button>
                      </div>
                    </div>
                  )}
                  {rowError?.prNumber === pr.number && (
                    <div className="mt-2 w-full rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
                      {rowError.message}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
