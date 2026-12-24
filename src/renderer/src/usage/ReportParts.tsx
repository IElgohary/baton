import type { ReactNode } from 'react'
import { type AnalyticsActivityKind, type AnalyticsGroup, type AnalyticsMoneyTotal, type AnalyticsRollup } from '../../../shared/usage/analytics'
import { TOKEN_CATEGORIES } from '../../../shared/usage/observations'
import { TOKEN_LABELS, formatPlainMoney, formatTokens } from './format'

export const ACTIVITY_LABELS: Record<AnalyticsActivityKind, string> = {
  ticket_chat: 'Ticket chat',
  epic_session: 'Epic session',
  pr_review: 'PR review'
}

function hasCollectedUsage(rollup: AnalyticsRollup): boolean {
  return rollup.collectedObservations + rollup.partialObservations > 0
}

export function MoneyList({ money, empty }: { money: AnalyticsMoneyTotal[]; empty: string }) {
  if (money.length === 0) return <span className="text-neutral-500">{empty}</span>
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-1">
      {money.map((m) => <span key={m.currency} className="tabular-nums">{formatPlainMoney(m)}</span>)}
    </span>
  )
}

export function TokenRows({ rollup }: { rollup: AnalyticsRollup }) {
  const collected = hasCollectedUsage(rollup)
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm sm:grid-cols-5">
      {TOKEN_CATEGORIES.map((category) => {
        const coverage = rollup.tokenCoverage[category]
        const value = !collected
          ? '—'
          : coverage.observations === 0
            ? 'Not reported'
            : formatTokens(rollup.tokens[category])
        const detail = !collected
          ? 'No collected usage'
          : coverage.absent > 0
            ? `${formatTokens(coverage.absent)} observation${coverage.absent === 1 ? '' : 's'} did not report this category`
            : coverage.observations > 0
              ? `${formatTokens(coverage.observations)} observation${coverage.observations === 1 ? '' : 's'} reported`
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
    .map((category) => `${TOKEN_LABELS[category]} ${formatTokens(rollup.tokens[category])}`)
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

export function GroupList({ groups, empty, label, onClick, canClick }: {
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
                {formatTokens(group.totals.observations)} observation{group.totals.observations === 1 ? '' : 's'}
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

export function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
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
