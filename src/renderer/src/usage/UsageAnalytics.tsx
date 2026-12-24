import type { ReactNode } from 'react'
import { TOKEN_CATEGORIES, type AnalyticsGroup, type AnalyticsMoneyTotal, type AnalyticsQuery, type AnalyticsResult, type AnalyticsRollup, type TokenCategory } from '../../../shared/usage/analytics'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { Pill } from '../ui/Pill'

/** The Analytics filters shared by every usage summary. Empty means "not filtered". */
export interface UsageFilters {
  /** Inclusive UTC calendar date (`YYYY-MM-DD`). */
  startDate: string
  /** Inclusive UTC calendar date (`YYYY-MM-DD`). */
  endDate: string
  harness: string
  /** Exact resolved model id. Never falls back to the requested model. */
  resolvedModel: string
}

export const EMPTY_USAGE_FILTERS: UsageFilters = {
  startDate: '',
  endDate: '',
  harness: '',
  resolvedModel: ''
}

/**
 * Build the one query both ticket and chat summaries use: the same common filters as Analytics, always grouped by
 * the resolved model. Empty form fields become `null` (unfiltered) instead of empty-string filters.
 */
export function usageQuery(filters: UsageFilters): AnalyticsQuery {
  return {
    startDate: filters.startDate.trim() || null,
    endDate: filters.endDate.trim() || null,
    harness: filters.harness.trim() || null,
    resolvedModel: filters.resolvedModel.trim() || null,
    groupBy: ['resolved_model']
  }
}

const TOKEN_LABELS: Record<TokenCategory, string> = {
  input: 'Input',
  output: 'Output',
  cache_read: 'Cache read',
  cache_write: 'Cache write',
  reasoning: 'Reasoning'
}

const numberFormat = new Intl.NumberFormat('en-US')

export function formatTokens(value: number): string {
  return numberFormat.format(value)
}

export function formatMoney(money: AnalyticsMoneyTotal): string {
  return `${money.currency} ${money.amount.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 9
  })}`
}

function totalTokens(tokens: AnalyticsRollup['tokens']): number {
  return TOKEN_CATEGORIES.reduce((sum, category) => sum + tokens[category], 0)
}

function trackedObservations(rollup: AnalyticsRollup): number {
  return rollup.collectedObservations + rollup.partialObservations
}

function observationLabel(rollup: AnalyticsRollup): string {
  const tracked = trackedObservations(rollup)
  return rollup.partialObservations > 0
    ? `${formatTokens(tracked)} (${formatTokens(rollup.partialObservations)} partial)`
    : formatTokens(tracked)
}

function tokenCell(rollup: AnalyticsRollup, category: TokenCategory): { text: string; title: string } {
  const coverage = rollup.tokenCoverage[category]
  if (coverage.observations === 0) {
    return {
      text: '—',
      title: coverage.absent > 0
        ? `Not reported by ${formatTokens(coverage.absent)} observation(s)`
        : 'No observations for this category'
    }
  }
  return {
    text: formatTokens(rollup.tokens[category]),
    title: `${formatTokens(coverage.observations)} observation(s) reported this category; `
      + `${formatTokens(coverage.reportedZeros)} reported zero; ${formatTokens(coverage.absent)} did not report it`
  }
}

function shareLabel(rollup: AnalyticsRollup, total: number): string {
  if (total <= 0) return '—'
  return `${((totalTokens(rollup.tokens) / total) * 100).toFixed(1)}%`
}

function moneyCell(money: AnalyticsMoneyTotal[], empty: string, title: string): { content: ReactNode; title: string } {
  if (money.length === 0) return { content: <span className="text-neutral-400">{empty}</span>, title }
  return {
    content: (
      <span className="flex flex-col items-end gap-0.5">
        {money.map((entry) => <span key={entry.currency}>{formatMoney(entry)}</span>)}
      </span>
    ),
    title
  }
}

