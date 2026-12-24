import type { StoredUsageObservation } from './types'
import { emptyAnalyticsRollup, type AnalyticsGroup, type AnalyticsGrouping, type AnalyticsMoneyTotal, type AnalyticsRollup } from '../../shared/usage/analytics'
import { TOKEN_CATEGORIES } from '../../shared/usage/observations'
import { priceUsage, type PricingCoverage, type PricingCatalog } from '../../shared/usage/pricing'

export const MONEY_SCALE = 1_000_000_000
export type MoneySum = Map<string, number>

export type MutableRollup = Omit<AnalyticsRollup, 'reportedCharges' | 'piReportedCosts' | 'verifiedCharges' | 'estimates' | 'googleApiEstimates'> & {
  reportedCharges: MoneySum
  piReportedCosts: MoneySum
  verifiedCharges: MoneySum
  estimates: MoneySum
  googleApiEstimates: MoneySum
}

export type MutableGroup = Omit<AnalyticsGroup, 'totals'> & { totals: MutableRollup }

export interface ObservationContribution {
  estimate: { amount: number; currency: string } | null
  googleApiEstimate: { amount: number; currency: string } | null
  pricingCoverage: PricingCoverage | null
}

export function emptyRollup(): MutableRollup {
  const rollup = emptyAnalyticsRollup()
  return { ...rollup, reportedCharges: new Map(), piReportedCosts: new Map(), verifiedCharges: new Map(), estimates: new Map(), googleApiEstimates: new Map() }
}

export function toNano(amount: number): number {
  return Number.isFinite(amount) ? Math.round(amount * MONEY_SCALE) : 0
}

export function fromNano(amount: number): number {
  const value = amount / MONEY_SCALE
  return Object.is(value, -0) ? 0 : value
}

export function addMoney(sum: MoneySum, currency: string, amount: number): void {
  sum.set(currency, (sum.get(currency) ?? 0) + toNano(amount))
}

export function moneyTotals(sum: MoneySum): AnalyticsMoneyTotal[] {
  return [...sum.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ currency, amount: fromNano(amount) }))
}

export function finalizeRollup(rollup: MutableRollup): AnalyticsRollup {
  return { ...rollup, reportedCharges: moneyTotals(rollup.reportedCharges), piReportedCosts: moneyTotals(rollup.piReportedCosts), verifiedCharges: moneyTotals(rollup.verifiedCharges), estimates: moneyTotals(rollup.estimates), googleApiEstimates: moneyTotals(rollup.googleApiEstimates) }
}

/**
 * Price one observation using its own resolved model and observed date. The counted contribution (never the
 * cumulative reported total) is priced. Pre-collection rows are context only and are not priced at all.
 */
export function priceObservation(observation: StoredUsageObservation, catalog?: PricingCatalog): ObservationContribution {
  if (observation.collection.coverage === 'pre_collection') return { estimate: null, googleApiEstimate: null, pricingCoverage: null }
  const googleComparison = observation.model.provider?.toLowerCase() === 'google' && observation.billingBasis !== 'subscription'
  const result = priceUsage({
    model: observation.model,
    tokens: observation.countedTokens,
    // Calculate a list-price comparison for Google without claiming it is a provider bill.
    billingBasis: googleComparison ? 'subscription' : observation.billingBasis,
    observedAt: observation.timestamps.observedAt,
    reportedCharge: observation.countedCharge
  }, catalog)
  return {
    estimate: googleComparison || result.estimate === null ? null : { amount: result.estimate.amount, currency: result.estimate.currency },
    googleApiEstimate: googleComparison && result.estimate !== null ? { amount: result.estimate.amount, currency: result.estimate.currency } : null,
    pricingCoverage: result.coverage
  }
}

