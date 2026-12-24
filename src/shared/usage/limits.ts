/**
 * Normalized limit, quota and spend contracts.
 *
 * This module is pure: it describes the shape of provider/harness limit data and the rules for safely
 * identifying a logical limit. It does not spawn a harness or read the database (the refresh service in
 * `src/main/usage/limits.ts` does that).
 *
 * ## Availability
 * - `available`: a value was checked successfully and is within the refresh threshold.
 * - `stale`: the last successful value is older than the refresh threshold, or a later refresh failed.
 *   The last usable value is retained; `checkedAt` still points at the successful check.
 * - `unavailable`: no usable value has ever been obtained (no capability, no binary, or the first refresh
 *   failed). `checkedAt` is `null` and no values are invented.
 *
 * ## Unknown values
 * - Genuinely unknown provider/model/scope ids and numbers are `null`; a literal `'unknown'` string is not
 *   used as a stand-in. A reported zero stays `0`: `0` means the provider said zero, `null` means it said
 *   nothing (or gave an unusable value).
 * - Empty or whitespace-only strings normalize to `null`. Invalid, negative and non-finite numbers normalize
 *   to `null` rather than leaking into a consumer.
 * - Timestamps are normalized to ISO-8601 UTC (`Date#toISOString`). An invalid timestamp becomes `null`.
 *
 * ## Sharing
 * Two harnesses can report the same logical limit (e.g. the same Claude account quota). `limitKey` returns a
 * canonical key only when the identity is strong enough to prove that: provider and scope must be known, and
 * account/organization/project/session scopes need an id. Context-window limits also need a model, because
 * they are inherently model-scoped. `null` means "do not merge"; the refresh service keeps the record on its
 * own. Never infer one provider's limit semantics for another.
 */

export const LIMIT_KINDS = [
  'quota',
  'remaining_allowance',
  'reset',
  'context_window',
  'api_rate',
  'spend'
] as const

export type LimitKind = (typeof LIMIT_KINDS)[number]

export const LIMIT_STATUSES = ['available', 'stale', 'unavailable'] as const

export type LimitStatus = (typeof LIMIT_STATUSES)[number]

export const LIMIT_SCOPE_KINDS = ['session', 'account', 'organization', 'project', 'model'] as const

export type LimitScopeKind = (typeof LIMIT_SCOPE_KINDS)[number]

/** The actual scope a provider applies a limit to (not just the harness that reported it). */
export interface LimitScope {
  kind: LimitScopeKind
  /**
   * Stable account/organization/project/session/model id. `null` when the harness does not report one.
   * Without an id, a limit cannot be proven shared with another harness.
   */
  id: string | null
}

export const LIMIT_WINDOWS = ['minute', 'hour', 'day', 'week', 'month', 'session', 'lifetime'] as const

export type LimitWindow = (typeof LIMIT_WINDOWS)[number]

export const LIMIT_UNITS = ['tokens', 'requests', 'credits', 'percent'] as const

/**
 * `percent` is for providers that report only a percentage of an unseen cap (e.g. `24% used`). It is not a
 * token/request count: a `quota` in percent has an implicit limit of 100, and the underlying absolute
 * allowance stays unknown.
 */
export type LimitUnit = (typeof LIMIT_UNITS)[number]

/** Common identity every reported limit carries. `null` means the harness did not say. */
export interface LimitIdentity {
  /** Transport/billing provider (`'anthropic'`, `'openrouter'`, …). */
  provider: string | null
  /** Model the limit applies to; `null` when it is provider-wide/not model-specific, or unknown. */
  model: string | null
}

/** A harness-reported reading. The refresh service owns status, `checkedAt` and the failure reason. */
export interface LimitReadingBase extends LimitIdentity {
  schemaVersion: 1
  scope: LimitScope
}

/** A finite, non-negative quota: how much is allowed and how much was used in the window. */
export interface QuotaLimitReading extends LimitReadingBase {
  kind: 'quota'
  /** Allowed amount in `unit`; `null` if unknown. */
  limit: number | null
  /** Used amount in `unit`; `null` if unknown. */
  used: number | null
  unit: LimitUnit | null
  window: LimitWindow | null
  /** ISO-8601 UTC instant when the window resets; `null` if unknown/not applicable. */
  resetAt: string | null
}

/** The provider's remaining allowance, without necessarily reporting the original quota. */
export interface RemainingAllowanceReading extends LimitReadingBase {
  kind: 'remaining_allowance'
  remaining: number | null
  unit: LimitUnit | null
  window: LimitWindow | null
  resetAt: string | null
}

/** A standalone reset instant (the provider reports when a window resets but not the amounts). */
export interface ResetReading extends LimitReadingBase {
  kind: 'reset'
  window: LimitWindow | null
  resetAt: string | null
}

