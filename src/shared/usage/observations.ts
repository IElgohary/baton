/**
 * Usage observation & attribution contracts.
 *
 * This module is pure: it describes the shape of a usage observation and the rules for interpreting one.
 * It does not read the database, spawn a harness or talk over IPC (those land in later steps).
 *
 * ## Unknown values
 * - For a value the harness did not report, `null` is used (provider, model, counts, timestamps, …). The
 *   literal string `'unknown'` is not a stand-in for a missing value; only the `BillingBasis` and
 *   `CollectionStatusKind` enums define `'unknown'` as one of their states.
 * - A reported zero stays `0`: `0` means the harness said zero, `null` means the harness said nothing.
 * - Empty or whitespace-only strings normalize to `null` (e.g. `requestedModel: ''` is the harness default).
 *
 * ## Cumulative vs incremental
 * The semantics belong to the observation, not to the harness, so a consumer never has to know which CLI
 * produced it:
 * - `cumulative`: the token counts are the total since the session/collection baseline. An observation's
 *   contribution is `current - previous baseline` for that `sessionId` (see `deltaTokens`).
 * - `incremental`: the token counts cover only this step. An observation's contribution is its own counts;
 *   observations for the same session are summed.
 *
 * ## Resume
 * A resumed session keeps the same `sessionId` (and the same Baton `runId`), but increments `attempt`.
 * The cumulative baseline is keyed by `sessionId` and is NOT reset on resume: the counter continues, so the
 * next observation's delta is taken against the last cumulative total, not against zero. Incremental
 * observations are simply summed across attempts. `attempt` alone never identifies an observation; see
 * `observationDedupeKey`.
 *
 * ## Duplicates
 * - Exact replay: the same `eventId` observed twice (a replayed stream or a retried emit). Keep the first,
 *   drop later ones. `observationDedupeKey` is the dedupe key.
 * - Repeated cumulative total: same `sessionId`, same cumulative totals, later `observedAt`. It contributes
 *   a zero delta and must not be charged again, but it may still be stored for its timestamp.
 * - Counter reset: a cumulative total lower than the baseline (the harness restarted its counter). The
 *   baseline resets to the new value and the observation is marked `coverage: 'partial'`.
 *
 * ## Collection start
 * `startedAt` is when usage collection began for this installation, stored once.
 * - `observedAt < startedAt` -> `pre_collection`: no numbers are expected; the observation is context only.
 * - A cumulative observation whose baseline was observed before `startedAt` -> `partial`: the first delta
 *   after the start is incomplete because the earlier part of the session was never collected.
 * - `status: 'disabled'` -> observations are not recorded at all; `'unknown'` -> the harness does not report
 *   usage. `classifyCoverage` treats both (and `'not_started'`) as `pre_collection`.
 */

export const TOKEN_CATEGORIES = ['input', 'output', 'cache_read', 'cache_write', 'reasoning'] as const

export type TokenCategory = (typeof TOKEN_CATEGORIES)[number]

/** Per-category counts. `null` = the harness did not report that category. A reported `0` stays `0`. */
export type TokenCounts = Record<TokenCategory, number | null>

/** Provider and model identity: what was asked for vs. what the harness says it actually used. */
export interface ModelIdentity {
  /** Transport/billing provider (`'anthropic'`, `'openrouter'`, …); `null` when the harness does not say. */
  provider: string | null
  /** What Baton asked for: card/column model or harness default (`''` normalizes to `null`). */
  requestedModel: string | null
  /** What the harness says it actually used (`'claude-opus-4-…'`); `null` when unknown. */
  resolvedModel: string | null
}

export const CHARGE_SOURCES = ['harness', 'rate_card'] as const

export type ChargeSource = (typeof CHARGE_SOURCES)[number]

/** A charge reported by the harness, or computed from a rate card. */
export interface ReportedCharge {
  /** Amount in `currency` units. */
  amount: number
  /** ISO 4217 currency code, e.g. `'USD'`. */
  currency: string
  /** Who computed the number. */
  source: ChargeSource
}

