import type { Task } from '../../../shared/board/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, type Act } from '../app/api'
import { Pill } from '../ui/Pill'
import { TONE } from '../ui/tones'
import { VERIFICATION_OUTCOME, VERIFICATION_OVERRIDDEN, VERIFICATION_STALE, verificationSummary } from '../verification/status'
import { ATTENTION } from './status'
import { StatusBadge } from './StatusBadge'
import type { Meta } from './board-view'

/** Ring for a card with news the user hasn't opened yet, in the shared status colors. */
const RING: Record<NonNullable<Task['attention']>, string> = {
  question: 'ring-2 ring-amber-400',
  failed: 'ring-2 ring-red-400',
  done: 'ring-2 ring-green-400',
  blocked: 'ring-2 ring-amber-400'
}

/** The card's pull request, or that it has been finished: one pill. */
function finishState(task: Task): string | null {
  if (task.pr_number != null || task.pr_url) return task.pr_number != null ? `PR #${task.pr_number}` : 'PR'
  if (task.finished_at) return 'Finished'
  return null
}

/** A card: its title and one status line. The epic is the colored left edge. */
export function CardView({ task, meta, verification, workflowName, act, boardName }: {
  task: Task; meta: Meta; verification?: TaskVerification | null; workflowName?: string | null; act?: Act; boardName?: string
}) {
  const epic = meta.get(task.id)?.epic
  const name = boardName ?? meta.get(task.id)?.boardName
  const finish = finishState(task)
  const a = task.attention ? ATTENTION[task.attention] : null
  const pr = task.pr_url
  const summary = verificationSummary(verification)
  const blocker = task.blocker
  return (
    <div data-card title={[epic && `Epic: ${epic.title}`, a?.label].filter(Boolean).join(' · ') || undefined}
      style={epic ? { borderLeftColor: epic.color } : undefined}
      className={`cursor-pointer rounded-md border border-neutral-200 bg-white px-3 py-3 shadow-sm md:px-2.5 md:py-2 hover:border-neutral-300 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-neutral-700 ${epic ? 'border-l-[3px]' : ''} ${task.attention ? RING[task.attention] : ''}`}>
      <div className="break-words text-sm leading-snug max-md:text-base">{task.title}</div>
      {epic && <div className="mt-1 truncate text-xs text-neutral-500 md:hidden">{epic.title}</div>}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-neutral-500 empty:hidden">
        {workflowName && <span data-card-workflow={workflowName} className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300">{workflowName}</span>}
        {task.number != null && <Pill tone="neutral" label={`#${task.number}`} title={name ? `${name} #${task.number}` : `#${task.number}`} />}
        {!(finish && task.status === 'succeeded') && <StatusBadge status={task.status} />}
        {finish && (pr
          ? <button type="button" className="hover:underline" title={pr} onClick={(e) => { e.stopPropagation(); void call('openPr', task.id) }}><Pill tone="neutral" label={finish} /></button>
          : <Pill tone="neutral" label={finish} />)}
        {summary && (
          <span data-card-verification={summary.outcome} className="inline-flex flex-wrap items-center gap-1.5">
            <Pill tone={VERIFICATION_OUTCOME[summary.outcome].tone} label={VERIFICATION_OUTCOME[summary.outcome].label} />
            {summary.stale && <Pill tone={VERIFICATION_STALE.tone} label={VERIFICATION_STALE.label} />}
            {summary.overridden && <Pill tone={VERIFICATION_OVERRIDDEN.tone} label={VERIFICATION_OVERRIDDEN.label} />}
          </span>
        )}
        {task.finish_error && <span className={TONE.danger.text} title={task.finish_error}>⚠ finish failed</span>}
        {(task.attachment_count ?? 0) > 0 && <span title={`${task.attachment_count} attached file${task.attachment_count === 1 ? '' : 's'}`}>📎 {task.attachment_count}</span>}
        {task.blocked && <span title={task.auto_start ? 'Moves to the next ⚡ column and starts once every blocker has succeeded or is done' : 'Waiting for blockers'}>🔒 {task.auto_start ? 'auto-start' : 'blocked'}</span>}
      </div>
      {blocker && (
        <div data-card-blocker={blocker.check_id} className="mt-1.5 rounded border border-amber-200 bg-amber-50 p-1.5 text-xs text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="font-medium">{blocker.check_name || blocker.check_id} · {blocker.outcome}{blocker.exit_code === null ? '' : ` (exit ${blocker.exit_code})`}</div>
          <div className="text-[11px] text-amber-800 dark:text-amber-300">
            {blocker.commit_sha ? `at ${blocker.commit_sha.slice(0, 12)} · ` : ''}seen {blocker.occurrence_count}×
          </div>
          {blocker.evidence && <pre className="mt-1 max-h-20 overflow-hidden text-[11px] whitespace-pre-wrap">{blocker.evidence}</pre>}
          <div className="mt-1 text-[11px]">Suggested: {blocker.suggested_action}</div>
          {act && (
            <button type="button" className="btn mt-1 px-2 py-0.5 text-xs" title="Rerun preflight, then continue this step"
              onClick={(e) => { e.stopPropagation(); void act(call('resumeBlockedTask', task.id)) }}>Resume</button>
          )}
        </div>
      )}
    </div>
  )
}
