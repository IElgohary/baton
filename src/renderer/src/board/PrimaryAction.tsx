import { useState } from 'react'
import type { Board, Column, Task } from '../../../shared/board/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, type Act } from '../app/api'
import { canFinishAgain } from '../delivery/finish-rules'
import { verificationGate } from '../verification/status'

/** The buttons that matter for the card right now, under its title. Messages go through the composer below. */
export function PrimaryAction({ task, board, column, busy, act, verification, guide }: {
  task: Task; board: Board; column?: Column; busy: boolean; act: Act; verification?: TaskVerification | null
  /** PR cards: generate (or redo) the review guide with this agent. */
  guide?: { exists: boolean; harness: string; effort: string; onStarted: () => void }
}) {
  const [working, setWorking] = useState(false)
  const [guiding, setGuiding] = useState(false)
  async function startGuide() {
    setGuiding(true)
    const ok = await act(call('startReviewGuide', board.id, task.pr_number!, { harness: guide!.harness, model: task.model ?? '', effort: guide!.effort }).then(() => true))
    setGuiding(false)
    if (ok) guide!.onStarted()
  }
  // A PR-review card follows someone's PR: pushing to it is deliberate (Changes tab), not the headline action.
  const gate = verificationGate(board, verification)
  const blocked = task.status === 'blocked'
  const combining = task.uses_epic_context && !task.merge_base
  const finishCandidate = !busy && !blocked && !combining && task.branch && canFinishAgain(task)
  const canRun = !busy && !blocked && (combining ? !column?.is_done : column?.trigger)
  if (!busy && !finishCandidate && !canRun && !guide && !task.finish_error && !blocked) return null
  const queueMessage = combining && task.blocked ? 'Waiting for the epic tasks to finish…' : 'Waiting for a free slot…'
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {busy && <span className="flex-1 text-sm text-neutral-500">{task.status === 'queued' ? queueMessage : task.status === 'waiting' ? 'Waiting for your answer below' : `Working in ${column?.name ?? 'this column'}…`}</span>}
        {busy && <button className="btn" onClick={() => act(call('stopTask', task.id))}>■ Stop</button>}
        {guide && (
          <button className="btn" disabled={guiding || !guide.harness} title="A read-only session in its own checkout of the PR head; your card's session is not touched"
            onClick={() => void startGuide()}>{guiding ? 'Starting…' : guide.exists ? '↻ Regenerate review guide' : '🧭 Generate review guide'}</button>
        )}
        {blocked && (
          <>
            <span className="flex-1 text-sm text-amber-700 dark:text-amber-300">Environment blocked: the step is paused, not failed.</span>
            <button className="btn-primary" onClick={() => act(call('resumeBlockedTask', task.id))}
              title="Rerun preflight first, then continue this step">Resume</button>
          </>
        )}
        {canRun && <button className="btn" title="Continue on the current worktree" onClick={() => act(call('retryTask', task.id))}>{combining ? 'Resume combining' : `↻ Run ${column!.name} again`}</button>}
        {finishCandidate && (
          <button className="btn-primary" disabled={working || !gate.allowed}
            title={gate.allowed ? undefined : gate.blockedReason ?? undefined}
            onClick={async () => { setWorking(true); await act(call('finishTask', task.id)); setWorking(false) }}>
            {working ? 'Finishing…' : '✓ Finish'}
          </button>
        )}
      </div>
      {finishCandidate && !gate.allowed && gate.blockedReason && (
        <div className="rounded bg-amber-50 p-2 text-xs whitespace-pre-wrap text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">{gate.blockedReason}</div>
      )}
      {task.finish_error && <div className="rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{task.finish_error}</div>}
    </div>
  )
}
