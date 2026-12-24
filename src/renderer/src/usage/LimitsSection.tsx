import { type HarnessInfo } from '../../../shared/harnesses/types'
import type { ReactNode } from 'react'
import type { LimitsSnapshot, LimitScope, LimitStatus } from '../../../shared/usage/limits'
import {
  formatLimitNumber,
  formatProvider,
  formatQuantity,
  formatScope,
  formatUtc,
  formatWindow,
  KIND_LABELS
} from './limit-format'
import { type HarnessLimitsCard, harnessLimitCards, harnessName, type TimeLimitRow } from './limit-rows'

const STATUS_LABELS: Record<LimitStatus, string> = {
  available: 'Available',
  stale: 'Stale',
  unavailable: 'Unavailable'
}

const STATUS_CLASSES: Record<LimitStatus, string> = {
  available: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-200',
  stale: 'bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200',
  unavailable: 'bg-neutral-200 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300'
}

/* ---------------------------------------------------------------------------------------------------------
 * Presentation
 * ------------------------------------------------------------------------------------------------------ */

function StatusBadge({ status }: { status: LimitStatus }) {
  return (
    <span className={`rounded px-1.5 py-0.5 text-xs font-medium ${STATUS_CLASSES[status]}`}>
      {STATUS_LABELS[status]}
    </span>
  )
}

function Checked({ checkedAt }: { checkedAt: string | null }) {
  return <span className="text-xs text-neutral-500">{checkedAt === null ? 'Never checked' : `Last checked ${formatUtc(checkedAt)}`}</span>
}

function StateNote({ status, error }: { status: LimitStatus; error: string | null }) {
  if (status === 'stale') {
    return (
      <p className="text-xs text-amber-700 dark:text-amber-300">
        Stale: showing the last successful values{error === null ? '' : ` (${error})`}.
      </p>
    )
  }
  if (status === 'unavailable') {
    return <p className="text-xs text-neutral-500">Unavailable{error === null ? '.' : `: ${error}`}</p>
  }
  return null
}

function LimitIdentity({ provider, scope, model }: { provider: string | null; scope: LimitScope; model: string | null }) {
  return (
    <div>
      <p className="font-medium">{formatProvider(provider)} · {formatScope(scope, model)}</p>
      {scope.kind !== 'model' && model !== null && <p className="text-xs text-neutral-500">Model {model}</p>}
    </div>
  )
}

/** The measurements actually reported for one timed limit, with unknown fields omitted. */
function TimedAmounts({ row }: { row: TimeLimitRow }) {
  const parts: ReactNode[] = []
  if (row.limit !== null) {
    parts.push(<span key="limit">Limit {formatQuantity(row.limit, row.unit, row.currency)}</span>)
  }
  if (row.used !== null) {
    parts.push(<span key="used">Used {formatQuantity(row.used, row.unit, row.currency)}</span>)
  }
  if (row.spent !== null) {
    parts.push(<span key="spent">Spent {formatQuantity(row.spent, null, row.currency)}</span>)
  }
  if (row.remaining !== null) {
    parts.push(
      <span key="remaining">
        Remaining {formatQuantity(row.remaining, row.unit, row.currency)}
        {row.remainingDerived ? ' (computed from limit − used)' : ' (reported)'}
      </span>
    )
  }
  if (parts.length === 0) {
    return <p className="mt-1 text-sm text-neutral-500">No amounts reported.</p>
  }
  return (
    <p className="mt-1 flex flex-wrap gap-x-3 text-sm tabular-nums">
      {parts}
    </p>
  )
}

