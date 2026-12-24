import type { DraftTask, Epic } from '../../shared/epics/types'
import type { Attention } from '../../shared/board/types'
import type { Connection, Row } from '../platform/db/connection'
import type { BoardRepository } from '../board'

export function createEpicsRepository(conn: Connection, deps: { board: Pick<BoardRepository, 'clearEpic' | 'insertDraftTasks'> }) {
  const { all, get, run, tx } = conn
  const toEpic = ({ draft_json, ...e }: Row): Epic => ({
    ...e,
    attention: (e.attention as Attention | null) ?? null,
    worktree_path: (e.worktree_path as string | null) ?? null,
    draft: draft_json ? JSON.parse(draft_json as string) : null
  }) as Epic

  /** The epics of one board, in creation order. The board reads them through this, so board never imports epics. */
  function listEpics(boardId: number): Epic[] {
    return all<Row>('SELECT * FROM epics WHERE board_id = ? ORDER BY id', boardId).map(toEpic)
  }

  return {
    listEpics,
    // epics
    getEpic(id: number): Epic | undefined {
      const r = get<Row>('SELECT * FROM epics WHERE id = ?', id)
      return r && toEpic(r)
    },
    createEpic(boardId: number, title: string, description: string, color: string): number {
      return Number(run('INSERT INTO epics (board_id, title, description, color) VALUES (?, ?, ?, ?)',
        boardId, title, description, color).lastInsertRowid)
    },
    updateEpic(id: number, patch: { title?: string; description?: string; color?: string }) {
      if (patch.title !== undefined) run('UPDATE epics SET title = ? WHERE id = ?', patch.title, id)
      if (patch.description !== undefined) run('UPDATE epics SET description = ? WHERE id = ?', patch.description, id)
      if (patch.color !== undefined) run('UPDATE epics SET color = ? WHERE id = ?', patch.color, id)
    },
    /** Tasks stay on the board, without an epic. */
    deleteEpic: (id: number) => tx(() => {
      deps.board.clearEpic(id)
      run('DELETE FROM epics WHERE id = ?', id)
    }),
    setEpicDraft: (id: number, draft: DraftTask[] | null) =>
      void run('UPDATE epics SET draft_json = ? WHERE id = ?', draft ? JSON.stringify(draft) : null, id),
    setEpicState(id: number, patch: { attention?: Attention | null; worktree_path?: string | null }) {
      if (patch.attention !== undefined) run('UPDATE epics SET attention = ? WHERE id = ?', patch.attention, id)
      if (patch.worktree_path !== undefined) run('UPDATE epics SET worktree_path = ? WHERE id = ?', patch.worktree_path, id)
    },
    /** Approve a breakdown: create its tasks (first column or a chosen workflow's entry, in order) with their dependencies. */
    createTasksFromDraft(epicId: number, draft: DraftTask[], workflowId?: number | null): number[] {
      return tx(() => {
        const epic = get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', epicId)
        if (!epic) throw new Error(`Epic ${epicId} not found`)
        const ids = deps.board.insertDraftTasks(epic.board_id, epicId, draft, workflowId)
        run('UPDATE epics SET draft_json = NULL WHERE id = ?', epicId)
        return ids
      })
    },
  }
}

export type EpicsRepository = ReturnType<typeof createEpicsRepository>
