import type { ReactNode } from 'react'
import type {
  HarnessLimitsSnapshot,
  LimitKind,
  LimitsSnapshot,
  LimitScope,
  LimitStatus,
  LimitUnit,
  LimitWindow,
  SharedLimitRecord
} from '../../shared/limits'
import type { HarnessInfo } from '../../shared/types'

/* ---------------------------------------------------------------------------------------------------------
 * Formatting
 *
 * Everything is formatted explicitly (no locale-dependent output) so server-rendered markup is stable and
 * assertions stay readable. `null` always means "the provider did not report it" and is omitted, never shown
 * as an invented zero.
 * ------------------------------------------------------------------------------------------------------ */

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

const WINDOW_LABELS: Record<LimitWindow, string> = {
  minute: 'per minute',
  hour: 'per hour',
  day: 'daily',
  week: 'weekly',
  month: 'monthly',
  session: '5-hour / session',
  lifetime: 'lifetime'
}

const UNIT_LABELS: Record<Exclude<LimitUnit, 'percent'>, [string, string]> = {
  tokens: ['token', 'tokens'],
  requests: ['request', 'requests'],
  credits: ['credit', 'credits']
}

const KIND_LABELS: Record<LimitKind, string> = {
  quota: 'Quota',
  remaining_allowance: 'Remaining allowance',
  reset: 'Reset',
  context_window: 'Context capacity',
  api_rate: 'API rate limit',
  spend: 'Spend'
}

const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

export function formatLimitNumber(value: number): string {
  return NUMBER.format(value)
}

/** A measured value with its unit, e.g. `1,000 tokens`, `25%`, `12.5 USD`. */
export function formatQuantity(value: number, unit: LimitUnit | null, currency: string | null = null): string {
  if (unit === 'percent') return `${formatLimitNumber(value)}%`
  if (unit !== null) {
    const [one, many] = UNIT_LABELS[unit]
    return `${formatLimitNumber(value)} ${value === 1 ? one : many}`
  }
  if (currency !== null) return `${formatLimitNumber(value)} ${currency}`
  return formatLimitNumber(value)
}

export function formatWindow(window: LimitWindow | null): string | null {
  return window === null ? null : WINDOW_LABELS[window]
}