function LimitProgress({ row }: { row: TimeLimitRow }) {
  if (row.limit === null || row.limit <= 0 || (row.used === null && row.remaining === null)) return null
  const used = row.used ?? Math.max(0, row.limit - row.remaining!)
  const percent = Math.max(0, Math.min(100, used / row.limit * 100))
  const label = formatWindow(row.window) ?? 'Quota'
  return (
    <div className="mt-2">
      <div role="progressbar" aria-label={`${label} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(percent)}
        className="h-2 overflow-hidden rounded bg-neutral-200 dark:bg-neutral-700">
        <div className="h-full bg-indigo-500" style={{ width: `${percent}%` }} />
      </div>
      <p className="mt-1 text-xs text-neutral-500">{formatLimitNumber(percent)}% used</p>
    </div>
  )
}

/** One limit inside a harness's 5-hour or weekly section. */
function HarnessLimitRow({ row }: { row: TimeLimitRow }) {
  return (
    <li data-limit-kind={row.kinds[0]} className="rounded-md bg-neutral-50 p-2 dark:bg-neutral-900">
      <LimitIdentity provider={row.provider} scope={row.scope} model={row.model} />
      <p className="mt-1 text-xs text-neutral-500">{row.kinds.map((kind) => KIND_LABELS[kind]).join(' · ')}</p>
      <TimedAmounts row={row} />
      <LimitProgress row={row} />
      <p className="mt-1 text-sm">
        {row.resetAt === null ? 'Reset time not reported' : `Resets ${formatUtc(row.resetAt)}`}
      </p>
    </li>
  )
}

function LimitWindow({ title, rows, emptyLabel }: { title: string; rows: TimeLimitRow[]; emptyLabel: string }) {
  return (
    <div>
      <h4 className="text-xs font-semibold uppercase tracking-wide text-neutral-500">{title}</h4>
      {rows.length === 0
        ? <p className="mt-1 text-sm text-neutral-500">{emptyLabel}</p>
        : <ul className="mt-1 flex flex-col gap-2">{rows.map((row) => <HarnessLimitRow key={row.key} row={row} />)}</ul>}
    </div>
  )
}

/** A harness's own card: both subscription windows live together, never in separate global lists. */
function HarnessLimitCard({ card, harnesses }: { card: HarnessLimitsCard; harnesses: readonly HarnessInfo[] }) {
  const { harness } = card
  const emptyLabel = harness.status === 'unavailable' ? 'Unavailable' : 'Not reported'
  const unavailable = harness.unavailable.filter((item) =>
    item.kind === 'quota' || item.kind === 'remaining_allowance' || item.kind === 'reset')
  return (
    <li data-harness={harness.harnessId} className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-semibold">{harnessName(harness.harnessId, harnesses)}</p>
        </div>
        <StatusBadge status={harness.status} />
      </div>
      <StateNote status={harness.status} error={harness.error} />
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <LimitWindow title="5-hour limit" rows={card.fiveHour} emptyLabel={emptyLabel} />
        <LimitWindow title="Weekly limit" rows={card.weekly} emptyLabel={emptyLabel} />
      </div>
      {card.other.length > 0 && (
        <div className="mt-3">
          <h4 className="text-xs font-semibold uppercase tracking-wide text-neutral-500">Other limits</h4>
          <ul className="mt-1 flex flex-col gap-2">{card.other.map((row) => <HarnessLimitRow key={row.key} row={row} />)}</ul>
        </div>
      )}
      <div className="mt-3">
        <Checked checkedAt={harness.checkedAt} />
      </div>
      {unavailable.length > 0 && (
        <ul className="mt-2 list-disc pl-4 text-xs text-neutral-500">
          {unavailable.map((item, index) => (
            <li key={`${item.kind}-${index}`}>
              {KIND_LABELS[item.kind]}: {item.reason.replace(/_/g, ' ')}
              {item.detail === null ? '' : ` — ${item.detail}`}
            </li>
          ))}
        </ul>
      )}
    </li>
  )
}

export interface LimitsSectionProps {
  snapshot: LimitsSnapshot | null
  harnesses?: readonly HarnessInfo[]
  /** A read/refresh is in flight; the last snapshot stays visible. */
  loading?: boolean
  refreshing?: boolean
  /** Section-local failure (a refresh that failed for the whole call); values stay visible. */
  error?: string | null
  onRefresh?: () => void
  harness?: string
  model?: string
}

export function LimitsSection({ snapshot, harnesses = [], loading = false, refreshing = false, error = null, onRefresh, harness = '', model = '' }: LimitsSectionProps) {
  const cards = harnessLimitCards(snapshot, model).filter((card) => !harness || card.harness.harnessId === harness)
  return (
    <section aria-label="Provider limits" className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="font-semibold">Provider limits</h2>
        <span className="text-xs text-neutral-500">Subscription limits as each harness last reported them.</span>
        {onRefresh && (
          <button type="button" className="btn ml-auto" onClick={onRefresh} disabled={refreshing}>
            {refreshing ? 'Refreshing limits…' : 'Refresh limits'}
          </button>
        )}
      </div>

      {error !== null && (
        <div role="alert" className="mt-2 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
          Could not refresh limits: {error}
        </div>
      )}

      {snapshot === null ? (
        <p className="mt-2 text-sm text-neutral-500">{loading ? 'Loading limits…' : 'Limits have not been checked yet.'}</p>
      ) : (
        <div className="mt-3">
          <h3 className="text-sm font-semibold">Harness limits</h3>
          <p className="mb-2 text-xs text-neutral-500">Each card shows the harness's 5-hour and weekly subscription limits together.</p>
          {cards.length === 0
            ? <p className="text-sm text-neutral-500">No harnesses registered.</p>
            : <ul className="grid gap-3 lg:grid-cols-2">{cards.map((card) => <HarnessLimitCard key={card.harness.harnessId} card={card} harnesses={harnesses} />)}</ul>}
        </div>
      )}
    </section>
  )
}