/** `null` = no charge reported (the harness does not report cost, or the value was unusable). */
export type Charge = ReportedCharge | null

export const BILLING_BASES = ['subscription', 'metered', 'unknown'] as const

/**
 * How tokens are billed:
 * - `subscription`: a flat plan covers them (Claude Pro/Max, Copilot), not billed per token.
 * - `metered`: per-token API billing.
 * - `unknown`: the app cannot tell (the harness does not say).
 */
export type BillingBasis = (typeof BILLING_BASES)[number]

export type UsageSemantics = 'cumulative' | 'incremental'

/** Identity of one observation. `eventId` is the dedupe key; `attempt` bumps on a resume. */
export interface EventIdentity {
  /** Stable id of this observation (harness event id or a derived one). */
  eventId: string
  /** Harness session id (Claude `session_id`, pi session id, Antigravity `conversation_id`); `null` if unknown. */
  sessionId: string | null
  /** Baton's `runs.id`; `null` for observations with no run row (e.g. an epic session). */
  runId: number | null
  /** 1-based index of the process started for this session. A resume bumps it. */
  attempt: number
}

export const TICKET_CHAT_TRIGGERS = ['column_trigger', 'run_again', 'answer', 'follow_up', 'new_session'] as const

export type TicketChatTrigger = (typeof TICKET_CHAT_TRIGGERS)[number]

export const EPIC_SESSION_MODES = ['brainstorm', 'breakdown'] as const

export type EpicSessionMode = (typeof EPIC_SESSION_MODES)[number]

/** A card session the user talks to: column trigger, "Run again", an answer, follow-up or a new session. */
export interface TicketChatAttribution {
  kind: 'ticket_chat'
  boardId: number
  taskId: number
  epicId: number | null
  trigger: TicketChatTrigger
}

/** An epic brainstorm or task-breakdown session. */
export interface EpicSessionAttribution {
  kind: 'epic_session'
  boardId: number
  epicId: number
  mode: EpicSessionMode
}

/** A session that reviews a pull request (`task.pr_number != null`). */
export interface PrReviewAttribution {
  kind: 'pr_review'
  boardId: number
  taskId: number
  prNumber: number
  prUrl: string | null
}

/**
 * One shape per activity surface. `pr_review` takes precedence over `ticket_chat` for a card that carries a
 * PR number: the same session is a PR review.
 */
export type ActivityAttribution = TicketChatAttribution | EpicSessionAttribution | PrReviewAttribution

export interface ObservationTimestamps {
  /** When the harness produced the numbers (ISO 8601, UTC). */
  observedAt: string
  /** When the session process started (ISO 8601, UTC); `null` if unknown. */
  sessionStartedAt: string | null
  /** When Baton recorded the observation (ISO 8601, UTC). */
  collectedAt: string
  /** Step duration in ms; `null` if unknown. */
  durationMs: number | null
}

export const COLLECTION_STATUSES = ['active', 'not_started', 'disabled', 'unknown'] as const

export type CollectionStatusKind = (typeof COLLECTION_STATUSES)[number]

/** `collected` = complete numbers; `pre_collection` = before collection began (context only); `partial` = first
 * cumulative delta after collection began, with a pre-start baseline (unknown earlier usage). */
export type Coverage = 'collected' | 'pre_collection' | 'partial'

export interface CollectionState {
  status: CollectionStatusKind
  coverage: Coverage
}

export interface HarnessIdentity {
  id: string
  version: string | null
}

/** The contract every persisted/emitted usage observation follows. */
export interface UsageObservation {
  schemaVersion: 1
  event: 'usage_observation'
  identity: EventIdentity
  attribution: ActivityAttribution
  model: ModelIdentity
  tokens: TokenCounts
  semantics: UsageSemantics
  charge: Charge
  billingBasis: BillingBasis
  timestamps: ObservationTimestamps
  collection: CollectionState
  harness: HarnessIdentity
}