function PricingCoverage({ rollup }: { rollup: AnalyticsRollup }) {
  const { priced, partial, unpriced } = rollup.costCoverage
  if (priced + partial + unpriced === 0) return <span className="text-neutral-400">—</span>
  return (
    <span className="flex flex-wrap justify-end gap-1">
      {priced > 0 && <Pill tone="success" label={`${formatTokens(priced)} priced`} />}
      {partial > 0 && <Pill tone="attention" label={`${formatTokens(partial)} partial`} />}
      {unpriced > 0 && <Pill tone="neutral" label={`${formatTokens(unpriced)} unpriced`} />}
    </span>
  )
}

function EstimateCell({ rollup }: { rollup: AnalyticsRollup }) {
  const unpriced = rollup.costCoverage.unpriced
  const partial = rollup.costCoverage.partial
  if (rollup.estimates.length === 0) {
    return (
      <div className="flex flex-col items-end gap-0.5" title={unpriced > 0 ? 'No applicable rate card or priceable token information' : 'No rate-card estimate'}>
        <span className="text-neutral-400">—</span>
        {unpriced > 0 && <span className="text-[10px] text-neutral-500">no rate-card estimate</span>}
      </div>
    )
  }
  return (
    <div className="flex flex-col items-end gap-1" title="API-equivalent estimate from a rate card, not an incurred charge">
      <span className="flex flex-col items-end gap-0.5">
        {rollup.estimates.map((entry) => <span key={entry.currency}>{formatMoney(entry)}</span>)}
      </span>
      <span className="text-[10px] text-neutral-500">API-equivalent</span>
      {partial > 0 && <span className="text-[10px] text-amber-700 dark:text-amber-300">partial — may undercount</span>}
    </div>
  )
}

function ReportedCharges({ rollup }: { rollup: AnalyticsRollup }) {
  const cell = moneyCell(
    rollup.reportedCharges,
    rollup.chargeCoverage.absent > 0 ? 'Not reported' : '—',
    `${formatTokens(rollup.chargeCoverage.reported)} observation(s) reported a charge; `
      + `${formatTokens(rollup.chargeCoverage.absent)} did not`
  )
  return <span title={cell.title}>{cell.content}</span>
}

function UsageRow({ model, rollup, total, aggregate = false }: {
  model: string
  rollup: AnalyticsRollup
  total: number
  aggregate?: boolean
}) {
  return (
    <tr className={aggregate ? 'border-b border-neutral-200 bg-neutral-50 font-medium dark:border-neutral-800 dark:bg-neutral-950/40' : 'border-b border-neutral-100 dark:border-neutral-900'}>
      <th scope="row" className="max-w-52 px-2 py-1.5 text-left align-top font-medium">
        <span className="block truncate" title={model}>{model}</span>
      </th>
      <td className="px-2 py-1.5 text-right align-top tabular-nums whitespace-nowrap" title="Collected observations (partial observations in parentheses)">
        {observationLabel(rollup)}
      </td>
      <td className="px-2 py-1.5 text-right align-top tabular-nums whitespace-nowrap">{formatTokens(totalTokens(rollup.tokens))}</td>
      <td className="px-2 py-1.5 text-right align-top tabular-nums whitespace-nowrap">{shareLabel(rollup, total)}</td>
      {TOKEN_CATEGORIES.map((category) => {
        const cell = tokenCell(rollup, category)
        return (
          <td key={category} className="px-2 py-1.5 text-right align-top tabular-nums whitespace-nowrap" title={cell.title}>
            {cell.text}
          </td>
        )
      })}
      <td className="px-2 py-1.5 text-right align-top whitespace-nowrap">{rollup.verifiedCharges.length ? rollup.verifiedCharges.map(formatMoney).join(' · ') : 'Not verified'}</td>
      <td className="px-2 py-1.5 text-right align-top whitespace-nowrap"><ReportedCharges rollup={rollup} /></td>
      <td className="px-2 py-1.5 text-right align-top whitespace-nowrap">{rollup.piReportedCosts.length ? rollup.piReportedCosts.map(formatMoney).join(' · ') : '—'}</td>
      <td className="px-2 py-1.5 text-right align-top whitespace-nowrap"><EstimateCell rollup={rollup} /></td>
      <td className="px-2 py-1.5 text-right align-top whitespace-nowrap">{rollup.googleApiEstimates.length ? rollup.googleApiEstimates.map(formatMoney).join(' · ') : '—'}</td>
      <td className="px-2 py-1.5 text-right align-top"><PricingCoverage rollup={rollup} /></td>
    </tr>
  )
}

