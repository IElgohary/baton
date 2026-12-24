import { createHash } from 'node:crypto'
import {
  TOKEN_CATEGORIES,
  emptyTokenCounts,
  normalizeTokenCounts,
  normalizeUsagePayload,
  type BillingBasis,
  type Charge,
  type ModelIdentity,
  type TokenCounts,
  type UsageSemantics
} from '../../shared/usage/analytics'

/**
 * One usage observation as a harness parser reports it, before the session adds the Baton identity
 * (attribution, run, attempt, harness version, collection window).
 *
 * `observedAt` may be `null` when the CLI does not timestamp its payload; the session then uses a stable
 * fallback instead of inventing a random id, so a replayed stream stays deduplicable.
 */
export interface HarnessUsageEvent {
  /** Stable id of this observation: a native message/response id, or a deterministic derived id. */
  eventId: string
  /** Harness session id carried by the payload, when it reports one. */
  sessionId: string | null
  /** When the harness produced the numbers (ISO 8601, UTC); `null` when unknown. */
  observedAt: string | null
  durationMs: number | null
  tokens: TokenCounts
  charge: Charge
  model: ModelIdentity
  semantics: UsageSemantics
  billingBasis: BillingBasis
}

/** True when any token category was reported (a reported zero counts; all-`null` means no usage payload). */
export function hasReportedTokens(tokens: TokenCounts): boolean {
  return TOKEN_CATEGORIES.some((category) => tokens[category] !== null)
}

/** Sum per-count totals; a category is reported only if at least one source reported it. */
export function sumTokenCounts(counts: TokenCounts[]): TokenCounts {
  const total = emptyTokenCounts()
  for (const count of counts) {
    for (const category of TOKEN_CATEGORIES) {
      const value = count[category]
      if (value === null) continue
      total[category] = (total[category] ?? 0) + value
    }
  }
  return total
}

/** A stable, source-specific id for a payload that has no native message/response id. */
export function derivedUsageEventId(source: string, parts: readonly unknown[]): string {
  const hash = createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 20)
  return `${source}:${hash}`
}

/** Milliseconds since the epoch (or an ISO string) → ISO 8601; anything unusable → null. */
export function usageTimestamp(value: unknown): string | null {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return null
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString()
  }
  return null
}

/** Milliseconds from a duration in seconds, when the CLI reports seconds. */
export function durationMsFromSeconds(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : null
}

export interface NormalizeHarnessUsageOptions {
  eventId: string
  semantics: UsageSemantics
  sessionId?: string | null
  observedAt?: string | null
  durationMs?: number | null
  /** Model fields read from session state when the payload itself does not report them. */
  model?: Partial<ModelIdentity> | null
  /** Override the tokens read from the payload (e.g. a sum of mirrored per-message records). */
  tokens?: TokenCounts
  /** Override the charge read from the payload (e.g. a step delta of a cumulative cost). */
  charge?: Charge
  billingBasis?: BillingBasis
}

/**
 * Normalize any harness payload into the transport event. Unknown fields are ignored; unreported categories stay
 * `null` and a reported `0` stays `0`.
 */
export function normalizeHarnessUsage(raw: unknown, options: NormalizeHarnessUsageOptions): HarnessUsageEvent {
  const parsed = normalizeUsagePayload(raw, { semantics: options.semantics })
  return {
    eventId: options.eventId,
    sessionId: options.sessionId ?? null,
    observedAt: options.observedAt ?? null,
    durationMs: options.durationMs ?? null,
    tokens: options.tokens ?? parsed.tokens,
    charge: options.charge === undefined ? parsed.charge : options.charge,
    model: {
      provider: parsed.model.provider ?? options.model?.provider ?? null,
      requestedModel: parsed.model.requestedModel ?? options.model?.requestedModel ?? null,
      resolvedModel: parsed.model.resolvedModel ?? options.model?.resolvedModel ?? null
    },
    semantics: options.semantics,
    billingBasis: options.billingBasis ?? 'unknown'
  }
}