/* ---------------------------------------------------------------------------------------------------------
 * Normalization helpers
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

function firstNumber(record: UnknownRecord, keys: readonly string[]): number | null {
  for (const key of keys) {
    if (!(key in record)) continue
    const value = nonNegativeNumber(record[key])
    if (value !== null) return value
  }
  return null
}

const TOKEN_ALIASES: Record<TokenCategory, readonly string[]> = {
  input: ['input_tokens', 'inputTokens', 'input'],
  output: ['output_tokens', 'outputTokens', 'output'],
  cache_read: ['cache_read_input_tokens', 'cacheReadInputTokens', 'cache_read_tokens', 'cacheReadTokens', 'cache_read', 'cacheRead'],
  cache_write: [
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
    'cache_write_tokens',
    'cacheWriteTokens',
    'cache_creation_tokens',
    'cacheCreationTokens',
    'cache_write',
    'cacheWrite',
    'cache_creation',
    'cacheCreation'
  ],
  reasoning: ['thinking_tokens', 'thinkingTokens', 'reasoning_tokens', 'reasoningTokens', 'thinking', 'reasoning']
}

/** The object that carries token counts: the payload itself or its `usage` / `tokens` (also under `message`). */
function tokenSource(raw: unknown): UnknownRecord | null {
  const record = asRecord(raw)
  if (!record) return null
  const message = asRecord(record.message)
  const data = asRecord(record.data)
  return (
    asRecord(record.usage) ??
    asRecord(record.tokens) ??
    asRecord(message?.usage) ??
    asRecord(message?.tokens) ??
    asRecord(data?.usage) ??
    asRecord(data?.tokens) ??
    record
  )
}

export function emptyTokenCounts(): TokenCounts {
  return { input: null, output: null, cache_read: null, cache_write: null, reasoning: null }
}

/** Read token counts from any supported harness payload. Unknown categories are ignored, missing ones are `null`. */
export function normalizeTokenCounts(raw: unknown): TokenCounts {
  const counts = emptyTokenCounts()
  const source = tokenSource(raw)
  if (!source) return counts
  for (const category of TOKEN_CATEGORIES) counts[category] = firstNumber(source, TOKEN_ALIASES[category])
  return counts
}

/** `''` / whitespace / non-string -> `null`; otherwise the trimmed model alias or id. */
export function normalizeRequestedModel(raw: unknown): string | null {
  return nonEmptyString(raw)
}

/** Extract provider and model ids from a payload, ignoring unknown fields. */
export function normalizeModelIdentity(raw: unknown): ModelIdentity {
  const record = asRecord(raw)
  if (!record) return { provider: null, requestedModel: null, resolvedModel: null }

  const message = asRecord(record.message)
  const data = asRecord(record.data)
  const model = asRecord(record.model) ?? asRecord(message?.model) ?? asRecord(data?.model)
  const provider =
    nonEmptyString(model?.provider) ??
    nonEmptyString(record.provider) ??
    nonEmptyString(message?.provider) ??
    nonEmptyString(data?.provider) ??
    null
  const modelId =
    nonEmptyString(record.responseModel) ??
    nonEmptyString(record.response_model) ??
    nonEmptyString(message?.responseModel) ??
    nonEmptyString(message?.response_model) ??
    nonEmptyString(data?.responseModel) ??
    nonEmptyString(data?.response_model) ??
    nonEmptyString(model?.id) ??
    nonEmptyString(model?.modelId) ??
    nonEmptyString(model?.model_id) ??
    nonEmptyString(model?.model) ??
    nonEmptyString(model?.name) ??
    nonEmptyString(record.model) ??
    nonEmptyString(message?.model) ??
    nonEmptyString(data?.model) ??
    nonEmptyString(record.resolvedModel) ??
    nonEmptyString(record.resolved_model) ??
    nonEmptyString(record.modelId) ??
    nonEmptyString(record.model_id) ??
    null
  const requestedModel = normalizeRequestedModel(record.requestedModel) ?? normalizeRequestedModel(record.requested_model)

  return { provider, requestedModel, resolvedModel: modelId }
}

