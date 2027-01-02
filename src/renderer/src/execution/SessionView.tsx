import { modelLabel } from '../../../shared/harnesses/effort'
import { formatTemperature } from '../../../shared/harnesses/temperature'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { useEffect, useRef, useState } from 'react'
import type { AnalyticsRollup } from '../../../shared/usage/analytics'
import type { Column } from '../../../shared/board/types'
import type { Run, SessionEvent } from '../../../shared/execution/types'
import { call, onPush, type Act } from '../app/api'
import { Markdown } from '../ui/Markdown'
import { Pill } from '../ui/Pill'
import { formatGroupedMoney, formatTokens } from '../usage/format'
import { Transcript } from './Transcript'

/** One session. Its transcript is fetched the first time it's expanded, then streamed events are appended. */
export function SessionView({ run, column, harnesses = [], cwd, open, focused = false, focusNonce = 0, act, usage }: {
  usage?: AnalyticsRollup; run: Run; column?: Column; harnesses?: readonly HarnessInfo[]; cwd: string | null; open: boolean; focused?: boolean; focusNonce?: number; act: Act
}) {
  const live = run.ended_at === null
  const [shown, setShown] = useState(open)
  const [events, setEvents] = useState<SessionEvent[] | null>(null)
  const boxRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (focused) {
      setShown(true)
      boxRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [focused, focusNonce])
  // Pushes before the fetch returns are dropped: replies and pushes arrive in the order the main process sent
  // them, so the fetched transcript already holds those events.
  useEffect(() => onPush((e) => {
    if (e.type === 'session' && e.runId === run.id) setEvents((ev) => ev && [...ev, e.event])
  }), [run.id])
  useEffect(() => { // fetch once, when first expanded
    if (shown && !events) act(call('getRunEvents', run.id)).then((ev) => ev && setEvents(ev))
  }, [shown, run.id])
  return (
    <details ref={boxRef} open={shown} onToggle={(e) => setShown(e.currentTarget.open)}
      className={`mb-2 overflow-hidden rounded-md border ${focused ? 'border-indigo-400 ring-1 ring-indigo-400/50 dark:border-indigo-600' : 'border-neutral-200 dark:border-neutral-800'}`}>
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <b>{column?.name ?? 'Deleted column'}</b>
        {run.runner_label && <span data-runner-label className="truncate text-xs font-medium text-indigo-700 dark:text-indigo-300">{run.runner_label}</span>}
        <span className="truncate text-xs text-neutral-500">{harnesses.find((h) => h.id === run.harness)?.name ?? run.harness} · {modelLabel(run.model, run.effort)}{run.temperature != null && ` · temp ${formatTemperature(run.temperature)}`}</span>
        <span className="flex-1" />
        {live ? <Pill tone="running" label="Live" /> : run.outcome === 'inconclusive' ? <Pill tone="attention" label="Inconclusive" /> : run.ok ? <Pill tone="success" label="Done" /> : <Pill tone="danger" label="Failed" />}
        <span className="text-xs text-neutral-500">{run.started_at} UTC</span>
      </summary>
      <div className="border-t border-neutral-200 px-3 py-2 text-xs text-neutral-600 dark:border-neutral-800 dark:text-neutral-300">
        {usage ? <>
          <span>Usage: {Object.entries(usage.tokens).map(([name, value]) => `${name.replace('_', ' ')} ${usage.tokenCoverage[name as keyof typeof usage.tokenCoverage].observations ? formatTokens(value) : 'not reported'}`).join(' · ')}</span>
          <span> · Verified API charge: {usage.verifiedCharges.length ? usage.verifiedCharges.map(formatGroupedMoney).join(', ') : 'not available'}</span>
          <span> · Harness-reported cost: {usage.reportedCharges.length ? usage.reportedCharges.map(formatGroupedMoney).join(', ') : 'not reported'}</span>
          {usage.piReportedCosts.length > 0 && <span> · Pi-reported cost (included above): {usage.piReportedCosts.map(formatGroupedMoney).join(', ')}</span>}
          {usage.googleApiEstimates.length > 0 && <span> · Google API-rate estimate (not verified): {usage.googleApiEstimates.map(formatGroupedMoney).join(', ')}</span>}
          <span> · Subscription API-equivalent: {usage.estimates.length ? usage.estimates.map(formatGroupedMoney).join(', ') : 'unavailable'}</span>
        </> : 'Usage and cost not reported for this session.'}
      </div>
      {run.summary && !live && (
        <div className="border-t border-neutral-200 px-3 py-2 text-sm dark:border-neutral-800">
          <span className="label">Result</span>
          <Markdown text={run.summary} openFile={(path) => void act(call('openTaskFile', run.task_id, path))} />
        </div>
      )}
      <div className="border-t border-neutral-200 dark:border-neutral-800">{events ? <Transcript events={events} live={live} cwd={cwd} /> : <p className="p-3 text-xs text-neutral-500">Loading…</p>}</div>
    </details>
  )
}
