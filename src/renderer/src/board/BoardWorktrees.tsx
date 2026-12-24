import { useEffect, useState } from 'react'
import type { BoardWorktree } from '../../../shared/board/types'
import { call, type Act } from '../app/api'

/**
 * The board's worktree folders and whose each is. A card keeps one until it is finished, archived or deleted;
 * each folder can be removed here, and so can the ones of the finished and archived cards and epics at once.
 */
export function BoardWorktrees({ boardId, act }: { boardId: number; act: Act }) {
  const [list, setList] = useState<BoardWorktree[] | null>(null)
  const [purged, setPurged] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = () => act(call('listWorktrees', boardId)).then((v) => v && setList(v))
  useEffect(() => { load() }, [boardId]) // eslint-disable-line react-hooks/exhaustive-deps

  /** Remove one worktree: a card's, an epic's, or a folder nothing uses. */
  const remove = async (w: BoardWorktree) => {
    if (w.taskId) await act(call('removeWorktree', w.taskId))
    else if (w.epicId) await act(call('removeEpicWorktree', w.epicId))
    else await act(call('removeUnusedWorktree', boardId, w.path))
    await load()
  }
  /** Delete the worktrees of the board's finished and archived cards and epics. */
  const purge = async () => {
    setBusy(true)
    const n = await act(call('purgeWorktrees', boardId))
    setPurged(n === undefined ? null : n ? `Deleted ${n} worktree${n === 1 ? '' : 's'}.` : 'Nothing to delete.')
    setBusy(false)
    await load()
  }

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 font-semibold">Worktrees</h3>
        <button type="button" className="btn shrink-0" disabled={busy} onClick={purge}>{busy ? 'Purging…' : 'Purge finished'}</button>
      </div>
      <p className="text-xs text-neutral-500">
        A card keeps its worktree until it is finished, archived or deleted. Removing a folder stops whatever runs
        from it and deletes it, uncommitted changes included; a card's branch and commits are kept.
      </p>
      {purged && <p className="text-xs text-neutral-500">{purged}</p>}
      {list?.length === 0 && <p className="text-sm text-neutral-500">None.</p>}
      {list && <WorktreeRows list={list} onRemove={remove} />}
    </section>
  )
}

/** The worktree folders: whose each is, and a button to delete it (a session's checkout stays). */
export function WorktreeRows({ list, onRemove }: { list: BoardWorktree[]; onRemove: (w: BoardWorktree) => void }) {
  return (
    <>
      {list.map((w) => (
        <div key={w.path} className="flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1">
            <span className="block truncate">{w.taskId ? `#${w.taskId} ${w.title}` : w.epicId ? `Epic: ${w.title}` : w.session ? 'Session in progress' : 'Not used by any card'}</span>
            <code className="block truncate text-xs text-neutral-500" title={w.path}>{w.path}</code>
          </span>
          {!w.session && (
            <button type="button" className="btn shrink-0" onClick={() => onRemove(w)}>Remove</button>
          )}
        </div>
      ))}
    </>
  )
}
