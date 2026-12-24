import type { Row } from '../platform/db/connection'
import { TOKEN_CATEGORIES, deltaTokens, emptyTokenCounts, type Charge, type ChargeSource, type Coverage, type TokenCounts, type UsageObservation } from '../../shared/usage/observations'

// usage: storage and idempotent accounting
export const sameTokenCounts = (a: TokenCounts, b: TokenCounts) => TOKEN_CATEGORIES.every((category) => a[category] === b[category])

export const checkpointTokens = (r: Row): TokenCounts => ({
  input: r.input_baseline as number | null,
  output: r.output_baseline as number | null,
  cache_read: r.cache_read_baseline as number | null,
  cache_write: r.cache_write_baseline as number | null,
  reasoning: r.reasoning_baseline as number | null
})

export const checkpointCharge = (r: Row): Charge => r.charge_baseline_amount === null ? null : {
  amount: r.charge_baseline_amount as number,
  currency: r.charge_baseline_currency as string,
  source: r.charge_baseline_source as ChargeSource
}

export const checkpointScope = (identity: UsageObservation['identity'], model: string | null) =>
  (identity.sessionId !== null ? `session:${identity.sessionId}` : `event:${identity.eventId}`) + `#model:${model ?? ''}`

export const countedTokenContribution = (
  observation: UsageObservation, coverage: Coverage, previous: TokenCounts | null, repeated: boolean
): TokenCounts => {
  // Pre-collection is context only. The first cumulative total of a session that predates collection only
  // seeds the baseline (partial); later deltas, and full totals for sessions that started in the window, count.
  const contribution = coverage === 'pre_collection' || repeated
    ? null
    : observation.semantics === 'incremental' || previous === null
      ? (coverage === 'partial' ? null : observation.tokens)
      : deltaTokens(previous, observation.tokens)
  const counted = emptyTokenCounts()
  for (const category of TOKEN_CATEGORIES) {
    counted[category] = observation.tokens[category] === null ? null : (contribution?.[category] ?? 0)
  }
  return counted
}

export const countedChargeContribution = (
  observation: UsageObservation, coverage: Coverage, previous: Charge, repeated: boolean
): Charge => {
  const reported = observation.charge
  if (reported === null) return null
  if (coverage === 'pre_collection' || repeated) return { ...reported, amount: 0 }
  if (observation.semantics === 'incremental') return { ...reported }
  if (previous === null) return coverage === 'partial' ? { ...reported, amount: 0 } : { ...reported }
  if (previous.currency !== reported.currency) return { ...reported }
  return { ...reported, amount: Math.max(0, reported.amount - previous.amount) }
}
