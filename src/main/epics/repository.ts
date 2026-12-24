import type { EpicArtifact } from '../../shared/epics/types'
import type { SessionArtifact } from '../execution'
import { createArtifactTurn } from '../execution'
import { type SessionEvent } from '../../shared/execution/types'
import { type EpicDesignVersion, type EpicDesignVersionMeta, type SaveEpicDesignInput } from '../../shared/epics/types'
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

  const addEpicSessionArtifact = (id: number, name: string, content: string) => void run(
    'INSERT INTO epic_session_artifacts (session_id, name, content) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM epic_sessions WHERE id = ?)',
    id, name, content, id)
  const commitEpicSessionArtifacts = (id: number, artifacts: SessionArtifact[]) => {
    for (const { name, content } of artifacts) {
      if (name === 'epic.md' || name === 'tasks.json' || name === 'design.md') addEpicSessionArtifact(id, name, content)
    }
    run(`UPDATE epic_session_artifact_checkpoints
      SET event_id = (SELECT COALESCE(MAX(id), 0) FROM epic_session_events WHERE session_id = ?)
      WHERE session_id = ?`, id, id)
  }
  tx(() => {
    // The transcript is written before artifact reconciliation, so even a force-quit can leave recoverable saves.
    const pending = all<{ session_id: number; event_id: number }>(`
      SELECT c.session_id, c.event_id FROM epic_session_artifact_checkpoints c
      JOIN epic_sessions s ON s.id = c.session_id
      WHERE s.status IN ('running', 'stopped', 'failed') AND EXISTS (
        SELECT 1 FROM epic_session_events e WHERE e.session_id = c.session_id AND e.id > c.event_id
      )`)
    for (const { session_id, event_id } of pending) {
      const artifacts: SessionArtifact[] = []
      let turn = createArtifactTurn()
      for (const { event } of all<{ event: string }>(
        'SELECT event FROM epic_session_events WHERE session_id = ? AND id > ? ORDER BY id', session_id, event_id)) {
        const parsed = JSON.parse(event) as SessionEvent
        if (parsed.kind === 'turn_end') {
          artifacts.push(...turn.artifacts(parsed.response))
          turn = createArtifactTurn()
        } else turn.record(parsed)
      }
      commitEpicSessionArtifacts(session_id, artifacts.concat(turn.artifacts()))
    }
    run("UPDATE epics SET attention = NULL WHERE attention = 'question' AND id IN (SELECT epic_id FROM epic_sessions WHERE status IN ('running', 'question'))")
    run("UPDATE epic_sessions SET status = 'stopped', ended_at = datetime('now') WHERE status IN ('running', 'question')")
  })

  /** The epics of one board, in creation order. The board reads them through this, so board never imports epics. */
  function listEpics(boardId: number): Epic[] {
    return all<Row>('SELECT * FROM epics WHERE board_id = ? ORDER BY id', boardId).map(toEpic)
  }

  return {
    createEpicSession: (epicId: number, mode: 'chat' | 'brainstorm' | 'breakdown', harnessId: string, model: string): number => tx(() => {
      const id = Number(run("INSERT INTO epic_sessions (epic_id, mode, harness_id, model, status) VALUES (?, ?, ?, ?, 'running')", epicId, mode, harnessId, model).lastInsertRowid)
      run('INSERT INTO epic_session_artifact_checkpoints (session_id) VALUES (?)', id)
      return id
    }),
    setEpicSessionStatus: (id: number, status: 'running' | 'question' | 'done' | 'failed' | 'stopped') =>
      void run("UPDATE epic_sessions SET status = ?, ended_at = CASE WHEN ? IN ('done', 'failed', 'stopped') THEN COALESCE(ended_at, datetime('now')) ELSE NULL END WHERE id = ?", status, status, id),
    // A stopping process can still emit output after its epic or board has been deleted.
    addEpicSessionEvent: (id: number, event: SessionEvent) => void run(
      'INSERT INTO epic_session_events (session_id, event) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM epic_sessions WHERE id = ?)',
      id, JSON.stringify(event), id),
    addEpicSessionArtifact,
    commitEpicSessionArtifacts: (id: number, artifacts: SessionArtifact[]) => tx(() => commitEpicSessionArtifacts(id, artifacts)),
    listEpicSessions: (epicId: number) => all<{ id: number; epic_id: number; mode: string; harness_id: string; model: string; status: string; started_at: string; ended_at: string | null; event_count: number }>('SELECT s.*, (SELECT count(*) FROM epic_session_events e WHERE e.session_id = s.id) AS event_count FROM epic_sessions s WHERE s.epic_id = ? ORDER BY s.id DESC', epicId),
    getEpicSession: (id: number) => get<{ id: number; epic_id: number; mode: string; harness_id: string; model: string; status: string; started_at: string; ended_at: string | null }>('SELECT * FROM epic_sessions WHERE id = ?', id),
    epicSessionEvents: (id: number): SessionEvent[] => all<{ event: string }>('SELECT event FROM epic_session_events WHERE session_id = ? ORDER BY id', id).map((e) => JSON.parse(e.event) as SessionEvent),
    epicSessionArtifacts: (id: number) => all<{ id: number; session_id: number; name: string; content: string; created_at: string }>('SELECT id, session_id, name, content, created_at FROM epic_session_artifacts WHERE session_id = ? ORDER BY id', id),

    saveEpicDesign(epicId: number, input: SaveEpicDesignInput): EpicDesignVersion {
      if (!input.content || !input.content.trim()) throw new Error('Design document content cannot be empty')
      return tx(() => {
        const row = get<{ next: number }>('SELECT COALESCE(MAX(version), 0) + 1 AS next FROM epic_design_versions WHERE epic_id = ?', epicId)
        const version = row?.next ?? 1
        const id = Number(run(
          'INSERT INTO epic_design_versions (epic_id, version, content, author, change_note, session_id) VALUES (?, ?, ?, ?, ?, ?)',
          epicId, version, input.content, input.author, input.changeNote ?? '', input.sessionId ?? null
        ).lastInsertRowid)
        return get<EpicDesignVersion>('SELECT * FROM epic_design_versions WHERE id = ?', id)!
      })
    },
    listEpicDesignVersions: (epicId: number): EpicDesignVersionMeta[] =>
      all<EpicDesignVersionMeta>(
        'SELECT version, author, change_note, session_id, created_at FROM epic_design_versions WHERE epic_id = ? ORDER BY version DESC',
        epicId
      ),
    getEpicDesignVersion: (epicId: number, version: number): EpicDesignVersion | null =>
      get<EpicDesignVersion>('SELECT * FROM epic_design_versions WHERE epic_id = ? AND version = ?', epicId, version) ?? null,
    getEpicDesign: (epicId: number): EpicDesignVersion | null =>
      get<EpicDesignVersion>('SELECT * FROM epic_design_versions WHERE epic_id = ? ORDER BY version DESC LIMIT 1', epicId) ?? null,

    // epic artifacts: documents epic sessions (or the user) saved; tickets read them on demand
    saveEpicArtifact(epicId: number, name: string, content: string) {
      run(`INSERT INTO epic_artifacts (epic_id, name, content) VALUES (?, ?, ?)
           ON CONFLICT(epic_id, name) DO UPDATE SET content = excluded.content, updated_at = datetime('now')`, epicId, name, content)
    },
    listEpicArtifacts: (epicId: number) => all<EpicArtifact>('SELECT * FROM epic_artifacts WHERE epic_id = ? ORDER BY name', epicId),
    deleteEpicArtifact: (id: number) => void run('DELETE FROM epic_artifacts WHERE id = ?', id),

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
    /**
     * Approve a breakdown: create its tasks, in order, with their dependencies. A task's own workflow decides where it
     * starts; the others start at the chosen workflow's entry, or the first column. Any invalid choice creates nothing.
     */
    createTasksFromDraft(epicId: number, draft: DraftTask[], workflowId?: number | null, start = true): number[] {
      return tx(() => {
        const epic = get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', epicId)
        if (!epic) throw new Error(`Epic ${epicId} not found`)
        const ids = deps.board.insertDraftTasks(epic.board_id, epicId, draft, workflowId, start)
        run('UPDATE epics SET draft_json = NULL WHERE id = ?', epicId)
        return ids
      })
    },
  }
}

export type EpicsRepository = ReturnType<typeof createEpicsRepository>
