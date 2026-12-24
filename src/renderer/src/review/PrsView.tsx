import { EffortSelect } from '../board/EffortSelect'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Board, Task } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { PrCheckStatus, PrReviewDecision, PrState, PrSummary } from '../../../shared/review/types'
import { call } from '../app/api'
import { TONE, type Tone } from '../ui/tones'
import { Pill } from '../ui/Pill'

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

export function formatCheckStatus(checks: PrCheckStatus): { label: string; tone: Tone } {
  switch (checks) {
    case 'passing': return { label: 'Checks passing', tone: 'success' }
    case 'failing': return { label: 'Checks failing', tone: 'danger' }
    case 'pending': return { label: 'Checks pending', tone: 'running' }
    case 'none': return { label: 'No checks', tone: 'neutral' }
  }
}

export function formatReviewDecision(decision: PrReviewDecision | null): { label: string; tone: Tone } | null {
  switch (decision) {
    case 'APPROVED': return { label: 'Approved', tone: 'success' }
    case 'CHANGES_REQUESTED': return { label: 'Changes requested', tone: 'danger' }
    case 'REVIEW_REQUIRED': return { label: 'Review required', tone: 'attention' }
    case null: return null
  }
}

export function formatPrState(state: PrState): { label: string; tone: Tone } {
  switch (state) {
    case 'OPEN': return { label: 'Open', tone: 'success' }
    case 'MERGED': return { label: 'Merged', tone: 'neutral' }
    case 'CLOSED': return { label: 'Closed', tone: 'neutral' }
  }
}

/** A colored dot and a label: how the list shows checks and reviews, quieter than a row of pills. */
function Signal({ label, tone }: { label: string; tone: Tone }) {
  return (
    <span className={`flex items-center gap-1 whitespace-nowrap ${TONE[tone].text}`}>
      <span className={`size-1.5 rounded-full ${TONE[tone].dot.replace('animate-pulse', '')}`} />{label}
    </span>
  )
}