/** The resolved model wins; the requested alias is only a fallback. */
export function modelKey(model: ModelIdentity): string | null {
  return model.resolvedModel ?? model.requestedModel ?? null
}

function isChargeSource(value: unknown): value is ChargeSource {
  return typeof value === 'string' && (CHARGE_SOURCES as readonly string[]).includes(value)
}

/**
 * Read a reported charge from `cost.total` / `total_cost_usd` / `totalCost` / `amount`.
 * Unusable numbers (non-numeric, negative, NaN, Infinity) -> `null`; a reported `0` is kept.
 */
export function normalizeCharge(raw: unknown, fallbackSource: ChargeSource = 'harness'): Charge {
  const record = asRecord(raw)
  if (!record) return null

  const charge = asRecord(record.charge)
  // pi reports cost inside `usage` (or `message.usage`); Claude reports `total_cost_usd` at the top.
  const usage = tokenSource(record)
  const cost = asRecord(record.cost)
  const usageCost = asRecord(usage?.cost)
  const candidates: unknown[] = [
    charge?.amount,
    record.total_cost_usd,
    record.totalCost,
    record.total_cost,
    record.cost_usd,
    record.costUsd,
    record.amount,
    record.cost,
    cost?.total,
    cost?.totalCost,
    cost?.total_cost_usd,
    cost?.amount,
    usage?.total_cost_usd,
    usage?.totalCost,
    usageCost?.total,
    usageCost?.totalCost,
    usageCost?.total_cost_usd,
    usageCost?.amount
  ]

  let amount: number | null = null
  for (const candidate of candidates) {
    amount = nonNegativeNumber(candidate)
    if (amount !== null) break
  }
  if (amount === null) return null

  const currency = nonEmptyString(charge?.currency) ?? nonEmptyString(record.currency) ?? 'USD'
  const source = isChargeSource(charge?.source)
    ? charge.source
    : isChargeSource(record.source)
      ? record.source
      : fallbackSource
  return { amount, currency: currency.toUpperCase(), source }
}

/** `subscription` / `metered` pass through; anything unrecognized is `unknown`. */
export function normalizeBillingBasis(raw: unknown): BillingBasis {
  return typeof raw === 'string' && (BILLING_BASES as readonly string[]).includes(raw)
    ? (raw as BillingBasis)
    : 'unknown'
}

export interface NormalizeUsageOptions {
  semantics: UsageSemantics
  /** Who computed the charge when the payload does not say. Defaults to `'harness'`. */
  chargeSource?: ChargeSource
}

export interface NormalizedUsage {
  tokens: TokenCounts
  charge: Charge
  model: ModelIdentity
  semantics: UsageSemantics
}

/**
 * Normalize any harness usage payload into the contract. Unknown fields are ignored rather than surfaced or
 * treated as errors; a malformed payload yields all-unknown values instead of throwing.
 */
