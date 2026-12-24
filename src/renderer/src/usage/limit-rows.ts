import type {
  HarnessLimitsSnapshot,
  LimitKind,
  LimitsSnapshot,
  LimitScope,
  LimitStatus,
  LimitUnit,
  LimitWindow,
  SharedLimitRecord
} from '../../../shared/usage/limits'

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

const HARNESS_NAMES: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'pi'
}

export function harnessName(id: string): string {
  return HARNESS_NAMES[id] ?? id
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
