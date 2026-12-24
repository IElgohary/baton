/**
 * Analytics query and result contracts: what the UI may ask for, how a query is validated and bounded, and the shape
 * of the rollups it gets back. Observation normalisation, dedupe and attribution live in `observations.ts`.
 *
 * This module is pure: it does not read the database.
 */

import type { BillingBasis, TokenCategory } from './observations'

export const ANALYTICS_SCOPES = ['global', 'board', 'ticket', 'chat'] as const

export type AnalyticsScope = (typeof ANALYTICS_SCOPES)[number]

/**
 * Drill-down dimensions. Each requested grouping is independent: `day` and `resolved_model` produce two
 * separate breakdowns; `model_day` explicitly groups the two together.
 */
export const ANALYTICS_GROUPINGS = [
  'day',
  'model_day',
  'harness',
  'resolved_model',
  'activity_type',
  'ticket',
  'epic',
  'pr_review',
  'run'
] as const

export type AnalyticsGrouping = (typeof ANALYTICS_GROUPINGS)[number]

/** The three attribution surfaces persisted for usage observations. */
export const ANALYTICS_ACTIVITY_KINDS = ['ticket_chat', 'epic_session', 'pr_review'] as const

export type AnalyticsActivityKind = (typeof ANALYTICS_ACTIVITY_KINDS)[number]

/** Untrusted query shape accepted at an IPC/API boundary. `null` means "not filtered". */
export interface AnalyticsQuery {
  /** Inclusive UTC calendar date (`YYYY-MM-DD`). */
  startDate?: string | null
  /** Inclusive UTC calendar date (`YYYY-MM-DD`); the query excludes the following midnight. */
  endDate?: string | null
  /** Exact harness id. */
  harness?: string | null
  /** Exact resolved model id; never falls back to the requested model. */
  resolvedModel?: string | null
  /** One grouping or an array of independent groupings. */
  groupBy?: AnalyticsGrouping | readonly AnalyticsGrouping[] | null
}

export interface AnalyticsDateBoundaries {
  /** Canonical inclusive calendar date, or `null` when unbounded. */
  startDate: string | null
  /** Canonical inclusive calendar date, or `null` when unbounded. */
  endDate: string | null
  /** Inclusive ISO instant (`00:00:00.000Z`) sent to the database, or `null`. */
  startInclusive: string | null
  /** Exclusive ISO instant (next midnight) sent to the database, or `null`. */
  endExclusive: string | null
}

/** Validated, canonical form of an analytics query. */
export interface CanonicalAnalyticsQuery {
  startDate: string | null
  endDate: string | null
  harness: string | null
  resolvedModel: string | null
  /** Deduplicated, in canonical order. Empty means no drill-downs. */
  groupBy: AnalyticsGrouping[]
  dates: AnalyticsDateBoundaries
}

export interface AnalyticsScopeRef {
  kind: AnalyticsScope
  /** Board id for `board`; task id for `ticket`/`chat`; `null` for `global`. */
  id: number | null
}

export const ANALYTICS_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * Convert inclusive UTC calendar dates to the half-open instants used by the database. `endDate` includes its
 * whole day, so the exclusive upper bound is the next midnight. Assumes validated calendar dates; an invalid
 * one makes the corresponding bound `null` rather than inventing a date.
 */
export function analyticsDateBounds(startDate: string | null, endDate: string | null): AnalyticsDateBoundaries {
  const startInclusive = startDate === null ? null : `${startDate}T00:00:00.000Z`
  let endExclusive: string | null = null
  if (endDate !== null) {
    const parts = endDate.split('-').map(Number)
    if (parts.length === 3 && parts.every((n) => Number.isInteger(n))) {
      endExclusive = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + 1)).toISOString()
    }
  }
  return { startDate, endDate, startInclusive, endExclusive }
}

/** Alias kept explicit for callers that only need the start of a UTC day. */
export const startOfUtcDay = (date: string): string => `${date}T00:00:00.000Z`

/** The exclusive end of a UTC calendar day (the next midnight). */
export function endOfUtcDayExclusive(date: string): string {
  if (!validCalendarDate(date)) throw new Error(`Invalid UTC date "${date}"`)
  const [year, month, day] = date.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString()
}

function validCalendarDate(value: string): boolean {
  if (!ANALYTICS_DATE_PATTERN.test(value)) return false
  const [year, month, day] = value.split('-').map(Number)
  if (month < 1 || month > 12 || day < 1 || day > 31) return false
  // Date.UTC normalizes impossible days (e.g. Feb 30); compare the components to reject them.
  const date = new Date(Date.UTC(year, month - 1, day))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
}