/** A model's context-window capacity and, optionally, how much of it is currently used. */
export interface ContextWindowLimitReading extends LimitReadingBase {
  kind: 'context_window'
  maxTokens: number | null
  usedTokens: number | null
}

/** An API request/token rate limit for a short rolling or fixed window. */
export interface ApiRateLimitReading extends LimitReadingBase {
  kind: 'api_rate'
  limit: number | null
  remaining: number | null
  window: LimitWindow | null
  resetAt: string | null
}

/** A spend cap, in a currency, for a window. */
export interface SpendLimitReading extends LimitReadingBase {
  kind: 'spend'
  limit: number | null
  spent: number | null
  /** ISO-4217 code (uppercased); `null` if the provider did not report one. */
  currency: string | null
  window: LimitWindow | null
  resetAt: string | null
}

export type LimitReading =
  | QuotaLimitReading
  | RemainingAllowanceReading
  | ResetReading
  | ContextWindowLimitReading
  | ApiRateLimitReading
  | SpendLimitReading

/** Refresh-service-owned state. */
export interface LimitState {
  status: LimitStatus
  /** When the value was successfully checked (ISO-8601 UTC); `null` if it never was. */
  checkedAt: string | null
  /** Why the limit is stale/unavailable; `null` when there is no error. */
  error: string | null
}

/** A normalized limit with its availability state. */
export type LimitRecord = LimitReading & LimitState

export const LIMIT_UNAVAILABLE_REASONS = [
  'unsupported',
  'inaccessible',
  'unauthenticated',
  'unsupported_version',
  'malformed'
] as const

export type LimitUnavailableReason = (typeof LIMIT_UNAVAILABLE_REASONS)[number]

/**
 * A limit kind the harness could not report, and why. This is how "no data" stays explicit instead of
 * looking like "no limit": a missing record never means zero and never means unlimited.
 */
export interface LimitUnavailable {
  kind: LimitKind
  reason: LimitUnavailableReason
  /** Short, bounded, credential-free explanation; `null` when the reason says it all. */
  detail: string | null
}

/** One harness's answer to the optional limit capability. */
export interface LimitReport {
  records: LimitReading[]
  /** Kinds that were checked and could not be reported. Absent means the harness did not say. */
  unavailable?: LimitUnavailable[]
}

/**
 * One registered harness's current limit state: the latest successful readings (if any) plus why they are
 * stale or unavailable. Shared between the refresh service (main) and the renderer, so both sides agree on
 * the shape of an IPC response without the renderer importing main-process code.
 */
export interface HarnessLimitsSnapshot {
  harnessId: string
  status: LimitStatus
  /** Time of the last successful check (ISO-8601 UTC); retained when stale. */
  checkedAt: string | null
  /** Why the data is stale/unavailable; `null` when fresh or merely old. */
  error: string | null
  records: LimitRecord[]
  /** Limit kinds the harness said it could not report, with the reason. */
  unavailable: LimitUnavailable[]
}

/** Everything the limits capability knows right now. */
export interface LimitsSnapshot {
  /** One row per registered harness, in registration order. */
  harnesses: HarnessLimitsSnapshot[]
  /** Cross-harness records; provably shared limits are merged and keep every source harness id. */
  limits: SharedLimitRecord[]
}

/** A limit after cross-harness deduplication. All harnesses that reported it are kept. */
export type SharedLimitRecord = LimitRecord & {
  /** Reporting harness ids, in registration/observation order, without duplicates. */
  harnessIds: string[]
}

/** Attach the refresh service's state to a reported reading. */
export function withLimitState(reading: LimitReading, state: LimitState): LimitRecord {
  return { ...reading, ...state }
}

/* ---------------------------------------------------------------------------------------------------------
 * Canonical identity
 * ------------------------------------------------------------------------------------------------------ */

function windowOf(reading: LimitReading): LimitWindow | null {
  return 'window' in reading ? reading.window : null
}

function resetAtOf(reading: LimitReading): string | null {
  return 'resetAt' in reading ? reading.resetAt : null
}

function measurementOf(reading: LimitReading): string {
  switch (reading.kind) {
    case 'quota':
    case 'remaining_allowance':
      return `${reading.unit ?? ''}`
    case 'spend':
      return `${reading.currency ?? ''}`
    default:
      return ''
  }
}

/**
 * Canonical key for safe cross-harness sharing, or `null` when the record is not provably the same logical
 * limit. It uses provider, model applicability, scope kind/id, limit kind, measurement window/reset
 * dimension, and the measurement unit/currency. Two records with the same key may be surfaced once with
 * both source harnesses; `null` records are always kept separate.
 */
