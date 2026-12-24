import { useState } from 'react'
import type { Board, Task } from '../../../shared/board/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, type Act } from '../app/api'
import { verificationGate } from '../verification/status'
import { canFinishAgain, finishButtonLabel } from './finish-rules'

/** Finishing: deliver per the board (merge / PR / publish / notify), remove the worktree, move to Done. */
export function FinishPanel({ task, board, busy, act, verification }: {
  task: Task; board: Board; busy: boolean; act: Act; verification?: TaskVerification | null
}) {
  const [working, setWorking] = useState(false)
  const gate = verificationGate(board, verification)
  const finish = async () => { setWorking(true); await act(call('finishTask', task.id)); setWorking(false) }
  if (task.status === 'blocked') return (
    <div className="rounded-md border border-amber-300 bg-amber-50/70 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
      This step is environment-blocked. Resume it from the card header; finishing cannot bypass the paused step.
    </div>
  )
  if (!task.branch) return null // never ran: nothing to finish
  return (
    <div className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Finish</span>
        {task.merged_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ merged into {board.base_branch}</span>}
        {task.pr_url && (
          <button className="text-xs text-purple-700 underline dark:text-purple-300" onClick={() => act(call('openPr', task.id))}>{task.pr_url}</button>
        )}
        {task.published_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ pushed to origin/{task.branch}</span>}
        {task.finished_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ finished</span>}
        <div className="flex-1" />
        {canFinishAgain(board, task) && (
          <button className="btn-primary" disabled={busy || working || !gate.allowed}
            title={gate.allowed ? undefined : gate.blockedReason ?? undefined} onClick={finish}>
            {working ? 'Finishing…' : finishButtonLabel(board, task)}
          </button>
        )}
      </div>
      {!gate.allowed && gate.blockedReason && (
        <div className="mt-2 rounded bg-amber-50 p-2 text-xs whitespace-pre-wrap text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">{gate.blockedReason}</div>
      )}
      {task.finish_error && <div className="mt-2 rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{task.finish_error}</div>}
    </div>
  )
}
