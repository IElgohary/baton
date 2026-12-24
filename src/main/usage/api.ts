import type { AnalyticsQuery } from '../../shared/usage/analytics'
import { validateAnalyticsQuery } from '../../shared/usage/analytics'
import { type Check, id, opt } from '../platform/ipc-checks'
import type { Limits } from './limits'
import type { PricingCatalogService } from './pricingCatalog'
import type { ProviderBillingService } from './providerBilling'
import type { UsageRepository } from './repository'

export interface UsageApiDeps {
  db: Pick<UsageRepository, 'getAnalytics'>
  pricing?: PricingCatalogService
  billing?: ProviderBillingService
  /** The isolated limit refresh service; reads are side-effect free, refreshes are explicit. */
  limits: Limits
}

/**
 * Analytics, pricing, billing and provider limits. Reads share the `get` prefix, so they don't push a renderer-wide
 * change event; `refresh` calls ask the outside world and are explicit.
 */
export function createUsageApi(d: UsageApiDeps) {
  return {
    // analytics (read-only: the get prefix keeps these from pushing a renderer-wide changed event)
    getGlobalAnalytics: (query: AnalyticsQuery = {}) => d.db.getAnalytics('global', null, query),
    getBoardAnalytics: (boardId: number, query: AnalyticsQuery = {}) => d.db.getAnalytics('board', boardId, query),
    getTicketAnalytics: (taskId: number, query: AnalyticsQuery = {}) => d.db.getAnalytics('ticket', taskId, query),
    getChatAnalytics: (taskId: number, query: AnalyticsQuery = {}) => d.db.getAnalytics('chat', taskId, query),
    getPricingCatalog: () => d.pricing?.snapshot() ?? null,
    refreshPricingCatalog: () => d.pricing?.refresh() ?? null,
    refreshPricingIfStale: () => d.pricing?.refreshIfStale() ?? null,
    getProviderBillingStatus: () => d.billing?.status() ?? null,
    refreshProviderBilling: () => d.billing?.refresh() ?? null,
    // provider limits: `get` reads the in-memory snapshot, `refresh` asks every harness (each independently)
    getLimits: () => d.limits.snapshot(),
    refreshLimits: () => d.limits.refreshAll()
  }
}

export type UsageApi = ReturnType<typeof createUsageApi>

/** The shared validator rejects unknown keys, malformed dates, reversed ranges and empty filters. */
const analyticsQuery: Check = (v) => {
  try {
    validateAnalyticsQuery(v)
    return true
  } catch {
    return false
  }
}

export const usageArgs: { [K in keyof UsageApi]: Check[] } = {
  getGlobalAnalytics: [opt(analyticsQuery)],
  getBoardAnalytics: [id, opt(analyticsQuery)],
  getTicketAnalytics: [id, opt(analyticsQuery)],
  getChatAnalytics: [id, opt(analyticsQuery)],
  getProviderBillingStatus: [],
  refreshProviderBilling: [],
  getPricingCatalog: [],
  refreshPricingCatalog: [],
  refreshPricingIfStale: [],
  // provider limits (no renderer-supplied arguments)
  getLimits: [],
  refreshLimits: []
}