export function normalizeUsagePayload(raw: unknown, options: NormalizeUsageOptions): NormalizedUsage {
  return {
    tokens: normalizeTokenCounts(raw),
    charge: normalizeCharge(raw, options.chargeSource),
    model: normalizeModelIdentity(raw),
    semantics: options.semantics
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Cumulative / incremental accounting
 * ------------------------------------------------------------------------------------------------------ */

/** Per-category delta. `null` if either side is unknown; a decrease is clamped to `0` (see `countersReset`). */
export function deltaTokens(previous: TokenCounts, current: TokenCounts): TokenCounts {
  const delta = emptyTokenCounts()
  for (const category of TOKEN_CATEGORIES) {
    const before = previous[category]
    const after = current[category]
    delta[category] = before === null || after === null ? null : Math.max(0, after - before)
  }
  return delta
}

/** True when any reported category decreased: a cumulative counter reset, so the baseline must be rebuilt. */
export function countersReset(previous: TokenCounts, current: TokenCounts): boolean {
  return TOKEN_CATEGORIES.some((category) => {
    const before = previous[category]
    const after = current[category]
    return before !== null && after !== null && after < before
  })
}

function sameTokenCounts(a: TokenCounts, b: TokenCounts): boolean {
  return TOKEN_CATEGORIES.every((category) => a[category] === b[category])
}

/** Stable dedupe key for an observation. A resume (`attempt`) produces a different key for the same session. */
export function observationDedupeKey(observation: Pick<UsageObservation, 'identity' | 'semantics'>): string {
  const { identity, semantics } = observation
  return `${identity.sessionId ?? identity.eventId}#${identity.attempt}#${semantics}#${identity.eventId}`
}

/**
 * True when the candidate must not add usage again: an exact replay (same dedupe key) or a repeated cumulative
 * total for the same session (zero delta). A repeated cumulative observation may still be stored for its
 * timestamp; it just does not contribute counts or a charge a second time.
 */
export function isDuplicateObservation(
  known: Pick<UsageObservation, 'identity' | 'semantics' | 'tokens'>,
  candidate: Pick<UsageObservation, 'identity' | 'semantics' | 'tokens'>
): boolean {
  if (observationDedupeKey(known) === observationDedupeKey(candidate)) return true
  const sessionId = known.identity.sessionId
  return (
    sessionId !== null &&
    sessionId === candidate.identity.sessionId &&
    known.semantics === 'cumulative' &&
    candidate.semantics === 'cumulative' &&
    sameTokenCounts(known.tokens, candidate.tokens)
  )
}

/* ---------------------------------------------------------------------------------------------------------
 * Collection coverage
 * ------------------------------------------------------------------------------------------------------ */

export interface CoverageContext {
  status: CollectionStatusKind
  /** When usage collection began (ISO 8601, UTC); `null` when it never started. */
  startedAt: string | null
  /**
   * When the cumulative baseline used for this observation was collected (ISO 8601, UTC); `null` when there is
   * no baseline yet.
   */
  baselineObservedAt?: string | null
  /** True when `countersReset(baseline, observation.tokens)` found a decrease; the baseline must be rebuilt. */
  counterReset?: boolean
}

function isBefore(a: string, b: string): boolean {
  const left = Date.parse(a)
  const right = Date.parse(b)
  return Number.isFinite(left) && Number.isFinite(right) && left < right
}

/**
 * Classify an observation against the collection window. Only `'active'` collection can produce collected
 * numbers; every other status (collection not started, disabled, or the harness does not report usage) leaves
 * observations outside the collected window.
 */
export function classifyCoverage(
  observation: Pick<UsageObservation, 'timestamps' | 'semantics'>,
  collection: CoverageContext
): Coverage {
  const { observedAt, sessionStartedAt } = observation.timestamps
  if (collection.status !== 'active' || collection.startedAt === null) return 'pre_collection'
  if (isBefore(observedAt, collection.startedAt)) return 'pre_collection'
  if (observation.semantics !== 'cumulative') return 'collected'
  if (collection.counterReset === true) return 'partial'

  const baselineObservedAt = collection.baselineObservedAt ?? null
  if (baselineObservedAt !== null) {
    return isBefore(baselineObservedAt, collection.startedAt) ? 'partial' : 'collected'
  }

  // No baseline was collected: if the session already ran before collection started, its first cumulative
  // total contains uncollected usage and can only seed a partial baseline.
  return sessionStartedAt !== null && isBefore(sessionStartedAt, collection.startedAt) ? 'partial' : 'collected'
}

/* ---------------------------------------------------------------------------------------------------------
 * Attribution
 * ------------------------------------------------------------------------------------------------------ */

export interface TicketChatAttributionInput {
  boardId: number
  taskId: number
  epicId?: number | null
  trigger: TicketChatTrigger
}

export interface EpicSessionAttributionInput {
  boardId: number
  epicId: number
  mode: EpicSessionMode
}

export interface PrReviewAttributionInput {
  boardId: number
  taskId: number
  prNumber: number
  prUrl?: string | null
}

function requiredId(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer (got ${String(value)})`)
  }
  return value
}

function optionalId(value: unknown, name: string): number | null {
  return value === undefined || value === null ? null : requiredId(value, name)
}

function requiredEnum<T extends string>(value: unknown, allowed: readonly T[], name: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of ${allowed.join(', ')} (got ${String(value)})`)
  }
  return value as T
}

