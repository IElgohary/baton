import { RATE_CARD_CATALOG, type RateCard } from '../../shared/pricing'
import type { PricingSnapshot } from '../../main/pricingCatalog'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type {
  AnalyticsActivityKind,
  AnalyticsGroup,
  AnalyticsGrouping,
  AnalyticsMoneyTotal,
  AnalyticsQuery,
  AnalyticsResult,
  AnalyticsRollup,
  AnalyticsScope,
  TokenCategory
} from '../../shared/analytics'
import { TOKEN_CATEGORIES, validateAnalyticsQuery } from '../../shared/analytics'
import type { LimitsSnapshot } from '../../shared/limits'
import type { BoardSummary, HarnessInfo } from '../../shared/types'
import { call, type Act } from './api'
import { LimitsSection } from './LimitsSection'
import { UsageActivityChart } from './UsageActivityChart'
import { ProviderBillingPanel } from './ProviderBillingPanel'
import { UsageAtGlance } from './UsageAtGlance'

/* ---------------------------------------------------------------------------------------------------------
 * Navigation
 *
 * The analytics page is a small drill-down: All projects -> board -> ticket -> chat. Keeping the path in a
 * pure reducer makes breadcrumb and back navigation deterministic and keeps filter state independent from it.
 * ------------------------------------------------------------------------------------------------------ */

export interface AnalyticsPath {
  scope: AnalyticsScope
  boardId: number | null
  ticketId: number | null
  /** The ticket title captured when drilling in; it may be absent for a deleted ticket. */
  ticketTitle: string | null
}

export const ALL_PROJECTS_PATH: AnalyticsPath = {
  scope: 'global',
  boardId: null,
  ticketId: null,
  ticketTitle: null
}

export type AnalyticsNavAction =
  | { type: 'selectBoard'; boardId: number | null }
  | { type: 'openTicket'; ticketId: number; boardId?: number | null; ticketTitle?: string | null }
  | { type: 'openChat'; ticketTitle?: string | null }
  | { type: 'goToScope'; scope: AnalyticsScope }
  | { type: 'back' }

