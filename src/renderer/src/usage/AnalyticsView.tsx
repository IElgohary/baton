import { type HarnessInfo } from '../../../shared/harnesses/types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PricingSnapshot } from '../../../shared/usage/types'
import type { AnalyticsQuery, AnalyticsResult } from '../../../shared/usage/analytics'
import type { LimitsSnapshot } from '../../../shared/usage/limits'
import type { BoardSummary } from '../../../shared/board/types'
import { call, type Act } from '../app/api'
import { ALL_PROJECTS_PATH, analyticsNavReducer, type AnalyticsNavAction, type AnalyticsPath } from './analytics-navigation'
import {
  EMPTY_ANALYTICS_FILTERS,
  analyticsFacets,
  analyticsFilterError,
  analyticsRequest,
  buildAnalyticsQuery,
  mergeFacets,
  normalizeAnalyticsFilters,
  type AnalyticsFacetOptions,
  type AnalyticsFilters
} from './analytics-query'
import { AnalyticsReport } from './AnalyticsReport'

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