export function addObservation(rollup: MutableRollup, observation: StoredUsageObservation, contribution: ObservationContribution): void {
  rollup.observations++
  if (observation.collection.coverage === 'pre_collection') {
    rollup.preCollectionObservations++
    return // context only: never part of collected totals
  }
  if (observation.collection.coverage === 'partial') rollup.partialObservations++
  else rollup.collectedObservations++

  for (const category of TOKEN_CATEGORIES) {
    const reported = observation.tokens[category]
    const coverage = rollup.tokenCoverage[category]
    if (reported === null) coverage.absent++
    else {
      coverage.observations++
      if (reported === 0) coverage.reportedZeros++
    }
    rollup.tokens[category] += observation.countedTokens[category] ?? 0
  }

  rollup.billingCounts[observation.billingBasis]++
  if (observation.verifiedCharge && observation.collection.coverage === 'collected') {
    addMoney(rollup.verifiedCharges, observation.verifiedCharge.currency, observation.verifiedCharge.amount)
    rollup.verifiedChargeCount++
  }
  const charge = observation.countedCharge
  if (charge === null) {
    rollup.chargeCoverage.absent++
  } else {
    rollup.chargeCoverage.reported++
    if (charge.amount === 0) rollup.chargeCoverage.reportedZeros++
    addMoney(rollup.reportedCharges, charge.currency, charge.amount)
    if (observation.harness.id === 'pi') addMoney(rollup.piReportedCosts, charge.currency, charge.amount)
  }

  if (contribution.pricingCoverage !== null) rollup.costCoverage[contribution.pricingCoverage]++
  if (contribution.estimate !== null) {
    addMoney(rollup.estimates, contribution.estimate.currency, contribution.estimate.amount)
  }
  if (contribution.googleApiEstimate !== null) {
    addMoney(rollup.googleApiEstimates, contribution.googleApiEstimate.currency, contribution.googleApiEstimate.amount)
  }
}

export function groupKey(grouping: AnalyticsGrouping, observation: StoredUsageObservation): string {
  const a = observation.attribution
  switch (grouping) {
    case 'model_day':
      return JSON.stringify([observation.timestamps.observedAt.slice(0, 10), observation.model.resolvedModel])
    case 'run':
      return observation.identity.runId === null ? 'unknown' : String(observation.identity.runId)
    case 'day':
      return /^\d{4}-\d{2}-\d{2}/.test(observation.timestamps.observedAt)
        ? observation.timestamps.observedAt.slice(0, 10)
        : 'unknown'
    case 'harness':
      return observation.harness.id === '' ? 'unknown' : observation.harness.id
    case 'resolved_model':
      return observation.model.resolvedModel ?? 'unknown'
    case 'activity_type':
      return a.kind
    case 'ticket':
      return a.kind === 'epic_session' ? 'unknown' : String(a.taskId)
    case 'epic':
      return a.kind === 'pr_review' || a.epicId === null ? 'unknown' : String(a.epicId)
    case 'pr_review':
      return a.kind === 'pr_review' ? `${a.boardId}:${a.prNumber}` : 'unknown'
  }
}

export function groupDescriptor(
  grouping: AnalyticsGrouping,
  observation: StoredUsageObservation,
  taskTitles: Map<number, string>,
  epicTitles: Map<number, string>
): Omit<AnalyticsGroup, 'totals'> {
  const a = observation.attribution
  const taskId = a.kind === 'epic_session' ? null : a.taskId
  const epicId = a.kind === 'ticket_chat' ? a.epicId : a.kind === 'epic_session' ? a.epicId : null
  const day = /^\d{4}-\d{2}-\d{2}/.test(observation.timestamps.observedAt)
    ? observation.timestamps.observedAt.slice(0, 10)
    : null
  return {
    groupBy: grouping,
    key: groupKey(grouping, observation),
    day: grouping === 'day' || grouping === 'model_day' ? day : null,
    harness: grouping === 'harness' ? (observation.harness.id === '' ? null : observation.harness.id) : null,
    resolvedModel: grouping === 'resolved_model' || grouping === 'model_day' ? observation.model.resolvedModel : null,
    activity: grouping === 'activity_type' ? a.kind : null,
    ticketId: grouping === 'ticket' || grouping === 'pr_review' ? taskId : null,
    boardId: (grouping === 'ticket' || grouping === 'pr_review') && taskId !== null ? a.boardId : null,
    ticketTitle: taskId === null ? null : (taskTitles.get(taskId) ?? null),
    epicId: grouping === 'epic' ? epicId : null,
    epicTitle: epicId === null ? null : (epicTitles.get(epicId) ?? null),
    prNumber: grouping === 'pr_review' && a.kind === 'pr_review' ? a.prNumber : null,
    prUrl: grouping === 'pr_review' && a.kind === 'pr_review' ? a.prUrl : null
  }
}
