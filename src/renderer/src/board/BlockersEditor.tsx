import type { Task } from '../../../shared/board/types'
import { call, type Act } from '../app/api'

/** Blocked-by chips plus a picker; the task's trigger waits until every blocker succeeded or is in a done column. */
export function Blockers({ task, tasks, act }: { task: Task; tasks: Task[]; act: Act }) {
  const set = (ids: number[]) => act(call('setBlockers', task.id, ids))
  const candidates = tasks.filter((t) => t.id !== task.id && !task.blocked_by.includes(t.id))
  return (
    <div className="min-w-0 flex-1">
      <span className="label">Blocked by</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {task.blocked_by.map((id) => {
          const b = tasks.find((t) => t.id === id)
          if (!b) return null
          return (
            <span key={id} className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${b.resolved ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300' : 'bg-neutral-200 dark:bg-neutral-800'}`}>
              {b.resolved ? '✓' : '🔒'} #{b.number} {b.title}
              <button className="ml-0.5 opacity-60 hover:opacity-100" onClick={() => set(task.blocked_by.filter((x) => x !== id))}>✕</button>
            </span>
          )
        })}
        {candidates.length > 0 && (
          <select className="input max-w-full w-auto text-xs" value="" onChange={(e) => e.target.value && set([...task.blocked_by, Number(e.target.value)])}>
            <option value="">+ Add blocker…</option>
            {candidates.map((t) => <option key={t.id} value={t.id}>#{t.number} {t.title}</option>)}
          </select>
        )}
      </div>
    </div>
  )
}