/** A bad attribution is a programming error, not a silent drop: missing/invalid ids throw. */
export function buildTicketChatAttribution(input: TicketChatAttributionInput): TicketChatAttribution {
  return {
    kind: 'ticket_chat',
    boardId: requiredId(input.boardId, 'boardId'),
    taskId: requiredId(input.taskId, 'taskId'),
    epicId: optionalId(input.epicId, 'epicId'),
    trigger: requiredEnum(input.trigger, TICKET_CHAT_TRIGGERS, 'trigger')
  }
}

/** A bad attribution is a programming error, not a silent drop: missing/invalid ids throw. */
export function buildEpicSessionAttribution(input: EpicSessionAttributionInput): EpicSessionAttribution {
  return {
    kind: 'epic_session',
    boardId: requiredId(input.boardId, 'boardId'),
    epicId: requiredId(input.epicId, 'epicId'),
    mode: requiredEnum(input.mode, EPIC_SESSION_MODES, 'mode')
  }
}

/** A bad attribution is a programming error, not a silent drop: missing/invalid ids throw. */
export function buildPrReviewAttribution(input: PrReviewAttributionInput): PrReviewAttribution {
  return {
    kind: 'pr_review',
    boardId: requiredId(input.boardId, 'boardId'),
    taskId: requiredId(input.taskId, 'taskId'),
    prNumber: requiredId(input.prNumber, 'prNumber'),
    prUrl: nonEmptyString(input.prUrl)
  }
}

/**
 * Parse untrusted attribution data (e.g. a stored row). Returns `null` for an unknown kind or invalid ids
 * instead of throwing; unknown extra fields are ignored.
 */
export function normalizeActivityAttribution(raw: unknown): ActivityAttribution | null {
  const record = asRecord(raw)
  if (!record) return null

  try {
    switch (record.kind) {
      case 'ticket_chat':
        return buildTicketChatAttribution({
          boardId: requiredId(record.boardId, 'boardId'),
          taskId: requiredId(record.taskId, 'taskId'),
          epicId: optionalId(record.epicId, 'epicId'),
          trigger: requiredEnum(record.trigger, TICKET_CHAT_TRIGGERS, 'trigger')
        })
      case 'epic_session':
        return buildEpicSessionAttribution({
          boardId: requiredId(record.boardId, 'boardId'),
          epicId: requiredId(record.epicId, 'epicId'),
          mode: requiredEnum(record.mode, EPIC_SESSION_MODES, 'mode')
        })
      case 'pr_review':
        return buildPrReviewAttribution({
          boardId: requiredId(record.boardId, 'boardId'),
          taskId: requiredId(record.taskId, 'taskId'),
          prNumber: requiredId(record.prNumber, 'prNumber'),
          prUrl: nonEmptyString(record.prUrl)
        })
      default:
        return null
    }
  } catch {
    return null
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Analytics queries and rollups
 *
 * A query is validated once at the boundary and canonicalized into the exact values every query layer uses.
 * Dates are UTC calendar dates (`YYYY-MM-DD`): `startDate` is inclusive from 00:00:00Z and `endDate` is
 * inclusive through the following midnight. The database query is half-open (`>= start`, `< endExclusive`).
 * ------------------------------------------------------------------------------------------------------ */