export function limitKey(reading: LimitReading): string | null {
  // The provider is the first thing every shared limit must agree on.
  if (reading.provider === null) return null

  // Account/project/organization/session limits need an identifying id. A model scope may identify itself
  // with either the model field or the scope id.
  if (reading.scope.kind === 'model') {
    if (reading.model === null && reading.scope.id === null) return null
  } else if (reading.scope.id === null) {
    return null
  }

  // A context window is always for a concrete model; without one we cannot prove two are the same.
  if (reading.kind === 'context_window' && reading.model === null) return null

  const model = reading.model ?? '*'
  return [
    'limit',
    reading.provider,
    model,
    reading.scope.kind,
    reading.scope.id ?? '',
    reading.kind,
    windowOf(reading) ?? '',
    resetAtOf(reading) ?? '',
    measurementOf(reading)
  ].join(':')
}

/* ---------------------------------------------------------------------------------------------------------
 * Normalization
 * ------------------------------------------------------------------------------------------------------ */

type UnknownRecord = Record<string, unknown>

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownRecord) : null
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function nonNegativeNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : null
}

/** Provider error text is useful, but unbounded and possibly secret-bearing; keep it short and single-line. */
export function boundedDetail(value: unknown, max = 300): string | null {
  const text = nonEmptyString(value)
  if (text === null) return null
  const single = text.replace(/\s+/g, ' ').trim()
  return single.length > max ? `${single.slice(0, max - 1)}…` : single
}

/** Parse any ISO-8601-compatible timestamp and normalize it to UTC with millisecond precision. */
function isoTime(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

function normalizeScope(value: unknown): LimitScope | null {
  const record = asRecord(value)
  if (!record) return null
  const kind = oneOf(record.kind, LIMIT_SCOPE_KINDS)
  if (!kind) return null
  return { kind, id: nonEmptyString(record.id) }
}

/**
 * Normalize an untrusted harness report. Unknown fields are ignored, malformed numbers/timestamps become
 * `null`, and an unknown kind or missing/invalid scope rejects the whole reading (returns `null`).
 */
export function normalizeLimitReading(value: unknown): LimitReading | null {
  const raw = asRecord(value)
  if (!raw) return null

  const kind = oneOf(raw.kind, LIMIT_KINDS)
  const scope = normalizeScope(raw.scope)
  if (!kind || !scope) return null

  const base: LimitReadingBase = {
    schemaVersion: 1,
    provider: nonEmptyString(raw.provider),
    model: nonEmptyString(raw.model),
    scope
  }
  const window = oneOf(raw.window, LIMIT_WINDOWS)
  const resetAt = isoTime(raw.resetAt)

  switch (kind) {
    case 'quota':
      return {
        ...base,
        kind,
        limit: nonNegativeNumber(raw.limit),
        used: nonNegativeNumber(raw.used),
        unit: oneOf(raw.unit, LIMIT_UNITS),
        window,
        resetAt
      }
    case 'remaining_allowance':
      return {
        ...base,
        kind,
        remaining: nonNegativeNumber(raw.remaining),
        unit: oneOf(raw.unit, LIMIT_UNITS),
        window,
        resetAt
      }
    case 'reset':
      return { ...base, kind, window, resetAt }
    case 'context_window':
      return {
        ...base,
        kind,
        maxTokens: nonNegativeNumber(raw.maxTokens),
        usedTokens: nonNegativeNumber(raw.usedTokens)
      }
    case 'api_rate':
      return {
        ...base,
        kind,
        limit: nonNegativeNumber(raw.limit),
        remaining: nonNegativeNumber(raw.remaining),
        window,
        resetAt
      }
    case 'spend':
      return {
        ...base,
        kind,
        limit: nonNegativeNumber(raw.limit),
        spent: nonNegativeNumber(raw.spent),
        currency: nonEmptyString(raw.currency)?.toUpperCase() ?? null,
        window,
        resetAt
      }
  }
}

/**
 * Normalize an untrusted "could not report this" entry. An unknown kind or reason rejects it; the detail is
 * reduced to one bounded line, and an empty detail becomes `null` rather than an empty string.
 */
export function normalizeLimitUnavailable(value: unknown): LimitUnavailable | null {
  const raw = asRecord(value)
  if (!raw) return null
  const kind = oneOf(raw.kind, LIMIT_KINDS)
  const reason = oneOf(raw.reason, LIMIT_UNAVAILABLE_REASONS)
  if (!kind || !reason) return null
  return { kind, reason, detail: boundedDetail(raw.detail) }
}

/**
 * Normalize a full record (a reading plus availability state). Used for untrusted persisted/emitted data.
 * An unknown kind, scope or status rejects the record.
 */
export function normalizeLimitRecord(value: unknown): LimitRecord | null {
  const reading = normalizeLimitReading(value)
  const raw = asRecord(value)
  if (!reading || !raw) return null
  const status = oneOf(raw.status, LIMIT_STATUSES)
  if (!status) return null
  return withLimitState(reading, {
    status,
    checkedAt: isoTime(raw.checkedAt),
    error: nonEmptyString(raw.error)
  })
}