function PreCollectionNotice({ result, scope }: { result: AnalyticsResult; scope: 'ticket' | 'chat' }) {
  const pre = result.preCollection
  if (pre.observations === 0) return null
  const what = scope === 'chat' ? 'chat usage' : 'ticket usage'
  return (
    <div role="status" className="rounded-md border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
      <div className="font-medium">
        ⏳ {formatTokens(pre.observations)} {what} observation{pre.observations === 1 ? '' : 's'} happened before usage collection began — <b>not tracked</b>.
      </div>
      <p className="mt-1 text-amber-800 dark:text-amber-300">
        These are excluded from tracked tokens, charges and estimates. Reported context only:
      </p>
      <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5">
        {TOKEN_CATEGORIES.map((category) => (
          <span key={category}>{TOKEN_LABELS[category]}: {formatTokens(pre.reportedTokens[category])}</span>
        ))}
      </div>
      {pre.reportedCharges.length > 0 && (
        <div className="mt-1">
          Reported charges: {pre.reportedCharges.map(formatMoney).join(' · ')}
        </div>
      )}
    </div>
  )
}

/** One scoped usage summary (ticket or chat). Rollups come from the database; this only formats them. */
export function UsageSummary({ title, scope, result, loading = false, error = null }: {
  title: string
  scope: 'ticket' | 'chat'
  result: AnalyticsResult | null
  loading?: boolean
  error?: string | null
}) {
  const models = result
    ? result.groups.filter(
      (group): group is AnalyticsGroup & { resolvedModel: string | null } =>
        group.groupBy === 'resolved_model' && trackedObservations(group.totals) > 0
    )
    : []
  const total = result ? totalTokens(result.totals.tokens) : 0
  const tracked = result ? trackedObservations(result.totals) : 0
  return (
    <section aria-label={title} data-usage-scope={scope} className="rounded-md border border-neutral-200 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2 border-b border-neutral-200 px-3 py-2 dark:border-neutral-800">
        <h3 className="text-sm font-semibold">{title}</h3>
        {loading && <span className="text-xs text-neutral-500">Loading…</span>}
        <span className="flex-1" />
        <span className="text-[11px] text-neutral-500">
          {scope === 'ticket' ? 'Includes PR-review usage' : 'Ticket chat only; PR reviews are excluded'}
        </span>
      </div>
      <div className="p-3">
        {error && <p role="alert" className="mb-2 rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{error}</p>}
        {result && tracked === 0 && !error && (
          <p className="text-sm text-neutral-500">
            No collected usage for these filters.
            {result.preCollection.observations > 0 ? ' Older usage is shown below as not tracked.' : ''}
          </p>
        )}
        {result && tracked > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-neutral-200 text-[10px] tracking-wide text-neutral-500 uppercase dark:border-neutral-800">
                  <th className="px-2 py-1.5 font-medium">Model</th>
                  <th className="px-2 py-1.5 text-right font-medium">Obs.</th>
                  <th className="px-2 py-1.5 text-right font-medium">Counted tokens</th>
                  <th className="px-2 py-1.5 text-right font-medium">Share</th>
                  {TOKEN_CATEGORIES.map((category) => (
                    <th key={category} className="px-2 py-1.5 text-right font-medium">{TOKEN_LABELS[category]}</th>
                  ))}
                  <th className="px-2 py-1.5 text-right font-medium">Verified API charge</th>
                  <th className="px-2 py-1.5 text-right font-medium">Harness-reported cost</th>
                  <th className="px-2 py-1.5 text-right font-medium">Pi-reported cost</th>
                  <th className="px-2 py-1.5 text-right font-medium">Subscription API-equivalent</th>
                  <th className="px-2 py-1.5 text-right font-medium">Google API-rate estimate</th>
                  <th className="px-2 py-1.5 text-right font-medium">Pricing</th>
                </tr>
              </thead>
              <tbody>
                <UsageRow
                  model={result.query.resolvedModel ? 'Total (filtered model)' : 'Total (all models)'}
                  rollup={result.totals}
                  total={total}
                  aggregate
                />
                {models.map((group) => (
                  <UsageRow
                    key={group.key}
                    model={group.resolvedModel ?? (group.key === 'unknown' ? 'Unknown model' : group.key)}
                    rollup={group.totals}
                    total={total}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
        {result && <div className="mt-2 space-y-2"><PreCollectionNotice result={result} scope={scope} /></div>}
        {result && tracked > 0 && (
          <p className="mt-2 text-[11px] text-neutral-500">
            Pi-reported cost is included in harness-reported cost, not an additional charge. Harness amounts may be estimates, not verified provider charges. Subscription API-equivalent estimates are comparisons,
            not incurred charges. Google API-rate estimates are not verified charges. Partial pricing may undercount; unpriced models keep their tokens and reported charges.
          </p>
        )}
      </div>
    </section>
  )
}

/** The shared Analytics filter controls. Both scopes use the same filter object. */
export function UsageFiltersBar({ filters, onChange, harnesses = [], idPrefix }: {
  filters: UsageFilters
  onChange: (filters: UsageFilters) => void
  harnesses?: HarnessInfo[]
  /** Unique prefix for the model datalist so both scopes can render the same controls. */
  idPrefix: string
}) {
  const patch = (part: Partial<UsageFilters>) => onChange({ ...filters, ...part })
  const filtered = Object.values(filters).some((value) => value.trim() !== '')
  const models = [...new Set(harnesses.flatMap((harness) => harness.models))].sort((a, b) => a.localeCompare(b))
  return (
    <div role="group" aria-label="Usage filters" className="flex flex-wrap items-end gap-2">
      <label>
        <span className="label">From (UTC)</span>
        <input type="date" className="input w-36" value={filters.startDate} max={filters.endDate || undefined}
          onChange={(e) => patch({ startDate: e.target.value })} />
      </label>
      <label>
        <span className="label">To (UTC)</span>
        <input type="date" className="input w-36" value={filters.endDate} min={filters.startDate || undefined}
          onChange={(e) => patch({ endDate: e.target.value })} />
      </label>
      <label>
        <span className="label">Agent</span>
        <select className="input w-40" value={filters.harness} onChange={(e) => patch({ harness: e.target.value })}>
          <option value="">All agents</option>
          {harnesses.map((harness) => <option key={harness.id} value={harness.id}>{harness.name}</option>)}
        </select>
      </label>
      <label>
        <span className="label">Model</span>
        <input className="input w-52" list={`${idPrefix}-models`} value={filters.resolvedModel}
          placeholder="All resolved models" onChange={(e) => patch({ resolvedModel: e.target.value })} />
        <datalist id={`${idPrefix}-models`}>{models.map((model) => <option key={model} value={model} />)}</datalist>
      </label>
      {filtered && (
        <button type="button" className="btn-ghost text-xs" onClick={() => onChange({ ...EMPTY_USAGE_FILTERS })}>
          Clear filters
        </button>
      )}
    </div>
  )
}