/** An absolute instant in UTC: the renderer and tests must show the same text in every timezone. */
export function formatUtc(iso: string): string {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  const d = new Date(time)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

export function formatProvider(provider: string | null): string {
  if (provider === null) return 'Provider not reported'
  return provider.charAt(0).toUpperCase() + provider.slice(1)
}

/** `Account acct-a`, `Model claude-opus-4-5`, or an explicit "id not reported". */
export function formatScope(scope: LimitScope, model: string | null = null): string {
  const kind = scope.kind.charAt(0).toUpperCase() + scope.kind.slice(1)
  const id = scope.id ?? (scope.kind === 'model' ? model : null)
  return id === null ? `${kind} (id not reported)` : `${kind} ${id}`
}

/* ---------------------------------------------------------------------------------------------------------
 * Grouping
 *
 * The snapshot already deduplicates limits two harnesses both reported. The renderer still has to put the
 * pieces a single provider reports separately (a quota, its remaining allowance, the reset instant) back
 * together: they share provider, model, scope and window, so that identity is the grouping key.
 * ------------------------------------------------------------------------------------------------------ */

/** Quota-like kinds that describe how much of a timed window is (or remains) available. */
const TIME_KINDS: LimitKind[] = ['quota', 'remaining_allowance', 'api_rate', 'spend']

export interface LimitGroupState {
  status: LimitStatus
  checkedAt: string | null
  error: string | null
  harnessIds: string[]
}

export interface ContextCapacityRow extends LimitGroupState {
  key: string
  provider: string | null
  model: string | null
  scope: LimitScope
  maxTokens: number | null
  usedTokens: number | null
}

export interface TimeLimitRow extends LimitGroupState {
  key: string
  provider: string | null
  model: string | null
  scope: LimitScope
  window: LimitWindow | null
  resetAt: string | null
  /** Which readings contributed, so the row can say what it is. */
  kinds: LimitKind[]
  limit: number | null
  used: number | null
  remaining: number | null
  /** `true` when `remaining` was computed from `limit - used` rather than reported. */
  remainingDerived: boolean
  unit: LimitUnit | null
  spent: number | null
  currency: string | null
}

export interface LimitsView {
  context: ContextCapacityRow[]
  timed: TimeLimitRow[]
}

function statusRank(status: LimitStatus): number {
  return status === 'available' ? 2 : status === 'stale' ? 1 : 0
}

/** The most trustworthy state among several readings of the same limit. */
function bestState(records: SharedLimitRecord[]): { status: LimitStatus; checkedAt: string | null; error: string | null } {
  let best = records[0]
  for (const record of records.slice(1)) {
    const rank = statusRank(record.status) - statusRank(best.status)
    if (rank > 0) { best = record; continue }
    if (rank < 0) continue
    const left = record.checkedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(record.checkedAt)
    const right = best.checkedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(best.checkedAt)
    if (Number.isFinite(left) && (!Number.isFinite(right) || left > right)) best = record
  }
  return {
    status: best.status,
    checkedAt: best.checkedAt,
    error: best.error
  }
}

function harnessIdsOf(records: SharedLimitRecord[]): string[] {
  const ids: string[] = []
  for (const record of records) for (const id of record.harnessIds) if (!ids.includes(id)) ids.push(id)
  return ids
}

function baseKey(record: SharedLimitRecord): string {
  return [record.provider ?? '', record.model ?? '', record.scope.kind, record.scope.id ?? '', windowOf(record) ?? ''].join('|')
}

/** Timed readings carry a window/reset; context reads do not. Narrow without relying on `in` over an intersection. */
function windowOf(record: SharedLimitRecord): LimitWindow | null {
  return (record as { window?: LimitWindow | null }).window ?? null
}

function resetAtOf(record: SharedLimitRecord): string | null {
  return (record as { resetAt?: string | null }).resetAt ?? null
}

/** The measurement dimension: two records with different units/currencies are different limits. */
function measureOf(record: SharedLimitRecord): string {
  if (record.kind === 'quota' || record.kind === 'remaining_allowance') return record.unit ?? ''
  if (record.kind === 'spend') return record.currency ?? ''
  return ''
}

export function contextCapacityRows(limits: SharedLimitRecord[]): ContextCapacityRow[] {
  const rows: ContextCapacityRow[] = []
  const byKey = new Map<string, { records: SharedLimitRecord[]; row: ContextCapacityRow }>()
  for (const record of limits) {
    if (record.kind !== 'context_window') continue
    // Context-capacity records without a model are not provably the same limit; keep each separate.
    const key = record.model === null ? `context|${rows.length}|${record.scope.kind}|${record.scope.id ?? ''}` : `context|${baseKey(record)}`
    const existing = byKey.get(key)
    if (existing) {
      existing.records.push(record)
      existing.row.maxTokens ??= record.maxTokens
      existing.row.usedTokens ??= record.usedTokens
      Object.assign(existing.row, bestState(existing.records), { harnessIds: harnessIdsOf(existing.records) })
      continue
    }
    const row: ContextCapacityRow = {
      key,
      provider: record.provider,
      model: record.model,
      scope: record.scope,
      maxTokens: record.maxTokens,
      usedTokens: record.usedTokens,
      ...bestState([record]),
      harnessIds: harnessIdsOf([record])
    }
    byKey.set(key, { records: [record], row })
    rows.push(row)
  }
  return rows
}

function blankTimedRow(key: string, record: SharedLimitRecord): TimeLimitRow {
  return {
    key,
    provider: record.provider,
    model: record.model,
    scope: record.scope,
    window: windowOf(record),
    resetAt: resetAtOf(record),
    kinds: [],
    limit: null,
    used: null,
    remaining: null,
    remainingDerived: false,
    unit: null,
    spent: null,
    currency: null,
    ...bestState([record]),
    harnessIds: harnessIdsOf([record])
  }
}

export function timeLimitRows(limits: SharedLimitRecord[]): TimeLimitRow[] {
  const rows = new Map<string, { records: SharedLimitRecord[]; row: TimeLimitRow }>()
  const order: string[] = []
  const resets: SharedLimitRecord[] = []

  for (const record of limits) {
    if (record.kind === 'reset') { resets.push(record); continue }
    if (!TIME_KINDS.includes(record.kind)) continue
    const key = `${baseKey(record)}|${measureOf(record)}`
    const existing = rows.get(key)
    if (!existing) {
      rows.set(key, { records: [record], row: blankTimedRow(key, record) })
      order.push(key)
    } else {
      existing.records.push(record)
    }
  }

  // Apply each record to its family, then derive a remaining value only from numbers that were reported.
  for (const key of order) {
    const entry = rows.get(key)!
    for (const record of entry.records) applyRecord(entry.row, record)
    Object.assign(entry.row, bestState(entry.records), { harnessIds: harnessIdsOf(entry.records) })
    deriveRemaining(entry.row)
  }

  // A reset reading has no unit/currency, so it can only join a family when exactly one matches it.
  for (const reset of resets) {
    const prefix = `${baseKey(reset)}|`
    const matches = order.filter((key) => key.startsWith(prefix))
    if (matches.length === 1) {
      const entry = rows.get(matches[0])!
      entry.records.push(reset)
      const row = entry.row
      row.resetAt ??= resetAtOf(reset)
      if (!row.kinds.includes('reset')) row.kinds = [...row.kinds, 'reset']
      Object.assign(row, bestState(entry.records), { harnessIds: harnessIdsOf(entry.records) })
      continue
    }
    // Ambiguous (or no quota family): keep the reset as its own explicit row instead of guessing.
    const key = `reset|${baseKey(reset)}|${resetAtOf(reset) ?? ''}`
    const row = blankTimedRow(key, reset)
    row.kinds = ['reset']
    order.push(key)
    rows.set(key, { records: [reset], row })
  }

  return order.map((key) => rows.get(key)!.row)
}

function applyRecord(row: TimeLimitRow, record: SharedLimitRecord): void {
  if (!row.kinds.includes(record.kind)) row.kinds.push(record.kind)
  row.window ??= windowOf(record)
  row.resetAt ??= resetAtOf(record)
  switch (record.kind) {
    case 'quota':
      row.limit ??= record.limit
      row.used ??= record.used
      row.unit ??= record.unit
      break
    case 'remaining_allowance':
      row.remaining = record.remaining ?? row.remaining
      row.remainingDerived = false
      row.unit ??= record.unit
      break
    case 'api_rate':
      row.limit ??= record.limit
      if (record.remaining !== null) {
        row.remaining = record.remaining
        row.remainingDerived = false
      }
      break
    case 'spend':
      row.limit ??= record.limit
      row.spent ??= record.spent
      row.currency ??= record.currency
      break
    case 'reset':
      break
    default:
      break
  }
}

/** Derive `limit - used` only when both numbers were reported; never invent a value from a missing one. */
function deriveRemaining(row: TimeLimitRow): void {
  if (row.remaining !== null) return
  if (row.limit === null) return
  const consumed = row.used ?? row.spent
  if (consumed === null) return
  row.remaining = Math.max(0, row.limit - consumed)
  row.remainingDerived = true
}

export function limitsView(snapshot: LimitsSnapshot | null): LimitsView {
  if (snapshot === null) return { context: [], timed: [] }
  return {
    context: contextCapacityRows(snapshot.limits),
    timed: timeLimitRows(snapshot.limits)
  }
}

function harnessName(id: string, harnesses: readonly HarnessInfo[]): string {
  return harnesses.find((h) => h.id === id)?.name ?? id
}

/** The limits shown on one harness card, split into the two subscription windows users care about. */
export interface HarnessLimitsCard {
  harness: HarnessLimitsSnapshot
  fiveHour: TimeLimitRow[]
  weekly: TimeLimitRow[]
  other: TimeLimitRow[]
}

export function harnessLimitCards(snapshot: LimitsSnapshot | null, model = ''): HarnessLimitsCard[] {
  if (snapshot === null) return []
  return snapshot.harnesses.map((harness) => {
    const records = harness.records.map((record) => ({
      ...record,
      harnessIds: [harness.harnessId]
    } as SharedLimitRecord))
    const rows = timeLimitRows(records).filter((row) => !model || row.model === null || row.model === model)
    return {
      harness,
      fiveHour: rows.filter((row) => row.window === 'session'),
      weekly: rows.filter((row) => row.window === 'week'),
      other: rows.filter((row) => row.window !== 'session' && row.window !== 'week')
    }
  })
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
          <p className="text-xs text-neutral-500">{harness.harnessId}</p>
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