function optionalFilterString(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw new Error(`Analytics query: ${name} must be a string`)
  const trimmed = value.trim()
  if (trimmed === '') throw new Error(`Analytics query: ${name} cannot be empty`)
  if (trimmed.length > 256) throw new Error(`Analytics query: ${name} is too long`)
  return trimmed
}

function optionalCalendarDate(value: unknown, name: string): string | null {
  const date = optionalFilterString(value, name)
  if (date === null) return null
  if (!validCalendarDate(date)) {
    throw new Error(`Analytics query: ${name} must be a valid UTC calendar date (YYYY-MM-DD)`)
  }
  return date
}

const GROUPING_ALIASES: Record<string, AnalyticsGrouping> = {
  run: 'run',
  model_day: 'model_day',
  day: 'day',
  utc_day: 'day',
  utcday: 'day',
  harness: 'harness',
  resolved_model: 'resolved_model',
  resolvedmodel: 'resolved_model',
  model: 'resolved_model',
  activity: 'activity_type',
  activity_type: 'activity_type',
  activitytype: 'activity_type',
  ticket: 'ticket',
  ticket_id: 'ticket',
  epic: 'epic',
  epic_id: 'epic',
  pr_review: 'pr_review',
  pr: 'pr_review',
  pull_request: 'pr_review'
}

function canonicalGrouping(value: unknown): AnalyticsGrouping {
  if (typeof value !== 'string') throw new Error('Analytics query: groupBy values must be strings')
  const grouping = GROUPING_ALIASES[value.trim().toLowerCase()]
  if (grouping === undefined) {
    throw new Error(`Analytics query: unknown grouping "${value}" (expected ${ANALYTICS_GROUPINGS.join(', ')})`)
  }
  return grouping
}

function canonicalGroupings(value: unknown): AnalyticsGrouping[] {
  if (value === undefined || value === null) return []
  if (typeof value === 'string') return [canonicalGrouping(value)]
  if (!Array.isArray(value)) throw new Error('Analytics query: groupBy must be a string or an array of strings')
  if (value.length === 0) throw new Error('Analytics query: groupBy cannot be empty')
  const canonical = new Set<AnalyticsGrouping>()
  for (const item of value) canonical.add(canonicalGrouping(item))
  return ANALYTICS_GROUPINGS.filter((grouping) => canonical.has(grouping))
}

const ANALYTICS_QUERY_KEYS = new Set(['startDate', 'endDate', 'harness', 'resolvedModel', 'groupBy'])

/**
 * Validate and canonicalize an untrusted analytics query. Rejects malformed/empty filters, reversed or
 * impossible dates, unknown enum values and unknown keys. Missing fields become explicit `null`/empty values.
 */
export function validateAnalyticsQuery(input: unknown = {}): CanonicalAnalyticsQuery {
  const raw = input === undefined ? {} : input
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Analytics query must be an object')
  }
  const record = raw as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ANALYTICS_QUERY_KEYS.has(key)) throw new Error(`Analytics query: unknown field "${key}"`)
  }

  const startDate = optionalCalendarDate(record.startDate, 'startDate')
  const endDate = optionalCalendarDate(record.endDate, 'endDate')
  if (startDate !== null && endDate !== null && startDate > endDate) {
    throw new Error('Analytics query: startDate must not be after endDate')
  }

  return {
    startDate,
    endDate,
    harness: optionalFilterString(record.harness, 'harness'),
    resolvedModel: optionalFilterString(record.resolvedModel, 'resolvedModel'),
    groupBy: canonicalGroupings(record.groupBy),
    dates: analyticsDateBounds(startDate, endDate)
  }
}

/** Alias for callers that prefer "normalize" over "validate". */
export const normalizeAnalyticsQuery = validateAnalyticsQuery

/** Validate a scope and its id. `global` takes no id; every other scope takes a positive integer. */
export function validateAnalyticsScope(scope: unknown, id?: unknown): AnalyticsScopeRef {
  if (typeof scope !== 'string' || !(ANALYTICS_SCOPES as readonly string[]).includes(scope)) {
    throw new Error(`Analytics scope must be one of ${ANALYTICS_SCOPES.join(', ')}`)
  }
  const kind = scope as AnalyticsScope
  if (kind === 'global') {
    if (id !== undefined && id !== null) throw new Error('Analytics scope "global" does not take an id')
    return { kind, id: null }
  }
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
    throw new Error(`Analytics scope "${kind}" requires a positive integer id`)
  }
  return { kind, id }
}

/* ---------------------------------------------------------------------------------------------------------
 * Analytics response contract
 * ------------------------------------------------------------------------------------------------------ */