export function analyticsNavReducer(state: AnalyticsPath, action: AnalyticsNavAction): AnalyticsPath {
  switch (action.type) {
    case 'selectBoard':
      return action.boardId === null
        ? ALL_PROJECTS_PATH
        : { scope: 'board', boardId: action.boardId, ticketId: null, ticketTitle: null }

    case 'openTicket': {
      const boardId = action.boardId ?? state.boardId
      if (boardId === null) return state
      return {
        scope: 'ticket',
        boardId,
        ticketId: action.ticketId,
        ticketTitle: action.ticketTitle ?? null
      }
    }

    case 'openChat':
      if (state.ticketId === null || state.boardId === null) return state
      return { ...state, scope: 'chat', ticketTitle: action.ticketTitle ?? state.ticketTitle }

    case 'goToScope':
      switch (action.scope) {
        case 'global':
          return ALL_PROJECTS_PATH
        case 'board':
          return state.boardId === null
            ? state
            : { scope: 'board', boardId: state.boardId, ticketId: null, ticketTitle: null }
        case 'ticket':
          return state.ticketId === null
            ? state
            : { ...state, scope: 'ticket' }
        case 'chat':
          return state.ticketId === null
            ? state
            : { ...state, scope: 'chat' }
      }

    case 'back':
      switch (state.scope) {
        case 'chat':
          return { ...state, scope: 'ticket' }
        case 'ticket':
          return { scope: 'board', boardId: state.boardId, ticketId: null, ticketTitle: null }
        case 'board':
          return ALL_PROJECTS_PATH
        case 'global':
          return state
      }
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Filters and the shared query contract
 * ------------------------------------------------------------------------------------------------------ */

export interface AnalyticsFilters {
  /** Inclusive UTC calendar date (`YYYY-MM-DD`); empty = unbounded. */
  startDate: string
  /** Inclusive UTC calendar date (`YYYY-MM-DD`); empty = unbounded. */
  endDate: string
  harness: string
  resolvedModel: string
}

export const EMPTY_ANALYTICS_FILTERS: AnalyticsFilters = {
  startDate: '',
  endDate: '',
  harness: '',
  resolvedModel: ''
}

export function normalizeAnalyticsFilters(filters: Partial<AnalyticsFilters> = {}): AnalyticsFilters {
  return {
    startDate: filters.startDate ?? '',
    endDate: filters.endDate ?? '',
    harness: filters.harness ?? '',
    resolvedModel: filters.resolvedModel ?? ''
  }
}

/** Board rollups also request the ticket breakdown used for the board -> ticket drill-down. */
export function analyticsGroupings(scope: AnalyticsScope): AnalyticsGrouping[] {
  const groupings: AnalyticsGrouping[] = ['harness', 'resolved_model', 'activity_type', 'model_day']
  if (scope === 'board' || scope === 'global') groupings.push('ticket')
  return groupings
}

function optionalFilter(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Build the exact query sent through IPC. The shared validator is the source of truth for dates, empty
 * filters and grouping names, so a reversed or impossible date never reaches the database.
 */
export function buildAnalyticsQuery(scope: AnalyticsScope, filters: AnalyticsFilters): AnalyticsQuery {
  const query: AnalyticsQuery = {
    startDate: optionalFilter(filters.startDate),
    endDate: optionalFilter(filters.endDate),
    harness: optionalFilter(filters.harness),
    resolvedModel: optionalFilter(filters.resolvedModel),
    groupBy: analyticsGroupings(scope)
  }
  validateAnalyticsQuery(query)
  return query
}

export function analyticsFilterError(scope: AnalyticsScope, filters: AnalyticsFilters): string | null {
  try {
    buildAnalyticsQuery(scope, filters)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export type AnalyticsMethod =
  | 'getGlobalAnalytics'
  | 'getBoardAnalytics'
  | 'getTicketAnalytics'
  | 'getChatAnalytics'

export type AnalyticsRequest =
  | { method: 'getGlobalAnalytics'; args: [AnalyticsQuery] }
  | { method: 'getBoardAnalytics'; args: [number, AnalyticsQuery] }
  | { method: 'getTicketAnalytics'; args: [number, AnalyticsQuery] }
  | { method: 'getChatAnalytics'; args: [number, AnalyticsQuery] }

/** Map a drill-down path to the existing shared rollup API, without adding another endpoint. */
export function analyticsRequest(path: AnalyticsPath, query: AnalyticsQuery): AnalyticsRequest {
  switch (path.scope) {
    case 'global':
      return { method: 'getGlobalAnalytics', args: [query] }
    case 'board':
      if (path.boardId === null) throw new Error('A board analytics scope requires a board id')
      return { method: 'getBoardAnalytics', args: [path.boardId, query] }
    case 'ticket':
      if (path.ticketId === null) throw new Error('A ticket analytics scope requires a ticket id')
      return { method: 'getTicketAnalytics', args: [path.ticketId, query] }
    case 'chat':
      if (path.ticketId === null) throw new Error('A chat analytics scope requires a ticket id')
      return { method: 'getChatAnalytics', args: [path.ticketId, query] }
  }
}

export interface AnalyticsFacetOptions {
  harnesses: string[]
  models: string[]
}

/** Selectable exact filters come from rollup facets; `unknown` is shown in results but cannot be filtered. */
export function analyticsFacets(result: AnalyticsResult | null): AnalyticsFacetOptions {
  const harnesses = new Set<string>()
  const models = new Set<string>()
  for (const group of result?.groups ?? []) {
    if (group.key === 'unknown') continue
    if (group.groupBy === 'harness') harnesses.add(group.key)
    if (group.groupBy === 'resolved_model') models.add(group.key)
  }
  return {
    harnesses: [...harnesses].sort((a, b) => a.localeCompare(b)),
    models: [...models].sort((a, b) => a.localeCompare(b))
  }
}

function mergeFacets(a: AnalyticsFacetOptions, b: AnalyticsFacetOptions): AnalyticsFacetOptions {
  return {
    harnesses: [...new Set([...a.harnesses, ...b.harnesses])].sort((x, y) => x.localeCompare(y)),
    models: [...new Set([...a.models, ...b.models])].sort((x, y) => x.localeCompare(y))
  }
}

function withSelected(values: string[], selected: string): string[] {
  if (!selected || values.includes(selected)) return values
  return [...values, selected].sort((a, b) => a.localeCompare(b))
}

/* ---------------------------------------------------------------------------------------------------------
 * Formatting and small report pieces
 * ------------------------------------------------------------------------------------------------------ */

export const TOKEN_LABELS: Record<TokenCategory, string> = {
  input: 'Input',
  output: 'Output',
  cache_read: 'Cache read',
  cache_write: 'Cache write',
  reasoning: 'Reasoning'
}

export const ACTIVITY_LABELS: Record<AnalyticsActivityKind, string> = {
  ticket_chat: 'Ticket chat',
  epic_session: 'Epic session',
  pr_review: 'PR review'
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US')
}

function moneyAmount(value: number): string {
  const fixed = value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '')
  const [whole, fraction = ''] = fixed.split('.')
  return `${whole}.${(fraction + '00').slice(0, Math.max(2, fraction.length))}`
}

export function formatMoney(money: AnalyticsMoneyTotal): string {
  return `${money.currency} ${moneyAmount(money.amount)}`
}

export function hasActiveFilters(filters: AnalyticsFilters): boolean {
  return Boolean(filters.startDate || filters.endDate || filters.harness || filters.resolvedModel)
}

function hasCollectedUsage(rollup: AnalyticsRollup): boolean {
  return rollup.collectedObservations + rollup.partialObservations > 0
}

function MoneyList({ money, empty }: { money: AnalyticsMoneyTotal[]; empty: string }) {
  if (money.length === 0) return <span className="text-neutral-500">{empty}</span>
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1">
      {money.map((m) => <span key={m.currency} className="tabular-nums">{formatMoney(m)}</span>)}
    </span>
  )
}

function TokenRows({ rollup }: { rollup: AnalyticsRollup }) {
  const collected = hasCollectedUsage(rollup)
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-5">
      {TOKEN_CATEGORIES.map((category) => {
        const coverage = rollup.tokenCoverage[category]
        const value = !collected
          ? '—'
          : coverage.observations === 0
            ? 'Not reported'
            : formatCount(rollup.tokens[category])
        const detail = !collected
          ? 'No collected usage'
          : coverage.absent > 0
            ? `${formatCount(coverage.absent)} observation${coverage.absent === 1 ? '' : 's'} did not report this category`
            : coverage.observations > 0
              ? `${formatCount(coverage.observations)} observation${coverage.observations === 1 ? '' : 's'} reported`
              : 'No observations'
        return (
          <div key={category}>
            <dt className="text-xs text-neutral-500">{TOKEN_LABELS[category]}</dt>
            <dd className="font-medium tabular-nums">{value}</dd>
            <dd className="text-[11px] text-neutral-500" title={detail}>{detail}</dd>
          </div>
        )
      })}
    </dl>
  )
}

function RollupLine({ rollup }: { rollup: AnalyticsRollup }) {
  const tokens = TOKEN_CATEGORIES
    .map((category) => `${TOKEN_LABELS[category]} ${formatCount(rollup.tokens[category])}`)
    .join(' · ')
  return (
    <div className="mt-1 flex flex-col gap-0.5 text-xs text-neutral-500">
      <span className="tabular-nums">{tokens}</span>
      <span className="flex flex-wrap gap-x-3 gap-y-0.5">
        <span>
          Harness-reported cost: <MoneyList money={rollup.reportedCharges} empty="not available" />
        </span>
        {rollup.piReportedCosts.length > 0 && <span>Pi-reported cost: <MoneyList money={rollup.piReportedCosts} empty="" /></span>}
        {rollup.googleApiEstimates.length > 0 && <span>Google API-rate estimate: <MoneyList money={rollup.googleApiEstimates} empty="" /></span>}
        {rollup.estimates.length > 0 && (
          <span>
            Subscription API-equivalent: <MoneyList money={rollup.estimates} empty="" />
          </span>
        )}
      </span>
    </div>
  )
}

function GroupList({ groups, empty, label, onClick, canClick }: {
  groups: AnalyticsGroup[]
  empty: string
  label: (group: AnalyticsGroup) => string
  onClick?: (group: AnalyticsGroup) => void
  canClick?: (group: AnalyticsGroup) => boolean
}) {
  if (groups.length === 0) return <p className="py-3 text-sm text-neutral-500">{empty}</p>
  return (
    <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
      {groups.map((group) => {
        const clickable = Boolean(onClick && (canClick ? canClick(group) : true))
        const content = (
          <>
            <div className="flex items-baseline gap-2">
              <span className="min-w-0 flex-1 truncate font-medium">{label(group)}</span>
              <span className="shrink-0 text-xs text-neutral-500">
                {formatCount(group.totals.observations)} observation{group.totals.observations === 1 ? '' : 's'}
              </span>
              {clickable && <span className="shrink-0 text-xs text-indigo-600 dark:text-indigo-400">View →</span>}
            </div>
            <RollupLine rollup={group.totals} />
          </>
        )
        return (
          <li key={`${group.groupBy}:${group.key}`} className="px-3 py-2">
            {onClick ? (
              <button type="button" className="w-full text-left hover:text-indigo-700 dark:hover:text-indigo-300"
                onClick={() => onClick(group)}>
                {content}
              </button>
            ) : content}
          </li>
        )
      })}
    </ul>
  )
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-neutral-200 p-4 dark:border-neutral-800">
      <div className="mb-3">
        <h2 className="font-semibold">{title}</h2>
        {note && <p className="text-xs text-neutral-500">{note}</p>}
      </div>
      {children}
    </section>
  )
}

/* ---------------------------------------------------------------------------------------------------------
 * The presentational report
 * ------------------------------------------------------------------------------------------------------ */

export function modelPriceMatches(cards: readonly RateCard[], search: string): RateCard[] {
  const query = search.trim().toLowerCase()
  return query ? cards.filter((card) => card.effectiveTo === null &&
    [card.provider, card.model, ...card.aliases].some((value) => value.toLowerCase().includes(query)))
    .sort((a, b) => `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`)) : []
}

