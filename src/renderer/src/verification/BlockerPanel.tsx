import type { Task } from '../../../shared/board/types'
import { call, type Act } from '../app/api'
import { Pill } from '../ui/Pill'
import { VerificationOutputViewer } from './VerificationPanel'

/** A paused environment block: the failing check, bounded evidence, the full persisted output, and Resume. */
export function BlockerPanel({ task, act }: { task: Task; act: Act }) {
  const blocker = task.blocker
  if (!blocker) return null
  return (
    <section data-task-blocker={blocker.check_id} className="flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50/70 p-3 dark:border-amber-800 dark:bg-amber-950/30">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Environment blocked</span>
        <Pill tone="attention" label={blocker.check_name || blocker.check_id} />
        <span className="text-xs text-neutral-500">{blocker.outcome}{blocker.exit_code === null ? '' : ` · exit ${blocker.exit_code}`}</span>
        {blocker.commit_sha && <code className="text-xs text-neutral-500">{blocker.commit_sha.slice(0, 12)}</code>}
        <span className="text-xs text-neutral-500">seen {blocker.occurrence_count}×</span>
        <div className="flex-1" />
        <button type="button" className="btn-primary" onClick={() => act(call('resumeBlockedTask', task.id))}
          title="Rerun preflight first, then continue this step">Resume</button>
      </div>
      {blocker.evidence && <pre className="max-h-40 overflow-auto rounded bg-white/70 p-2 text-xs whitespace-pre-wrap dark:bg-neutral-950/60">{blocker.evidence}</pre>}
      <p className="text-xs"><span className="font-medium">Suggested action:</span> {blocker.suggested_action}</p>
      <VerificationOutputViewer key={blocker.output_ref ?? blocker.check_id} outputRef={blocker.output_ref} act={act} />
    </section>
  )
}