export type AnalyticsTokenTotals = Record<TokenCategory, number>

/**
 * How many observations reported each category. `absent` means the harness did not report the category at all;
 * `reportedZeros` are real reported zeroes. Together they keep a reported `0` distinct from missing data.
 */
export interface AnalyticsTokenCategoryCoverage {
  observations: number
  reportedZeros: number
  absent: number
}

export type AnalyticsTokenCoverage = Record<TokenCategory, AnalyticsTokenCategoryCoverage>

export interface AnalyticsMoneyTotal {
  currency: string
  amount: number
}

export interface AnalyticsChargeCoverage {
  /** Observations with a reported charge row (including a reported zero). */
  reported: number
  /** Observations without any reported charge row. */
  absent: number
  /** Reported charge rows whose amount was exactly zero. */
  reportedZeros: number
}

/** Counts of observations by rate-card pricing coverage. Pre-collection observations are excluded. */
export interface AnalyticsCostCoverage {
  priced: number
  partial: number
  unpriced: number
}

export interface AnalyticsRollup {
  observations: number
  collectedObservations: number
  partialObservations: number
  preCollectionObservations: number
  /** Counted token contribution per category. */
  tokens: AnalyticsTokenTotals
  tokenCoverage: AnalyticsTokenCoverage
  /** Counted contribution of charges reported by the harness/rate card, kept per currency. */
  reportedCharges: AnalyticsMoneyTotal[]
  /** Pi-reported cost amounts; these are also included in reportedCharges, not additional spending. */
  piReportedCosts: AnalyticsMoneyTotal[]
  /** Provider-verified per-request charges, kept separately from harness amounts. */
  verifiedCharges: AnalyticsMoneyTotal[]
  verifiedChargeCount: number
  /** API-equivalent estimates (rate-card substitutions), kept per currency. */
  estimates: AnalyticsMoneyTotal[]
  /** Estimated Google API-equivalent costs for metered or unknown billing, not verified charges. */
  googleApiEstimates: AnalyticsMoneyTotal[]
  /** Counts of observations by known payment method. */
  billingCounts: Record<BillingBasis, number>
  chargeCoverage: AnalyticsChargeCoverage
  costCoverage: AnalyticsCostCoverage
}

export interface AnalyticsActivityRollup extends AnalyticsRollup {
  kind: AnalyticsActivityKind
}

export interface AnalyticsGroup {
  groupBy: AnalyticsGrouping
  /** Stable key within this grouping (a date, id, model, harness or activity kind). */
  key: string
  /** UTC day (`YYYY-MM-DD`) for day groups. */
  day: string | null
  harness: string | null
  resolvedModel: string | null
  activity: AnalyticsActivityKind | null
  ticketId: number | null
  /** Board containing a ticket group, if its attribution has one. */
  boardId?: number | null
  ticketTitle: string | null
  epicId: number | null
  epicTitle: string | null
  prNumber: number | null
  prUrl: string | null
  totals: AnalyticsRollup
}

/** Pre-collection context only: these rows are never added to collected usage totals. */
export interface AnalyticsPreCollection {
  observations: number
  /** Reported (not counted) tokens, per category, for context. */
  reportedTokens: AnalyticsTokenTotals
  reportedCharges: AnalyticsMoneyTotal[]
}

export interface AnalyticsResult {
  scope: AnalyticsScopeRef
  query: CanonicalAnalyticsQuery
  totals: AnalyticsRollup
  activity: AnalyticsActivityRollup[]
  groups: AnalyticsGroup[]
  preCollection: AnalyticsPreCollection
}

/** A zeroed rollup, useful for accumulating from an empty observation set. */
export function emptyAnalyticsRollup(): AnalyticsRollup {
  return {
    observations: 0,
    collectedObservations: 0,
    partialObservations: 0,
    preCollectionObservations: 0,
    tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
    tokenCoverage: {
      input: { observations: 0, reportedZeros: 0, absent: 0 },
      output: { observations: 0, reportedZeros: 0, absent: 0 },
      cache_read: { observations: 0, reportedZeros: 0, absent: 0 },
      cache_write: { observations: 0, reportedZeros: 0, absent: 0 },
      reasoning: { observations: 0, reportedZeros: 0, absent: 0 }
    },
    reportedCharges: [],
    piReportedCosts: [],
    verifiedCharges: [],
    verifiedChargeCount: 0,
    estimates: [],
    googleApiEstimates: [],
    billingCounts: { subscription: 0, metered: 0, unknown: 0 },
    chargeCoverage: { reported: 0, absent: 0, reportedZeros: 0 },
    costCoverage: { priced: 0, partial: 0, unpriced: 0 }
  }
}
