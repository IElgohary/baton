import type { AnalyticsGroup } from '../../shared/analytics'

const COLORS = ['#6366f1', '#10b981', '#f59e0b', '#ec4899', '#0ea5e9', '#a855f7', '#f97316', '#14b8a6']
const color = (index: number) => index < COLORS.length ? COLORS[index] : `hsl(${Math.round(index * 137.508) % 360} 65% 48%)`
const format = (n: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 1, notation: n >= 1000 ? 'compact' : 'standard' }).format(n)
export interface ActivityDay { day: string; models: Map<string, number>; total: number }

/** Count disjoint token categories; reasoning is already part of output. */
export function usageActivityDays(groups: AnalyticsGroup[]): ActivityDay[] {
  const days = new Map<string, ActivityDay>()
  for (const group of groups) {
    if (group.groupBy !== 'model_day' || group.day === null) continue
    const tokens = group.totals.tokens
    const total = tokens.input + tokens.output + tokens.cache_read + tokens.cache_write
    if (group.totals.collectedObservations + group.totals.partialObservations === 0) continue
    let row = days.get(group.day)
    if (!row) { row = { day: group.day, models: new Map(), total: 0 }; days.set(group.day, row) }
    const model = group.resolvedModel ?? 'Unknown model'
    row.models.set(model, (row.models.get(model) ?? 0) + total)
    row.total += total
  }
  const sorted = [...days.values()].sort((a, b) => a.day.localeCompare(b.day))
  if (sorted.length < 2) return sorted
  const first = Date.parse(`${sorted[0].day}T00:00:00Z`)
  const last = Date.parse(`${sorted[sorted.length - 1].day}T00:00:00Z`)
  // Fill quiet days in ordinary ranges; avoid generating an unbounded DOM for years of history.
  if (!Number.isFinite(first) || !Number.isFinite(last) || last - first > 366 * 86_400_000) return sorted
  const complete: ActivityDay[] = []
  for (let time = first; time <= last; time += 86_400_000) {
    const day = new Date(time).toISOString().slice(0, 10)
    complete.push(days.get(day) ?? { day, models: new Map(), total: 0 })
  }
  return complete
}

export function UsageActivityChart({ groups }: { groups: AnalyticsGroup[] }) {
  const days = usageActivityDays(groups)
  const models = [...new Set(days.flatMap((day) => [...day.models.keys()]))].sort((a, b) => a.localeCompare(b))
  const max = Math.max(0, ...days.map((day) => day.total))
  return (
    <section aria-label="Daily usage by model" className="rounded-lg border border-neutral-200 p-3 dark:border-neutral-800">
      <h2 className="font-semibold">Daily usage by model</h2>
      <p className="mt-1 text-xs text-neutral-500">Counted input, output, cache read and cache write tokens per UTC day. Reasoning tokens are included in output.</p>
      {days.length === 0 ? <p className="mt-3 text-sm text-neutral-500">No collected usage to chart for this selection.</p> : <>
        <div className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs">
          {models.map((model, i) => <span key={model} className="flex items-center gap-1"><span aria-hidden="true" className="h-2.5 w-2.5 rounded-sm" style={{ backgroundColor: color(i) }} />{model}</span>)}
        </div>
        <div className="mt-3 overflow-x-auto" aria-label="Stacked bars showing daily tokens by model">
          <div className="flex min-w-full items-end gap-2 border-b border-neutral-300 px-1 pt-3 dark:border-neutral-700" style={{ width: `max(100%, ${days.length * 48}px)` }}>
            {days.map((day) => <div key={day.day} className="flex min-w-10 flex-1 flex-col items-center" title={`${day.day}: ${day.total.toLocaleString('en-US')} tokens`}>
              <span className="mb-1 text-[10px] text-neutral-500">{format(day.total)}</span>
              <div className="flex h-40 w-full max-w-10 flex-col-reverse justify-start">
                {models.map((model, i) => {
                  const value = day.models.get(model) ?? 0
                  return value > 0 ? <div key={model} title={`${day.day} · ${model}: ${value.toLocaleString('en-US')} tokens`} style={{ height: `${max ? value / max * 100 : 0}%`, backgroundColor: color(i) }} /> : null
                })}
              </div>
              <span className="mt-1 pb-1 text-[10px] text-neutral-500">{day.day.slice(5)}</span>
            </div>)}
          </div>
        </div>
        <details className="mt-2 text-xs"><summary className="cursor-pointer text-neutral-500">View daily data</summary>
          <table className="mt-2 w-full text-left"><thead><tr><th>Date (UTC)</th><th>Model</th><th className="text-right">Tokens</th></tr></thead>
            <tbody>{days.flatMap((day) => [...day.models.entries()].map(([model, count]) => <tr key={`${day.day}|${model}`}><td>{day.day}</td><td>{model}</td><td className="text-right tabular-nums">{count.toLocaleString('en-US')}</td></tr>))}</tbody>
          </table>
        </details>
      </>}
    </section>
  )
}
