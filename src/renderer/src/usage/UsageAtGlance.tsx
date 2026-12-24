import type { AnalyticsRollup } from '../../../shared/usage/analytics'
import { formatGroupedMoney, formatTokens } from './format'

/** Show recorded amounts by source without adding estimates and reported charges together. */
export function UsageAtGlance({ rollup, loading = false, error = null }: { rollup: AnalyticsRollup | null; loading?: boolean; error?: string | null }) {
  const count = (category: 'input' | 'output' | 'cache_read' | 'cache_write') => {
    if (!rollup || rollup.tokenCoverage[category].observations === 0) return 'Not reported'
    return formatTokens(rollup.tokens[category])
  }
  const money = (values: AnalyticsRollup['reportedCharges']) => values.map(formatGroupedMoney).join(' · ')
  const hasCosts = rollup && [rollup.verifiedCharges, rollup.reportedCharges, rollup.estimates, rollup.googleApiEstimates].some((items) => items.length > 0)
  return <div className="text-sm">
    {error && <p role="alert" className="mb-2 text-xs text-red-700 dark:text-red-300">{error}</p>}
    {loading && <p className="text-xs text-neutral-500">Updating usage…</p>}
    {!rollup ? <p className="text-neutral-500">{loading ? 'Loading usage…' : 'Usage not available.'}</p> :
      rollup.collectedObservations + rollup.partialObservations === 0 ? <p className="text-neutral-500">No collected usage yet.{rollup.preCollectionObservations > 0 ? ' Earlier activity was not tracked.' : ''}</p> : <>
        <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
          <span>Input <b>{count('input')}</b></span><span>Output <b>{count('output')}</b></span>
          <span>Cache read <b>{count('cache_read')}</b></span><span>Cache write <b>{count('cache_write')}</b></span>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {rollup.verifiedCharges.length > 0 && <span>Verified API cost <b>{money(rollup.verifiedCharges)}</b></span>}
          {rollup.reportedCharges.length > 0 && <span>Agent-reported cost <b>{money(rollup.reportedCharges)}</b></span>}
          {rollup.estimates.length > 0 && <span>Subscription API estimate <b>{money(rollup.estimates)}</b></span>}
          {rollup.googleApiEstimates.length > 0 && <span>Google API estimate <b>{money(rollup.googleApiEstimates)}</b></span>}
          {!hasCosts && <span className="text-neutral-500">Cost not available</span>}
        </div>
        {hasCosts && <p className="mt-1 text-xs text-neutral-500">Agent-reported costs may be estimates. Values from different sources can overlap and should not be added together.</p>}
        {rollup.partialObservations > 0 && <p className="mt-1 text-xs text-amber-700 dark:text-amber-300">Some usage was only partially collected.</p>}
      </>}
  </div>
}
