import type { PricingCatalog } from './pricing'

/** The pricing catalog Baton uses, with when it was last refreshed and why the refresh failed, if it did. */
export interface PricingSnapshot { catalog: PricingCatalog; checkedAt: string | null; error: string | null }

/** Read-only provider billing endpoints. The caller supplies credentials; no keys are stored or returned. */
export type BillingProvider = 'openai' | 'anthropic'
export interface ProviderBillingReport {
  provider: BillingProvider
  start: string
  end: string
  /** Provider-wide cost, not attributed to Baton sessions. */
  amounts: Array<{ currency: string; amount: number }>
  dataRefreshedAt: string | null
}

export interface LocalBillingStatus { openai: boolean; anthropic: boolean; openrouter: boolean; piCredentialsFile: boolean }
export interface BillingRefreshResult {
  start: string
  end: string
  accounts: Array<{ provider: BillingProvider; report: ProviderBillingReport | null; error: string | null }>
  openrouter: { verified: number; failed: number; remaining: number; error: string | null }
}