/** PRs matching a search over number, title, author and branch. */
export function filterPrs(prs: PrSummary[], query: string): PrSummary[] {
  const q = query.trim().toLowerCase().replace(/^#/, '')
  if (!q) return prs
  return prs.filter((pr) => [String(pr.number), pr.title, pr.author ?? '', formatPrBranch(pr)].some((v) => v.toLowerCase().includes(q)))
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
  const [query, setQuery] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [harness, setHarness] = useState<string>(() => harnesses.find((h) => h.path)?.id ?? harnesses[0]?.id ?? '')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [working, setWorking] = useState<{ pr: number; what: 'session' | 'guide' } | null>(null)
  const [rowError, setRowError] = useState<{ prNumber: number; message: string } | null>(null)
  const latest = useRef(0)

  useEffect(() => {
    if (!harness && harnesses.length > 0) setHarness(harnesses.find((h) => h.path)?.id ?? harnesses[0].id)
  }, [harnesses, harness])

  /** Start a PR session or a review guide with the agent picked in the header, then open its card. */
  const start = async (prNumber: number, what: 'session' | 'guide') => {
    if (!harness) return setRowError({ prNumber, message: 'No agent is installed. Check Settings.' })
    setWorking({ pr: prNumber, what })
    setRowError(null)
    try {
      const taskId = what === 'session'
        ? (await call('openPrSession', board.id, prNumber, harness, model, effort)).task.id
        : (await call('startReviewGuide', board.id, prNumber, { harness, model, effort })).taskId
      onOpenTask?.(taskId)
    } catch (e) {
      setRowError({ prNumber, message: e instanceof Error ? e.message : String(e) })
    } finally {
      setWorking(null)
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

  const shown = filterPrs(prs, query)
  const models = harnesses.find((h) => h.id === harness)?.models ?? []

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="flex flex-wrap items-center gap-3 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
        <h1 className="shrink-0 text-lg font-semibold">Pull requests</h1>
        <span className="min-w-0 flex-1 truncate text-xs text-neutral-500" title={board.repo_path}>{board.name}</span>
        <input className="input w-full md:w-56" type="search" placeholder="Search title, author, branch, #" value={query} onChange={(e) => setQuery(e.target.value)} />
        <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-xs text-neutral-500">
          <input type="checkbox" checked={includeClosed} onChange={(e) => setIncludeClosed(e.target.checked)} />
          Closed &amp; merged
        </label>
        <button className="btn shrink-0" onClick={() => void loadPrs()} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh'}</button>
      </header>
      <div className="flex flex-wrap items-baseline gap-2 border-b border-neutral-200 px-4 py-1.5 text-xs text-neutral-500 dark:border-neutral-800">
        <span>New sessions and review guides use</span>
        <select aria-label="Agent" className="rounded border border-neutral-300 bg-transparent px-1 py-0.5 dark:border-neutral-700" value={harness}
          onChange={(e) => { setHarness(e.target.value); setModel(''); setEffort('') }}>
          {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}{h.path ? '' : ' (not installed)'}</option>)}
        </select>
        <input key={harness} aria-label="Model" list="pr-models" placeholder="default model" defaultValue={model}
          className="min-w-0 w-40 md:w-48 rounded border border-neutral-300 bg-transparent px-1 py-0.5 dark:border-neutral-700" onBlur={(e) => setModel(e.target.value.trim())} />
        <datalist id="pr-models">{models.map((m) => <option key={m} value={m} />)}</datalist>
        <EffortSelect className="w-44 [&_select]:bg-transparent [&_select]:py-0.5 [&_select]:text-xs" compact harness={harnesses.find((h) => h.id === harness)}
          model={model} value={effort} onChange={setEffort} />
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {loading && prs.length === 0 ? (
          <div className="py-12 text-center text-sm text-neutral-500">Loading pull requests…</div>
        ) : error ? (
          <div className="rounded-md border border-red-200 bg-red-50 p-4 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
            <div className="font-medium">Unable to load pull requests</div>
            <div className="mt-1 whitespace-pre-wrap">{error}</div>
          </div>
        ) : shown.length === 0 ? (
          <div className="py-12 text-center text-sm text-neutral-500">
            {query ? 'No pull requests match.' : includeClosed ? 'No pull requests found.' : 'No open pull requests.'}
          </div>
        ) : (
          <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
            {shown.map((pr) => (
              <PrRow key={pr.number} pr={pr} card={tasks.find((t) => t.pr_number === pr.number)}
                working={working?.pr === pr.number ? working.what : null}
                error={rowError?.prNumber === pr.number ? rowError.message : null}
                onStart={(what) => void start(pr.number, what)} onOpenCard={(id) => onOpenTask?.(id)} />
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}

/** One PR: what it is and how it's doing, one primary action, everything else under ⋯. */
export function PrRow({ pr, card, working, error, onStart, onOpenCard }: {
  pr: PrSummary
  /** The board card already following this PR, if any. */
  card?: Task
  working: 'session' | 'guide' | null
  error: string | null
  onStart: (what: 'session' | 'guide') => void
  onOpenCard: (taskId: number) => void
}) {
  const state = formatPrState(pr.state)
  const review = formatReviewDecision(pr.reviewDecision)
  const closeMenu = (e: { currentTarget: Element }) => e.currentTarget.closest('details')?.removeAttribute('open')
  return (
    <li className="flex flex-col gap-2 px-4 py-3 text-sm hover:bg-neutral-50 dark:hover:bg-neutral-900/50">
      <div className="flex flex-wrap items-center gap-3 md:flex-nowrap">
        <div className="min-w-0 basis-full md:flex-1">
          <div className="flex items-center gap-2">
            <span className="font-mono text-xs text-neutral-500">#{pr.number}</span>
            <span className="break-words font-medium md:truncate">{pr.title}</span>
            {pr.state !== 'OPEN' && <Pill tone={state.tone} label={state.label} />}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500">
            <span>{pr.author || 'unknown'}</span>
            <code className="truncate">{formatPrBranch(pr)}</code>
            <span title={pr.updatedAt}>{formatRelativeTime(pr.updatedAt)}</span>
            <Signal {...formatCheckStatus(pr.checks)} />
            {review && <Signal {...review} />}
          </div>
        </div>
        {card
          ? <button type="button" className="btn shrink-0" onClick={() => onOpenCard(card.id)}>Open card</button>
          : <button type="button" className="btn-primary shrink-0" disabled={working !== null} onClick={() => onStart('session')}>
              {working === 'session' ? 'Starting…' : 'Start session'}
            </button>}
        <details className="relative shrink-0">
          <summary className="btn-ghost list-none px-2" title="More actions" aria-label="More actions">⋯</summary>
          <div className="absolute right-0 z-10 mt-1 flex w-52 flex-col rounded-md border border-neutral-200 bg-white p-1 shadow-lg dark:border-neutral-800 dark:bg-neutral-900">
            <button type="button" className="nav-item" disabled={working !== null} onClick={(e) => { closeMenu(e); onStart('guide') }}>
              {working === 'guide' ? 'Generating…' : 'Generate review guide'}
            </button>
            <button type="button" className="nav-item" onClick={(e) => { closeMenu(e); void call('openExternal', pr.url) }}>Open on GitHub</button>
          </div>
        </details>
      </div>
      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">{error}</div>
      )}
    </li>
  )
}