/** Search published current prices without filling the usage report with the entire model catalog. */
export function ModelPriceLookup({ cards }: { cards: readonly RateCard[] }) {
  const [search, setSearch] = useState('')
  const query = search.trim().toLowerCase()
  const matches = modelPriceMatches(cards, search)
  return (
    <div className="mt-3 border-t border-neutral-200 pt-3 dark:border-neutral-800">
      <label className="block text-xs font-medium">
        Model pricing
        <input aria-label="Search model prices" className="input mt-1 max-w-sm" value={search}
          placeholder="Search model or provider" onChange={(event) => setSearch(event.target.value)} />
      </label>
      <p className="mt-1 text-xs text-neutral-500">Current API list prices in USD per million tokens. Search to view models; rates are not subscription charges.</p>
      {query && (matches.length === 0 ? <p className="mt-2 text-sm text-neutral-500">No matching model prices available.</p> : <>
        <div className="mt-2 max-h-80 overflow-auto">
          <table className="w-full text-left text-xs">
            <thead><tr><th className="py-1">Provider / model</th><th className="py-1 text-right">Input / 1M tokens</th><th className="py-1 text-right">Output / 1M tokens</th></tr></thead>
            <tbody>{matches.slice(0, 50).map((card) => <tr key={`${card.provider}/${card.model}`} className="border-t border-neutral-200 dark:border-neutral-800">
              <td className="py-1.5" title={card.source}>{card.provider} / {card.model}</td>
              <td className="py-1.5 text-right tabular-nums">{card.rates.input === undefined ? 'Not available' : `$${card.rates.input}`}</td>
              <td className="py-1.5 text-right tabular-nums">{card.rates.output === undefined ? 'Not available' : `$${card.rates.output}`}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {matches.length > 50 && <p className="mt-1 text-xs text-neutral-500">Showing 50 of {matches.length} matches. Refine your search to see more.</p>}
      </>)}
    </div>
  )
}

const CARD_PAGE_SIZE = 5

export function CardUsageList({ groups, boards, path, onNavigate }: {
  groups: AnalyticsGroup[]; boards: BoardSummary[]; path: AnalyticsPath; onNavigate: (action: AnalyticsNavAction) => void
}) {
  const [page, setPage] = useState(0)
  const cards = groups.filter((group) => group.ticketId !== null)
  if (cards.length === 0) return <p className="text-sm text-neutral-500">No card usage in this selection.</p>
  const current = Math.min(page, Math.ceil(cards.length / CARD_PAGE_SIZE) - 1)
  const start = current * CARD_PAGE_SIZE
  const visible = cards.slice(start, start + CARD_PAGE_SIZE)
  return <>
    <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">{visible.map((group) => <li key={group.key} className="py-3">
      {(group.boardId ?? path.boardId) ? <button className="mb-1 font-medium text-indigo-600 hover:underline dark:text-indigo-400" onClick={() => onNavigate({ type: 'openTicket', boardId: group.boardId ?? path.boardId, ticketId: group.ticketId!, ticketTitle: group.ticketTitle })}>
        {path.scope === 'global' && <span>{boards.find((board) => board.id === group.boardId)?.name ?? `Project #${group.boardId}`} · </span>}{group.ticketTitle ?? `Deleted card #${group.ticketId}`}
      </button> : <p className="mb-1 font-medium">{group.ticketTitle ?? `Deleted card #${group.ticketId}`}</p>}
      <UsageAtGlance rollup={group.totals} />
    </li>)}</ul>
    {cards.length > CARD_PAGE_SIZE && <div className="mt-3 flex items-center gap-2 text-xs text-neutral-500">
      <span className="flex-1">Showing {start + 1}–{start + visible.length} of {cards.length} cards</span>
      <button type="button" className="btn" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</button>
      <button type="button" className="btn" disabled={start + CARD_PAGE_SIZE >= cards.length} onClick={() => setPage(current + 1)}>Next</button>
    </div>}
  </>
}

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
                    {formatCount(totals!.observations)} observation{totals!.observations === 1 ? '' : 's'} ·{' '}
                    {formatCount(totals!.collectedObservations)} fully collected ·{' '}
                    {formatCount(totals!.partialObservations)} partially collected ·{' '}
                    {formatCount(totals!.preCollectionObservations)} before collection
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
                        {formatCount(totals!.chargeCoverage.absent)} observation{totals!.chargeCoverage.absent === 1 ? '' : 's'} without a reported charge.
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
                        <dd className="font-medium tabular-nums">{formatCount(totals!.costCoverage.priced)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-neutral-500">Partially priced</dt>
                        <dd className="font-medium tabular-nums">{formatCount(totals!.costCoverage.partial)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-neutral-500">Unavailable / unpriced</dt>
                        <dd className="font-medium tabular-nums">{formatCount(totals!.costCoverage.unpriced)}</dd>
                      </div>
                    </dl>
                  </Section>
                </div>

                {result.preCollection.observations > 0 && (
                  <Section title="Before usage collection (context only)"
                    note="Reported values from before collection began. They are not included in the totals above.">
                    <p className="mb-2 text-xs text-neutral-500">
                      {formatCount(result.preCollection.observations)} observation{result.preCollection.observations === 1 ? '' : 's'}
                    </p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm tabular-nums">
                      {TOKEN_CATEGORIES.map((category) => (
                        <span key={category}>{TOKEN_LABELS[category]} {formatCount(result.preCollection.reportedTokens[category])}</span>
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
                    const matches = (pricing?.catalog.rateCards ?? RATE_CARD_CATALOG).filter((card) => card.effectiveTo === null && [card.model, ...card.aliases].some((alias) => alias.toLowerCase() === g.key.toLowerCase()))
                    const card = matches.length === 1 ? matches[0] : null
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

/* ---------------------------------------------------------------------------------------------------------
 * The stateful page
 * ------------------------------------------------------------------------------------------------------ */

export interface AnalyticsViewProps {
  boards: BoardSummary[]
  harnesses?: readonly HarnessInfo[]
  act?: Act
  initialPath?: AnalyticsPath
  initialFilters?: Partial<AnalyticsFilters>
  initialResult?: AnalyticsResult | null
  /** Preseeded limits keep the page server-renderable; when omitted the snapshot is loaded from IPC. */
  initialLimits?: LimitsSnapshot | null
}

export function AnalyticsView({
  boards,
  harnesses = [],
  act,
  initialPath = ALL_PROJECTS_PATH,
  initialFilters,
  initialResult = null,
  initialLimits
}: AnalyticsViewProps) {
  const [path, setPath] = useState<AnalyticsPath>(initialPath)
  const [filters, setFilters] = useState<AnalyticsFilters>(() => normalizeAnalyticsFilters(initialFilters))
  const [result, setResult] = useState<AnalyticsResult | null>(initialResult)
  const [facets, setFacets] = useState<AnalyticsFacetOptions>(() => analyticsFacets(initialResult))
  const [loading, setLoading] = useState(initialResult === null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [pricing, setPricing] = useState<PricingSnapshot | null>(null)
  const [pricingRefreshing, setPricingRefreshing] = useState(false)
  const [pricingRevision, setPricingRevision] = useState(0)
  const [limits, setLimits] = useState<LimitsSnapshot | null>(initialLimits ?? null)
  const [limitsLoading, setLimitsLoading] = useState(initialLimits === undefined)
  const [limitsRefreshing, setLimitsRefreshing] = useState(false)
  const [limitsError, setLimitsError] = useState<string | null>(null)
  const latest = useRef(0)

  const filterError = useMemo(() => analyticsFilterError(path.scope, filters), [path.scope, filters])

  const updateFilter = useCallback((key: keyof AnalyticsFilters, value: string) => {
    setFilters((prev) => ({ ...prev, [key]: value }))
  }, [])

  const clearFilters = useCallback(() => setFilters(EMPTY_ANALYTICS_FILTERS), [])
  const navigate = useCallback((action: AnalyticsNavAction) => {
    setPath((prev) => analyticsNavReducer(prev, action))
  }, [])

  useEffect(() => {
    const n = ++latest.current
    if (filterError) {
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)

    let query: AnalyticsQuery
    try {
      query = buildAnalyticsQuery(path.scope, filters)
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : String(error))
      setLoading(false)
      return
    }

    const request = analyticsRequest(path, query)
    const pending = request.method === 'getGlobalAnalytics'
      ? call(request.method, request.args[0])
      : call(request.method, request.args[0], request.args[1])
    const handled = act
      ? act(pending)
      : pending.catch((error: unknown) => {
          if (n === latest.current) setLoadError(error instanceof Error ? error.message : String(error))
          return undefined
        })

    void handled.then((next) => {
      if (n !== latest.current || !next) return
      setResult(next)
      setFacets((prev) => mergeFacets(prev, analyticsFacets(next)))
    }).finally(() => {
      if (n === latest.current) setLoading(false)
    })
  }, [path, filters, filterError, act, pricingRevision])

  const refreshPricing = useCallback((staleOnly = false) => {
    setPricingRefreshing(true)
    const pending = staleOnly ? call('refreshPricingIfStale') : call('refreshPricingCatalog')
    void pending.then((next) => {
      if (next) { setPricing(next); setPricingRevision((n) => n + 1) }
    }).catch((error: unknown) => {
      setPricing((prev) => prev ? { ...prev, error: error instanceof Error ? error.message : String(error) } : null)
    }).finally(() => setPricingRefreshing(false))
  }, [])
  useEffect(() => { refreshPricing(true) }, [refreshPricing])

  // Limits are a page-level panel: they load once (a side-effect-free read) and change only on an explicit
  // refresh. A failed refresh keeps the previous snapshot so successful harnesses stay visible.
  useEffect(() => {
    if (initialLimits !== undefined) return
    let active = true
    call('getLimits').then((next) => {
      if (active) setLimits(next)
    }).catch((error: unknown) => {
      if (active) setLimitsError(error instanceof Error ? error.message : String(error))
    }).finally(() => {
      if (active) setLimitsLoading(false)
    })
    return () => { active = false }
  }, [initialLimits])

  const refreshLimits = useCallback(() => {
    setLimitsRefreshing(true)
    setLimitsError(null)
    const pending = call('refreshLimits')
    const handled = act
      ? act(pending)
      : pending.catch((error: unknown) => {
          setLimitsError(error instanceof Error ? error.message : String(error))
          return undefined
        })
    void handled.then((next) => {
      if (next) setLimits(next)
    }).finally(() => setLimitsRefreshing(false))
  }, [act])

  return (
    <AnalyticsReport
      boards={boards}
      harnesses={harnesses}
      pricing={pricing}
      pricingRefreshing={pricingRefreshing}
      onRefreshPricing={() => refreshPricing()}
      onBillingRefreshed={() => setPricingRevision((n) => n + 1)}
      path={path}
      filters={filters}
      result={result}
      loading={loading}
      filterError={filterError}
      loadError={loadError}
      extraFacets={facets}
      limits={limits}
      limitsLoading={limitsLoading}
      limitsRefreshing={limitsRefreshing}
      limitsError={limitsError}
      onRefreshLimits={refreshLimits}
      onNavigate={navigate}
      onFilterChange={updateFilter}
      onClearFilters={clearFilters}
    />
  )
}
