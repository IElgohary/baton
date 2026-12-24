import { type HarnessInfo } from '../../../shared/harnesses/types'
import { useMemo, useState } from 'react'
import { RATE_CARD_CATALOG } from '../../../shared/usage/pricing'
import type { PricingSnapshot } from '../../../shared/usage/types'
import type { AnalyticsResult } from '../../../shared/usage/analytics'
import { TOKEN_CATEGORIES } from '../../../shared/usage/observations'
import type { LimitsSnapshot } from '../../../shared/usage/limits'
import type { BoardSummary } from '../../../shared/board/types'
import { LimitsSection } from './LimitsSection'
import { UsageActivityChart } from './UsageActivityChart'
import { ProviderBillingPanel } from './ProviderBillingPanel'
import { UsageAtGlance } from './UsageAtGlance'
import { type AnalyticsNavAction, type AnalyticsPath } from './analytics-navigation'
import { analyticsFacets, hasActiveFilters, mergeFacets, withSelected, type AnalyticsFacetOptions, type AnalyticsFilters } from './analytics-query'
import { currentRateCardFor } from './model-prices'
import { ModelPriceLookup } from './ModelPriceLookup'
import { CardUsageList } from './CardUsageList'
import { ACTIVITY_LABELS, GroupList, MoneyList, Section, TokenRows } from './ReportParts'
import { TOKEN_LABELS, formatTokens } from './format'

function harnessLabel(id: string, harnesses: readonly HarnessInfo[]): string {
  if (id === 'unknown') return 'Unknown harness'
  return harnesses.find((h) => h.id === id)?.name ?? id
}

export interface AnalyticsReportProps {
  initialTab?: 'usage' | 'limits'
  pricing?: PricingSnapshot | null
  pricingRefreshing?: boolean
  onRefreshPricing?: () => void
  onBillingRefreshed?: () => void
  boards: BoardSummary[]
  harnesses?: readonly HarnessInfo[]
  path: AnalyticsPath
  filters: AnalyticsFilters
  result: AnalyticsResult | null
  loading: boolean
  filterError?: string | null
  loadError?: string | null
  /** Options remembered from earlier rollups, so a filter does not hide the values already selected. */
  extraFacets?: AnalyticsFacetOptions
  /** Provider/harness limits are independent of the usage drill-down: they stay visible for every scope. */
  limits?: LimitsSnapshot | null
  limitsLoading?: boolean
  limitsRefreshing?: boolean
  limitsError?: string | null
  onRefreshLimits?: () => void
  onNavigate: (action: AnalyticsNavAction) => void
  onFilterChange: (key: keyof AnalyticsFilters, value: string) => void
  onClearFilters: () => void
}

