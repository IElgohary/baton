import { type AnalyticsActivityKind } from '../../shared/usage/analytics'
import { type Charge, type CollectionStatusKind, type TokenCounts, type UsageObservation } from '../../shared/usage/observations'

/** A stored observation plus the contribution this write was allowed to count. */
export interface StoredUsageObservation extends UsageObservation {
  id: number
  dedupeKey: string
  /** Counted contribution per reported category; `null` where the category was not reported. */
  countedTokens: TokenCounts
  /** The counted contribution, separate from the harness-reported `charge`. */
  countedCharge: Charge
  verifiedCharge: { amount: number; currency: string } | null
}

export interface UsageRecordResult {
  observation: StoredUsageObservation
  /** False for an exact replay (the stored observation is returned unchanged). */
  inserted: boolean
  /** True for an exact replay or a repeated cumulative total that contributes nothing new. */
  duplicate: boolean
  countedTokens: TokenCounts
  countedCharge: Charge
}

export interface UsageObservationFilter {
  boardId?: number
  taskId?: number
  epicId?: number
  prNumber?: number
  sessionId?: string
  eventId?: string
  attempt?: number
  /** Restrict one attribution surface (`ticket_chat`, `epic_session` or `pr_review`). */
  attributionKind?: AnalyticsActivityKind
  /** Inclusive lower bound on `observed_at` (ISO instant). */
  observedFrom?: string
  /** Exclusive upper bound on `observed_at` (ISO instant). */
  observedUntil?: string
  /** Exact harness id. */
  harnessId?: string
  /** Exact resolved model id; no requested-model fallback. */
  resolvedModel?: string
}

export interface UsageCollectionRecord {
  status: CollectionStatusKind
  startedAt: string | null
}

export interface UsageCheckpoint {
  scopeKey: string
  scopeKind: 'session' | 'event'
  sessionId: string | null
  lastEventId: string
  lastAttempt: number
  lastObservedAt: string
  /** Model the cumulative baseline belongs to (resolved model, else requested model); `null` when unknown. */
  modelKey: string | null
  tokens: TokenCounts
  charge: Charge
}

/* ---------------------------------------------------------------------------------------------------------
 * Analytics accumulation
 *
 * Money is accumulated in integer nano-units so totals and drill-down groups reconcile exactly, regardless of
 * the order observations are added. Currencies are never added together.
 * ------------------------------------------------------------------------------------------------------ */