export function AnalyticsReport({
  initialTab = 'usage',
  pricing = null,
  pricingRefreshing = false,
  onRefreshPricing,
  onBillingRefreshed,
  boards,
  harnesses = [],
  path,
  filters,
  result,
  loading,
  filterError = null,
  loadError = null,
  extraFacets,
  limits = null,
  limitsLoading = false,
  limitsRefreshing = false,
  limitsError = null,
  onRefreshLimits,
  onNavigate,
  onFilterChange,
  onClearFilters
}: AnalyticsReportProps) {
  const [tab, setTab] = useState<'usage' | 'limits'>(initialTab)
  const board = path.boardId === null ? null : boards.find((b) => b.id === path.boardId) ?? null
  const boardName = board?.name ?? (path.boardId === null ? null : `Board #${path.boardId}`)
  const ticketName = path.ticketId === null
    ? null
    : path.ticketTitle ?? `Deleted ticket #${path.ticketId}`
  const facets = useMemo(
    () => mergeFacets(analyticsFacets(result), extraFacets ?? { harnesses: [], models: [] }),
    [result, extraFacets]
  )
  const harnessOptions = withSelected(facets.harnesses, filters.harness)
  const modelOptions = withSelected(facets.models, filters.resolvedModel)
  const filtered = hasActiveFilters(filters)

  const harnessGroups = result?.groups.filter((g) => g.groupBy === 'harness') ?? []
  const modelGroups = result?.groups.filter((g) => g.groupBy === 'resolved_model') ?? []
  const activityGroups = result?.groups.filter((g) => g.groupBy === 'activity_type') ?? []
  const ticketGroups = result?.groups.filter((g) => g.groupBy === 'ticket') ?? []

  const totals = result?.totals
  const emptyMessage = !result
    ? null
    : totals && totals.observations === 0
      ? filtered
        ? 'No usage matches these filters.'
        : 'No usage recorded yet.'
      : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="border-b border-neutral-200 px-4 py-3 dark:border-neutral-800">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-lg font-semibold">Analytics</h1>
          {tab === 'usage' && path.scope !== 'global' && (
            <button type="button" className="btn-ghost ml-auto" onClick={() => onNavigate({ type: 'back' })}>
              ← Back
            </button>
          )}
        </div>
        {tab === 'usage' && <nav aria-label="Analytics breadcrumbs" className="mt-1 flex flex-wrap items-center gap-1 text-sm">
          <button type="button" className="hover:underline" aria-current={path.scope === 'global' ? 'page' : undefined}
            onClick={() => onNavigate({ type: 'selectBoard', boardId: null })}>
            All projects
          </button>
          {path.boardId !== null && (
            <>
              <span className="text-neutral-400">/</span>
              <button type="button" className="hover:underline" aria-current={path.scope === 'board' ? 'page' : undefined}
                onClick={() => onNavigate({ type: 'goToScope', scope: 'board' })}>
                {boardName}
              </button>
            </>
          )}
          {path.ticketId !== null && (
            <>
              <span className="text-neutral-400">/</span>
              <button type="button" className="hover:underline" aria-current={path.scope === 'ticket' ? 'page' : undefined}
                onClick={() => onNavigate({ type: 'goToScope', scope: 'ticket' })}>
                {ticketName}
              </button>
            </>
          )}
          {path.scope === 'chat' && (
            <>
              <span className="text-neutral-400">/</span>
              <span aria-current="page">Ticket chat</span>
            </>
          )}
        </nav>}
        <nav role="tablist" aria-label="Analytics sections" className="mt-3 flex gap-4 text-sm">
          {(['usage', 'limits'] as const).map((item) => (
            <button key={item} type="button" role="tab" id={`analytics-${item}-tab`} aria-controls={`analytics-${item}-panel`}
              aria-selected={tab === item} onClick={() => setTab(item)}
              className={`border-b-2 pb-2 ${tab === item ? 'border-indigo-500 font-medium' : 'border-transparent text-neutral-500'}`}>
              {item === 'usage' ? 'Usage' : '5-hour and weekly limits'}
            </button>
          ))}
        </nav>
      </header>

      {tab === 'limits' ? (
        <div role="tabpanel" id="analytics-limits-panel" aria-labelledby="analytics-limits-tab" className="flex-1 overflow-y-auto p-4">
          <LimitsSection snapshot={limits} harnesses={harnesses} loading={limitsLoading} refreshing={limitsRefreshing}
            error={limitsError} onRefresh={onRefreshLimits} />
        </div>
      ) : (
      <div role="tabpanel" id="analytics-usage-panel" aria-labelledby="analytics-usage-tab" className="flex flex-1 flex-col gap-4 overflow-y-auto p-4">
        <details className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
          <summary className="cursor-pointer text-sm font-medium">Filters, pricing and billing</summary>
        <div className="mt-3 flex flex-wrap items-end gap-3 rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
          <label className="text-xs text-neutral-500">
            <span className="label">Project</span>
            <select aria-label="Project" className="input min-w-44" value={path.boardId ?? ''}
              onChange={(e) => onNavigate({
                type: 'selectBoard',
                boardId: e.target.value === '' ? null : Number(e.target.value)
              })}>
              <option value="">All projects</option>
              {boards.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </label>
          <label className="text-xs text-neutral-500">
            <span className="label">From (UTC)</span>
            <input aria-label="Start date" type="date" className="input w-40" value={filters.startDate}
              onChange={(e) => onFilterChange('startDate', e.target.value)} />
          </label>
          <label className="text-xs text-neutral-500">
            <span className="label">To (UTC, inclusive)</span>
            <input aria-label="End date" type="date" className="input w-40" value={filters.endDate}
              onChange={(e) => onFilterChange('endDate', e.target.value)} />
          </label>
          <label className="text-xs text-neutral-500">
            <span className="label">Harness</span>
            <select aria-label="Harness" className="input w-40" value={filters.harness}
              onChange={(e) => onFilterChange('harness', e.target.value)}>
              <option value="">All harnesses</option>
              {harnessOptions.map((h) => <option key={h} value={h}>{harnessLabel(h, harnesses)}</option>)}
            </select>
          </label>
          <label className="text-xs text-neutral-500">
            <span className="label">Resolved model</span>
            <select aria-label="Resolved model" className="input w-52" value={filters.resolvedModel}
              onChange={(e) => onFilterChange('resolvedModel', e.target.value)}>
              <option value="">All models</option>
              {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
            </select>
          </label>
          {filtered && (
            <button type="button" className="btn mb-0.5" onClick={onClearFilters}>Clear filters</button>
          )}
        </div>

        <div className="rounded-lg border border-neutral-200 p-3 text-xs text-neutral-600 dark:border-neutral-800 dark:text-neutral-300">
          <div className="flex flex-wrap items-center gap-2"><span>Price catalog: {pricing?.checkedAt ? `updated ${pricing.checkedAt}` : 'bundled seed; not yet refreshed'}</span>
            {onRefreshPricing && <button type="button" className="btn ml-auto" onClick={onRefreshPricing} disabled={pricingRefreshing}>{pricingRefreshing ? 'Refreshing prices…' : 'Refresh prices'}</button>}
          </div>
          <p className="mt-1">Source: Models.dev public API rates and bundled seed. Fetched prices apply from the refresh date; earlier usage needs a historical rate. Estimates are comparisons, not charges. Subscription usage and Google usage with metered or unknown billing can have API-rate estimates; other metered or unknown usage may have no estimate.</p>
          {pricing?.error && <p role="alert" className="mt-1 text-red-700 dark:text-red-300">Price refresh failed: {pricing.error}. Using the last saved catalog.</p>}
          <ModelPriceLookup cards={pricing?.catalog.rateCards ?? RATE_CARD_CATALOG} />
        </div>
        {onBillingRefreshed && <ProviderBillingPanel onRefreshed={onBillingRefreshed} />}
        </details>
        {!boards.length && (
          <p className="rounded-md bg-neutral-100 px-3 py-2 text-xs text-neutral-600 dark:bg-neutral-900 dark:text-neutral-300">
            No boards available yet. All projects still shows usage from every board.
          </p>
        )}
        {filterError && (
          <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
            {filterError}
          </div>
        )}
        {loadError && (
          <div role="alert" className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
            Unable to load analytics: {loadError}
          </div>
        )}

        {loading && !result ? (
          <div className="py-12 text-center text-sm text-neutral-500">Loading usage…</div>
        ) : !result ? (
          <div className="py-12 text-center text-sm text-neutral-500">No analytics available yet.</div>
        ) : (
          <>
            {loading && <div className="text-xs text-neutral-500">Refreshing usage…</div>}

            {!filterError && <UsageActivityChart groups={result.groups} startDate={result.query.startDate} endDate={result.query.endDate} />}
            {emptyMessage ? (
              <div className="py-12 text-center text-sm text-neutral-500">{emptyMessage}</div>
            ) : (
              <>
                <Section title="All usage and cost" note="Across the selected activity.">
                  <UsageAtGlance rollup={totals!} />
                </Section>
                {(path.scope === 'global' || path.scope === 'board') && <Section title="Usage by card" note="Usage and cost for each card. Epic sessions are included in the graph and totals above.">
                  <CardUsageList key={JSON.stringify([path.scope, path.boardId, filters])} groups={ticketGroups} boards={boards} path={path} onNavigate={onNavigate} />
                </Section>}
                <details className="rounded-lg border border-neutral-200 p-4 dark:border-neutral-800">
                  <summary className="cursor-pointer font-medium">More usage details</summary>
                  <div className="mt-3 flex flex-col gap-4">
                <Section title="Token totals" note="Collected usage only; pre-collection observations are context, below.">
                  <p className="mb-3 text-xs text-neutral-500">
                    {formatTokens(totals!.observations)} observation{totals!.observations === 1 ? '' : 's'} ·{' '}
                    {formatTokens(totals!.collectedObservations)} fully collected ·{' '}
                    {formatTokens(totals!.partialObservations)} partially collected ·{' '}
                    {formatTokens(totals!.preCollectionObservations)} before collection
                  </p>
                  <TokenRows rollup={totals!} />
                </Section>

                <section aria-label="Verified API charges" className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
                  <h2 className="font-semibold">Verified API charges for this usage</h2>
                  <p className="mt-1 text-sm"><MoneyList money={totals!.verifiedCharges} empty="No provider-verified charges available" /></p>
                  <p className="mt-1 text-xs text-neutral-500">{totals!.verifiedChargeCount} verified observations. Other usage may have unverified or unavailable costs; this is not necessarily the complete bill.</p>
                </section>
                <p className="text-xs text-neutral-500">Billing methods: {totals!.billingCounts.metered} API, {totals!.billingCounts.subscription} subscription, {totals!.billingCounts.unknown} unknown. Configure provider billing in Settings for future usage.</p>
                <div className="grid gap-4 lg:grid-cols-3">
                  <Section title="Harness-reported costs" note="Amounts reported by the agent. These may be estimates and are not independently verified provider charges.">
                    <MoneyList money={totals!.reportedCharges} empty="Not reported" />
                    {totals!.reportedCharges.length > 0 && totals!.chargeCoverage.absent > 0 && (
                      <p className="mt-2 text-xs text-neutral-500">
                        {formatTokens(totals!.chargeCoverage.absent)} observation{totals!.chargeCoverage.absent === 1 ? '' : 's'} without a reported charge.
                      </p>
                    )}
                  </Section>

                  <Section title="Pi-reported cost" note="The cost Pi calculated or reported for its usage. Included in harness-reported costs above; do not add them together. It may differ from the provider bill.">
                    <MoneyList money={totals!.piReportedCosts} empty="No Pi cost reported" />
                  </Section>

                  <Section title="Subscription: API-equivalent cost" note="What subscription usage would cost at API rates; not an incurred charge.">
                    <MoneyList money={totals!.estimates} empty="No estimates available" />
                  </Section>

                  <Section title="Google API-rate estimate" note="Estimated from the rate catalog, not a verified Google charge. Missing rates or token details can make an estimate partial. Subscription comparisons appear separately.">
                    <MoneyList money={totals!.googleApiEstimates} empty="No estimates available" />
                  </Section>

                  <Section title="Pricing coverage" note="Usage without a matching rate or sufficient token details has no estimate; reported charges remain visible.">
                    <dl className="grid grid-cols-3 gap-2 text-sm">
                      <div>
                        <dt className="text-xs text-neutral-500">Fully priced</dt>
                        <dd className="font-medium tabular-nums">{formatTokens(totals!.costCoverage.priced)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-neutral-500">Partially priced</dt>
                        <dd className="font-medium tabular-nums">{formatTokens(totals!.costCoverage.partial)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-neutral-500">Unavailable / unpriced</dt>
                        <dd className="font-medium tabular-nums">{formatTokens(totals!.costCoverage.unpriced)}</dd>
                      </div>
                    </dl>
                  </Section>
                </div>

                {result.preCollection.observations > 0 && (
                  <Section title="Before usage collection (context only)"
                    note="Reported values from before collection began. They are not included in the totals above.">
                    <p className="mb-2 text-xs text-neutral-500">
                      {formatTokens(result.preCollection.observations)} observation{result.preCollection.observations === 1 ? '' : 's'}
                    </p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
                      {TOKEN_CATEGORIES.map((category) => (
                        <span key={category}>{TOKEN_LABELS[category]} {formatTokens(result.preCollection.reportedTokens[category])}</span>
                      ))}
                    </div>
                    <p className="mt-2 text-sm">
                      Reported charges: <MoneyList money={result.preCollection.reportedCharges} empty="Not reported" />
                    </p>
                  </Section>
                )}

                <Section title="Usage by harness">
                  <GroupList groups={harnessGroups} empty="No harness usage in this selection."
                    label={(g) => harnessLabel(g.key, harnesses)} />
                </Section>

                <Section title="Usage by resolved model">
                  <GroupList groups={modelGroups} empty="No model usage in this selection."
                    label={(g) => g.key === 'unknown' ? 'Unknown model' : g.key} />
                  {modelGroups.filter((g) => g.key !== 'unknown').map((g) => {
                    const card = currentRateCardFor(pricing?.catalog.rateCards ?? RATE_CARD_CATALOG, g.key)
                    return <p key={g.key} className="mt-2 text-xs text-neutral-500">{g.key}: {card
                      ? `API rates per million tokens: ${Object.entries(card.rates).map(([key, value]) => `${key.replace('_', ' ')} $${value}`).join(', ')} (from ${card.effectiveFrom.slice(0, 10)}).`
                      : 'No verified API rate available.'}</p>
                  })}
                </Section>

                <Section title="Usage by activity type">
                  <GroupList groups={activityGroups} empty="No activity usage in this selection."
                    label={(g) => g.activity ? ACTIVITY_LABELS[g.activity] : g.key}
                    onClick={path.scope === 'ticket'
                      ? () => onNavigate({ type: 'openChat' })
                      : undefined}
                    canClick={(g) => g.activity === 'ticket_chat'} />
                </Section>

                {path.scope === 'board' && (
                  <Section title="Usage by ticket" note="Tickets open their full usage; epic sessions stay in the non-ticket bucket.">
                    <GroupList groups={ticketGroups} empty="No ticket usage in this selection."
                      label={(g) => g.ticketId === null
                        ? 'Other usage (epic sessions)'
                        : g.ticketTitle ?? `Deleted ticket #${g.ticketId}`}
                      onClick={(g) => {
                        if (g.ticketId === null) return
                        onNavigate({
                          type: 'openTicket',
                          boardId: path.boardId,
                          ticketId: g.ticketId,
                          ticketTitle: g.ticketTitle
                        })
                      }}
                      canClick={(g) => g.ticketId !== null} />
                  </Section>
                )}
                  </div>
                </details>
              </>
            )}
          </>
        )}
      </div>
      )}
    </div>
  )
}
