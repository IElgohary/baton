import { type TicketChatTrigger } from '../../shared/usage/observations'
import { canonicalTrigger, validateTriggerShape } from '../../shared/board/columns'
import type { DraftTask, Epic } from '../../shared/epics/types'
import type { Attention, BoardData, BoardSummary, Column, SharedColumnRole, Task, TaskStatus, Trigger, Workflow } from '../../shared/board/types'
import type { BoardScriptConfig, BoardVerificationConfig, ColumnScript, ColumnVerification, TaskBlocker } from '../../shared/verification/types'
import { defaultWorkflow } from '../../shared/board/workflows'
import type { Connection, Row } from '../platform/db/connection'
import { TASKS, UNRESOLVED_BLOCKER, normalizeChecks, parseScripts, toBoard, toColumn, toTask, toWorkflow } from './rows'
import { defaultColumns, defaultEntryIndex, defaultTrigger } from './default-columns'
import { assertStatusChange } from './task-status'
import { assertColumnModes } from './column-modes'
import { assertValidRoute, type RouteColumn } from './routes'
import { assertBlockerAllowed } from './dependencies'
import { assertWorkflowOnBoard, workflowForMovedTask, workflowForNewTask } from './workflow-assignment'
import { draftBlockers } from './draft-blockers'

/** One stage of a workflow created in one go: its agent (routes resolved by createWorkflowWithStages) or none. */
export interface WorkflowStageSpec {
  name: string
  role?: 'review' | 'pr-review' | 'build'
  trigger: Omit<Trigger, 'onSuccess' | 'onFailure'> | null
  onSuccess: number | 'done' | null
  onFailure: number | 'done' | null
}

export function createBoardRepository(conn: Connection, deps: { listEpics: (boardId: number) => Epic[] }) {
  const { all, get, run, tx } = conn

  const workflowsOf = (boardId: number) => all<Row>(
    `SELECT w.* FROM workflows w LEFT JOIN columns c ON c.id = w.entry_column_id
     WHERE w.board_id = ? ORDER BY COALESCE(c.position, 2147483647), w.id`, boardId).map(toWorkflow)

  const renumber = (table: 'columns' | 'tasks', ids: number[]) =>
    ids.forEach((id, i) => run(`UPDATE ${table} SET position = ? WHERE id = ?`, i, id))

  /** Take the board's next task number; the counter only moves forward, so a deleted number is never reused. */
  const takeNumber = (boardId: number) => {
    const row = get<{ next_task_number: number }>('SELECT next_task_number FROM boards WHERE id = ?', boardId)
    if (!row) throw new Error(`Board ${boardId} not found`)
    run('UPDATE boards SET next_task_number = ? WHERE id = ?', row.next_task_number + 1, boardId)
    return row.next_task_number
  }

  /** The column's cards in order. Archived cards aren't in the ordering (the board hides them). */
  const taskIds = (columnId: number) =>
    all<{ id: number }>('SELECT id FROM tasks WHERE column_id = ? AND archived_at IS NULL ORDER BY position', columnId).map((r) => r.id)

  const columnIds = (boardId: number) =>
    all<{ id: number }>('SELECT id FROM columns WHERE board_id = ? ORDER BY position', boardId).map((r) => r.id)

  const mustTask = (id: number) => {
    const t = get<Row>(`${TASKS} WHERE t.id = ?`, id)
    if (!t) throw new Error(`Task ${id} not found`)
    return toTask(t)
  }

  /** A board with its columns, tasks and epics, exactly as getBoard returns it. */
  const boardData = (id: number): BoardData => {
    const row = get<Row>('SELECT * FROM boards WHERE id = ?', id)
    if (!row) throw new Error(`Board ${id} not found`)
    return {
      board: toBoard(row),
      columns: all<Row>('SELECT * FROM columns WHERE board_id = ? ORDER BY position', id).map(toColumn),
      tasks: all<Row>(`${TASKS} WHERE t.board_id = ? ORDER BY t.column_id, t.position`, id).map(toTask),
      epics: deps.listEpics(id),
      workflows: workflowsOf(id)
    }
  }

  const mustWorkflow = (id: number) => {
    const row = get<Row>('SELECT * FROM workflows WHERE id = ?', id)
    if (!row) throw new Error(`Workflow ${id} not found`)
    return toWorkflow(row)
  }

  const workflowName = (boardId: number, name: string, exceptId?: number) => {
    const trimmed = name.trim()
    if (!trimmed) throw new Error('A workflow needs a name')
    const clash = all<{ id: number }>('SELECT id FROM workflows WHERE board_id = ? AND lower(name) = lower(?)', boardId, trimmed)
      .find((w) => w.id !== exceptId)
    if (clash) throw new Error(`A workflow named "${trimmed}" already exists on this board`)
    return trimmed
  }

  const workflowEntry = (workflowId: number) => {
    const workflow = mustWorkflow(workflowId)
    const column = get<Row>('SELECT * FROM columns WHERE id = ?', Number(workflow.entry_column_id))
    if (!column) throw new Error(`Workflow ${workflowId} has no entry column`)
    return toColumn(column)
  }

  /** Loads a route's target column for the route rules; undefined when it doesn't exist. */
  const routeTarget = (route: number): RouteColumn | undefined => {
    const row = get<Row>('SELECT board_id, workflow_id FROM columns WHERE id = ?', route)
    return row && { board_id: Number(row.board_id), workflow_id: row.workflow_id == null ? null : Number(row.workflow_id) }
  }

  /** Tasks stay on the board, without an epic. Called when an epic is deleted, inside the epic's transaction. */
  function clearEpic(epicId: number) {
    run('UPDATE tasks SET epic_id = NULL WHERE epic_id = ?', epicId)
  }

  /**
   * Creates an approved breakdown's tasks on a board: the first column with neither an agent nor verification (Backlog),
   * or a chosen workflow's entry stage, in order, with their dependencies. Returns their ids. The caller owns the epic
   * and runs this inside its transaction.
   */
  function insertDraftTasks(boardId: number, epicId: number, draft: DraftTask[], workflowId?: number | null, start = true): number[] {
    const chosen = workflowId ?? null
    if (chosen !== null) assertWorkflowOnBoard(mustWorkflow(chosen), boardId)
    // The first column with neither an agent nor verification (Backlog): a leading ⚡/verification column
    // (Ad-hoc) would start them all at once. A chosen workflow starts in its entry stage instead.
    // Without `start` every task is parked there; its workflow is only remembered.
    const first = chosen !== null && start
      ? workflowEntry(chosen).id
      : get<{ id: number }>('SELECT id FROM columns WHERE board_id = ? AND trigger_json IS NULL AND verify_json IS NULL AND script_json IS NULL AND is_done = 0 ORDER BY position LIMIT 1',
        boardId)?.id ?? columnIds(boardId)[0]
    if (first === undefined) throw new Error('The board has no columns')
    const firstColumn = get<Row>('SELECT workflow_id FROM columns WHERE id = ?', first)
    const owner = workflowForNewTask(chosen ?? undefined,
      { workflow_id: firstColumn?.workflow_id == null ? null : Number(firstColumn.workflow_id) },
      getDefaultWorkflow(boardId)?.id ?? null)
    const onBoard = new Set<unknown>(all<{ id: number }>('SELECT id FROM workflows WHERE board_id = ?', boardId).map((w) => w.id))
    const invalid = draft.filter((t) => t.workflow !== undefined && !onBoard.has(t.workflow))
    if (invalid.length) throw new Error(`These tasks have a workflow this board doesn't have: ${invalid.map((t) => `"${t.title}"`).join(', ')}`)
    const existing = new Map(all<{ number: number; id: number }>('SELECT number, id FROM tasks WHERE epic_id = ?', epicId)
      .map((card) => [card.number, card.id]))
    const existingBlockers = draft.map((task) => [...new Set(task.blockedByCards)].map((number) => {
      const id = existing.get(number)
      if (id === undefined) throw new Error(`Blocker #${number} is no longer in this epic`)
      return id
    }))
    const firstNumber = draft.length ? takeNumber(boardId) : 0
    const ids = draft.map((t, i) => {
      const own = t.workflow === undefined ? null : Number(t.workflow)
      const column = own === null || !start ? first : workflowEntry(own).id
      return Number(run(
      'INSERT INTO tasks (board_id, epic_id, column_id, position, title, description, auto_start, workflow_id, number) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      boardId, epicId, column, taskIds(column).length, t.title, t.description,
      draftBlockers(t.blockedBy, i).length || existingBlockers[i].length ? 1 : 0, own ?? owner, firstNumber + i).lastInsertRowid)
    })
    if (draft.length > 0) run('UPDATE boards SET next_task_number = ? WHERE id = ?', firstNumber + draft.length, boardId)
    draft.forEach((t, i) => {
      for (const id of existingBlockers[i]) run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', ids[i], id)
      for (const b of draftBlockers(t.blockedBy, i)) run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', ids[i], ids[b])
    })
    return ids
  }

  /** After a restart: a running card with a persisted blocker stays paused there; any other running card failed. */
  function recoverTasks() {
    // A running card with a persisted blocker was interrupted during a Resume preflight: stay paused there.
    run("UPDATE tasks SET status = 'blocked', attention = 'blocked' WHERE status = 'running' AND blocker_json IS NOT NULL")
    run("UPDATE tasks SET status = 'failed' WHERE status = 'running' AND blocker_json IS NULL")
  }

  /** Reset on-success/on-failure routes that point at deleted columns to "stay". */
  function clearDanglingRoutes() {
    const exists = new Set(all<{ id: number }>('SELECT id FROM columns').map((r) => r.id))
    const fixRoute = (route: number | null | undefined) => (route && exists.has(route) ? route : null)
    for (const c of all<{ id: number; trigger_json: string | null; verify_json: string | null; script_json: string | null }>('SELECT id, trigger_json, verify_json, script_json FROM columns WHERE trigger_json IS NOT NULL OR verify_json IS NOT NULL OR script_json IS NOT NULL')) {
      if (c.trigger_json) {
        const t = JSON.parse(c.trigger_json) as Trigger
        const fixed = { ...t, onSuccess: fixRoute(t.onSuccess), onFailure: fixRoute(t.onFailure) }
        if (fixed.onSuccess !== t.onSuccess || fixed.onFailure !== t.onFailure)
          run('UPDATE columns SET trigger_json = ? WHERE id = ?', JSON.stringify(fixed), c.id)
      }
      if (c.script_json || c.verify_json) {
        const v = JSON.parse(String(c.script_json ?? c.verify_json)) as ColumnScript
        const fixed = { ...v, onSuccess: fixRoute(v.onSuccess), onFailure: fixRoute(v.onFailure) }
        if (fixed.onSuccess !== v.onSuccess || fixed.onFailure !== v.onFailure) {
          const alias = { onSuccess: fixed.onSuccess, onFailure: fixed.onFailure }
          run('UPDATE columns SET script_json = ?, verify_json = ? WHERE id = ?', JSON.stringify(fixed), JSON.stringify(alias), c.id)
        }
      }
    }
  }

  function getScriptConfig(boardId: number): BoardScriptConfig {
    const row = get<{ verification_required: number; scripts_required: number; scripts_json: string; verification_checks_json: string }>(
      'SELECT verification_required, scripts_required, scripts_json, verification_checks_json FROM boards WHERE id = ?', boardId)
    return {
      scripts_required: Number(row?.scripts_required ?? row?.verification_required ?? 0) ? 1 : 0,
      scripts: parseScripts(row?.scripts_json, row?.verification_checks_json)
    }
  }

  function setScriptConfig(boardId: number, config: BoardScriptConfig) {
    tx(() => {
      if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
      const required = config.scripts_required ? 1 : 0
      const scripts = normalizeChecks(config.scripts)
      run('UPDATE boards SET scripts_required = ?, verification_required = ?, scripts_json = ?, verification_checks_json = ? WHERE id = ?',
        required, required, JSON.stringify(scripts), JSON.stringify(scripts), boardId)
    })
  }

  function getDefaultWorkflow(boardId: number): Workflow | undefined {
    return defaultWorkflow(workflowsOf(boardId), all<Row>('SELECT id, position FROM columns WHERE board_id = ?', boardId).map((c) => ({ id: Number(c.id), position: Number(c.position) })))
  }

  // columns
  function getColumn(id: number): Column | undefined {
    const r = get<Row>('SELECT * FROM columns WHERE id = ?', id)
    return r && toColumn(r)
  }

  clearDanglingRoutes() // DBs from builds that left them behind
  function archiveDoneIds(columnId: number): number[] {
    return tx(() => {
      const col = get<{ is_done: number }>('SELECT is_done FROM columns WHERE id = ?', columnId)
      if (!col?.is_done) throw new Error('Only a done column can be archived')
      const ids = all<{ id: number }>(`UPDATE tasks SET archived_at = datetime('now'), attention = NULL
        WHERE column_id = ? AND archived_at IS NULL AND status NOT IN ('queued', 'running', 'waiting', 'blocked')
        RETURNING id`, columnId).map((row) => row.id)
      renumber('tasks', taskIds(columnId))
      return ids
    })
  }

  return {
    getScriptConfig,
    setScriptConfig,
    getDefaultWorkflow,
    getColumn,
    clearEpic,
    insertDraftTasks,
    recoverTasks,
    // boards
    listBoards: (): BoardSummary[] => all<Row>(`SELECT b.*,
      (SELECT count(*) FROM tasks t WHERE t.board_id = b.id AND t.attention IS NOT NULL AND t.archived_at IS NULL) +
      (SELECT count(*) FROM epics e WHERE e.board_id = b.id AND e.attention IS NOT NULL) AS attention,
      (SELECT count(*) FROM tasks t WHERE t.board_id = b.id AND t.attention = 'question' AND t.archived_at IS NULL) +
      (SELECT count(*) FROM epics e WHERE e.board_id = b.id AND e.attention = 'question') AS questions
      FROM boards b ORDER BY b.id`).map((r) => toBoard(r) as BoardSummary),
    createBoard(name: string, repoPath: string, baseBranch: string, defaultHarness: string): number {
      return tx(() => {
        // finish_mode is no longer read; 'notify' keeps an older Baton opening this database from merging or pushing.
        const id = Number(run("INSERT INTO boards (name, repo_path, base_branch, finish_mode) VALUES (?, ?, ?, 'notify')",
          name, repoPath, baseBranch).lastInsertRowid)
        const cols = defaultColumns(defaultHarness)
        const ids = cols.map((c, i) => Number(run('INSERT INTO columns (board_id, name, position, is_done, finish_on_enter, shared_role, review_role, build_role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          id, c.name, i, c.is_done ?? 0, c.is_done ?? 0, c.shared_role ?? null, c.review_role ?? null, c.build_role ?? null).lastInsertRowid))
        // One default workflow owns every non-shared stage; its entry is Plan (or the first exclusive column).
        const entry = ids[defaultEntryIndex(cols)]
        const workflowId = Number(run('INSERT INTO workflows (board_id, name, entry_column_id) VALUES (?, ?, ?)',
          id, 'Default', entry).lastInsertRowid)
        cols.forEach((c, i) => {
          if (!c.shared_role) run('UPDATE columns SET workflow_id = ? WHERE id = ?', workflowId, ids[i])
        })
        // Chain the pipeline: on success, each ⚡ column moves the card to the next column (… → Review → Done); a failed Review goes back to Build.
        cols.forEach((_c, i) => {
          const trigger = defaultTrigger(cols, ids, i)
          if (trigger) run('UPDATE columns SET trigger_json = ? WHERE id = ?', JSON.stringify(trigger), ids[i])
        })
        return id
      })
    },
    renameBoard: (id: number, name: string) => void run('UPDATE boards SET name = ? WHERE id = ?', name, id),
    updateBoardBase: (id: number, branch: string) => void run('UPDATE boards SET base_branch = ? WHERE id = ?', branch, id),
    getVerificationConfig(boardId: number): BoardVerificationConfig {
      const config = getScriptConfig(boardId)
      return { verification_required: config.scripts_required, verification_checks: config.scripts }
    },
    setVerificationConfig(boardId: number, config: BoardVerificationConfig) {
      setScriptConfig(boardId, {
        scripts_required: config.verification_required,
        scripts: config.verification_checks
      })
    },
    deleteBoard: (id: number) => tx(() => {
      run('DELETE FROM tasks WHERE board_id = ?', id) // tasks reference columns; delete them first
      run('DELETE FROM boards WHERE id = ?', id)
    }),

    // workflows
    listWorkflows: (boardId: number): Workflow[] => workflowsOf(boardId),
    getWorkflow(id: number): Workflow | undefined {
      const row = get<Row>('SELECT * FROM workflows WHERE id = ?', id)
      return row && toWorkflow(row)
    },
    workflowEntryColumn: (workflowId: number): Column | undefined => {
      const workflow = get<Row>('SELECT * FROM workflows WHERE id = ?', workflowId)
      if (!workflow) return undefined
      const column = get<Row>('SELECT * FROM columns WHERE id = ?', Number(workflow.entry_column_id))
      return column && toColumn(column)
    },
    /** Create a workflow and its first exclusive stage atomically. */
    createWorkflow(boardId: number, name: string, entryColumnName: string): Workflow {
      return tx(() => {
        if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
        const cleanName = workflowName(boardId, name)
        const entryName = entryColumnName.trim() || cleanName
        const pos = columnIds(boardId).length
        const entryId = Number(run('INSERT INTO columns (board_id, name, position) VALUES (?, ?, ?)', boardId, entryName, pos).lastInsertRowid)
        const id = Number(run('INSERT INTO workflows (board_id, name, entry_column_id) VALUES (?, ?, ?)', boardId, cleanName, entryId).lastInsertRowid)
        run('UPDATE columns SET workflow_id = ?, shared_role = NULL WHERE id = ?', id, entryId)
        return mustWorkflow(id)
      })
    },
    /**
     * Create a workflow with all of its stages and their routes atomically (from a template). Stages go in order after
     * the board's existing columns; the first is the entry. Routes are stage indexes, 'done' (the shared Done column)
     * or null.
     */
    createWorkflowWithStages(boardId: number, name: string, stages: WorkflowStageSpec[]): Workflow {
      return tx(() => {
        if (!get('SELECT 1 FROM boards WHERE id = ?', boardId)) throw new Error(`Board ${boardId} not found`)
        if (!stages.length) throw new Error('A workflow needs at least one stage')
        const cleanName = workflowName(boardId, name)
        const done = get<{ id: number }>("SELECT id FROM columns WHERE board_id = ? AND shared_role = 'done'", boardId)?.id ?? null
        const pos = columnIds(boardId).length
        const ids = stages.map((st, i) => Number(run('INSERT INTO columns (board_id, name, position) VALUES (?, ?, ?)',
          boardId, st.name.trim() || `Stage ${i + 1}`, pos + i).lastInsertRowid))
        const id = Number(run('INSERT INTO workflows (board_id, name, entry_column_id) VALUES (?, ?, ?)', boardId, cleanName, ids[0]).lastInsertRowid)
        const route = (r: number | 'done' | null) => {
          if (r === null) return null
          if (r === 'done') {
            if (done === null) throw new Error('The board has no shared Done column')
            return done
          }
          if (!Number.isInteger(r) || ids[r] === undefined) throw new Error(`Invalid stage route ${String(r)}`)
          return ids[r]
        }
        stages.forEach((st, i) => {
          const trigger = st.trigger ? canonicalTrigger(validateTriggerShape({ ...st.trigger, onSuccess: route(st.onSuccess), onFailure: route(st.onFailure) })) : null
          const buildRole = st.role === 'build' ? 'build' : null
          run('UPDATE columns SET workflow_id = ?, shared_role = NULL, review_role = ?, build_role = ?, trigger_json = ? WHERE id = ?',
            id, st.role === 'build' ? null : st.role ?? null, buildRole, trigger && JSON.stringify(trigger), ids[i])
        })
        return mustWorkflow(id)
      })
    },
    updateWorkflow(id: number, patch: { name?: string; entry_column_id?: number }) {
      const workflow = mustWorkflow(id)
      const name = patch.name !== undefined ? workflowName(workflow.board_id, patch.name, id) : workflow.name
      let entry = workflow.entry_column_id
      if (patch.entry_column_id !== undefined) {
        const column = get<Row>('SELECT * FROM columns WHERE id = ?', patch.entry_column_id)
        if (!column || Number(column.board_id) !== workflow.board_id) throw new Error('The entry column is not on this board')
        if (column.workflow_id == null || Number(column.workflow_id) !== id) throw new Error('The entry column must belong to this workflow')
        entry = patch.entry_column_id
      }
      run('UPDATE workflows SET name = ?, entry_column_id = ? WHERE id = ?', name, entry, id)
    },
    /** Refuse to orphan columns or cards: move/delete them first. */
    deleteWorkflow(id: number) {
      const workflow = mustWorkflow(id)
      if (get('SELECT 1 FROM columns WHERE workflow_id = ?', id)) throw new Error('Move or delete this workflow\'s columns first')
      if (get('SELECT 1 FROM tasks WHERE workflow_id = ?', id)) throw new Error('Move or delete this workflow\'s cards first')
      run('DELETE FROM workflows WHERE id = ?', id)
      return workflow
    },
    assignTaskWorkflow(taskId: number, workflowId: number | null) {
      const task = mustTask(taskId)
      if (workflowId !== null) {
        const workflow = mustWorkflow(workflowId)
        if (workflow.board_id !== task.board_id) throw new Error('Workflow is on another board')
      }
      run('UPDATE tasks SET workflow_id = ? WHERE id = ?', workflowId, taskId)
    },

    /** A new stage belongs to `workflowId`, or to the board's default workflow when omitted. */
    addColumn(boardId: number, name: string, workflowId?: number | null): number {
      let owner = workflowId
      if (owner === undefined) owner = getDefaultWorkflow(boardId)?.id ?? null
      if (owner !== null) {
        const workflow = mustWorkflow(owner)
        if (workflow.board_id !== boardId) throw new Error('Workflow is not on this board')
      }
      const pos = columnIds(boardId).length
      return Number(run('INSERT INTO columns (board_id, name, position, workflow_id) VALUES (?, ?, ?, ?)', boardId, name, pos, owner ?? null).lastInsertRowid)
    },
    /** Copy a stage (and its execution mode/routes) into the same lane, just after it. */
    duplicateColumn(id: number): number {
      const source = getColumn(id)
      if (!source) throw new Error(`Column ${id} not found`)
      return tx(() => {
        const ids = columnIds(source.board_id)
        const index = ids.indexOf(id)
        const script = source.script ?? source.verify
        const newId = Number(run(`INSERT INTO columns (board_id, name, position, is_done, finish_on_enter, trigger_json, verify_json, script_json, workflow_id, shared_role, review_role, build_role)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, source.board_id, `${source.name} copy`, ids.length, source.is_done, source.finish_on_enter,
          source.trigger ? JSON.stringify(source.trigger) : null,
          script ? JSON.stringify({ onSuccess: script.onSuccess, onFailure: script.onFailure }) : null,
          script ? JSON.stringify(script) : null,
          source.workflow_id ?? null, null, source.review_role ?? null, source.build_role ?? null).lastInsertRowid)
        ids.splice(index + 1, 0, newId)
        renumber('columns', ids)
        return newId
      })
    },
    updateColumn(id: number, patch: {
      name?: string; is_done?: number; finish_on_enter?: number; trigger?: Trigger | null
      script?: ColumnScript | null; verify?: ColumnVerification | null; review_role?: Column['review_role']; build_role?: Column['build_role']
    }) {
      const raw = get<Row>('SELECT * FROM columns WHERE id = ?', id)
      if (!raw) throw new Error(`Column ${id} not found`)
      const current = toColumn(raw)
      // Validate the final state, not the individual writes: a mode switch is atomic even when the patch sets both.
      const trigger = patch.trigger !== undefined ? patch.trigger : current.trigger
      if (trigger) validateTriggerShape(trigger) // never persist a full-auto fan-out, even from an internal caller
      const script = patch.script !== undefined
        ? patch.script
        : patch.verify !== undefined
          ? (patch.verify ? { ...patch.verify } : null)
          : current.script
      const finishOnEnter = patch.finish_on_enter !== undefined ? (patch.finish_on_enter ? 1 : 0) : current.finish_on_enter
      assertColumnModes(trigger ?? null, script ?? null, !!finishOnEnter)
      const checkRoute = (route: number | null, kind: string) =>
        assertValidRoute(current, route, route === null ? undefined : routeTarget(route), kind)
      if (trigger) {
        checkRoute(trigger.onSuccess, 'Agent')
        checkRoute(trigger.onFailure, 'Agent')
      }
      if (script) {
        checkRoute(script.onSuccess, 'Script')
        checkRoute(script.onFailure, 'Script')
      }
      if (patch.name !== undefined) run('UPDATE columns SET name = ? WHERE id = ?', patch.name, id)
      if (patch.review_role !== undefined) run('UPDATE columns SET review_role = ? WHERE id = ?', patch.review_role, id)
      if (patch.build_role !== undefined) run('UPDATE columns SET build_role = ? WHERE id = ?', patch.build_role, id)
      if (patch.is_done !== undefined) run('UPDATE columns SET is_done = ? WHERE id = ?', patch.is_done ? 1 : 0, id)
      if (patch.finish_on_enter !== undefined) run('UPDATE columns SET finish_on_enter = ? WHERE id = ?', patch.finish_on_enter ? 1 : 0, id)
      if (patch.trigger !== undefined)
        run('UPDATE columns SET trigger_json = ? WHERE id = ?', patch.trigger ? JSON.stringify(canonicalTrigger(patch.trigger)) : null, id)
      if (patch.script !== undefined || patch.verify !== undefined) {
        const alias = script ? { onSuccess: script.onSuccess, onFailure: script.onFailure } : null
        run('UPDATE columns SET script_json = ?, verify_json = ? WHERE id = ?',
          script ? JSON.stringify(script) : null, alias ? JSON.stringify(alias) : null, id)
      }
    },
    deleteColumn(id: number) {
      tx(() => {
        const col = get<Row>('SELECT * FROM columns WHERE id = ?', id)
        if (get('SELECT 1 FROM tasks WHERE column_id = ?', id)) throw new Error('Move or delete the tasks in this column first (archived ones too)')
        if (col?.shared_role) throw new Error('Backlog and Done are shared by every workflow and cannot be deleted')
        run('DELETE FROM columns WHERE id = ?', id)
        if (col) {
          const boardId = Number(col.board_id)
          renumber('columns', columnIds(boardId))
          const workflow = col.workflow_id == null ? undefined : get<Row>('SELECT * FROM workflows WHERE id = ?', Number(col.workflow_id))
          if (workflow && Number(workflow.entry_column_id) === id) {
            const next = get<Row>('SELECT id FROM columns WHERE workflow_id = ? ORDER BY position, id LIMIT 1', Number(col.workflow_id))
            if (next) run('UPDATE workflows SET entry_column_id = ? WHERE id = ?', Number(next.id), Number(col.workflow_id))
            else {
              // Cards in other columns keep their placement and history. Cancel auto-start for the deleted workflow.
              run('UPDATE tasks SET workflow_id = NULL, auto_start = 0 WHERE workflow_id = ?', Number(workflow.id))
              run('DELETE FROM workflows WHERE id = ?', Number(workflow.id))
            }
          }
        }
        clearDanglingRoutes() // other columns may route to the deleted one
      })
    },
    moveColumn(id: number, toIndex: number) {
      tx(() => {
        const col = get<{ board_id: number }>('SELECT board_id FROM columns WHERE id = ?', id)
        if (!col) throw new Error(`Column ${id} not found`)
        const ids = columnIds(col.board_id).filter((x) => x !== id)
        ids.splice(Math.max(0, Math.min(toIndex, ids.length)), 0, id)
        renumber('columns', ids)
      })
    },

    // tasks
    getTask: mustTask,
    /** The card adding a workflow's AGENTS.md section; the workflow's new cards wait for it. */
    setGuidance: (workflowId: number, taskId: number) => void run('UPDATE workflows SET guidance_task_id = ? WHERE id = ?', taskId, workflowId),
    isGuidance: (taskId: number) => Boolean(get('SELECT 1 FROM workflows WHERE guidance_task_id = ?', taskId)),
    /** Make a card that hasn't run yet wait for (and branch off) its workflow's AGENTS.md card, once that one started. */
    waitForGuidance(taskId: number) {
      run(`INSERT OR IGNORE INTO task_deps (task_id, blocked_by_id)
        SELECT t.id, g.id FROM tasks t JOIN workflows w ON w.id = t.workflow_id JOIN tasks g ON g.id = w.guidance_task_id
        WHERE t.id = ? AND t.id != g.id AND t.uses_epic_context = 0 AND g.status NOT IN ('idle', 'failed')
          AND NOT EXISTS (SELECT 1 FROM runs WHERE task_id = t.id)
          AND NOT EXISTS (SELECT 1 FROM task_deps WHERE task_id = g.id)`, taskId)
    },
    /** Guidance is a help, not a requirement: when its card fails, stop holding up the cards that wait for it. */
    releaseFailedGuidance(): { title: string; waiting: number }[] {
      const failed = all<{ id: number; title: string; waiting: number }>(`SELECT g.id, g.title, count(*) AS waiting FROM tasks g
        JOIN task_deps d ON d.blocked_by_id = g.id
        WHERE g.status = 'failed' AND g.id IN (SELECT guidance_task_id FROM workflows) GROUP BY g.id`)
      for (const g of failed) run('DELETE FROM task_deps WHERE blocked_by_id = ?', g.id)
      return failed
    },
    createTask(
      boardId: number, columnId: number, title: string, description = '', workflowId?: number | null, epicContextId?: number,
      blockerIds: number[] = []
    ): number {
      const column = get<Row>('SELECT * FROM columns WHERE id = ?', columnId)
      if (!column || Number(column.board_id) !== boardId) throw new Error('Column is not on this board')
      if (epicContextId !== undefined && get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', epicContextId)?.board_id !== boardId) {
        throw new Error('Epic is not on this board')
      }
      const owner = workflowForNewTask(workflowId,
        { workflow_id: column.workflow_id == null ? null : Number(column.workflow_id) },
        getDefaultWorkflow(boardId)?.id ?? null)
      if (owner !== null) assertWorkflowOnBoard(mustWorkflow(owner), boardId)
      return tx(() => {
        const number = takeNumber(boardId)
        const id = Number(run(`INSERT INTO tasks (
          board_id, column_id, position, title, description, workflow_id, number, epic_id, uses_epic_context
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        boardId, columnId, taskIds(columnId).length, title, description, owner, number, epicContextId ?? null,
        Number(epicContextId !== undefined)).lastInsertRowid)
        for (const blocker of new Set(blockerIds)) {
          if (blocker === id || mustTask(blocker).board_id !== boardId) throw new Error('Invalid blocker for this card')
          run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', id, blocker)
        }
        return id
      })
    },
    updateTask(id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null; effort?: string | null; temperature?: number | null; branch?: string }) {
      if (patch.title !== undefined) run('UPDATE tasks SET title = ? WHERE id = ?', patch.title, id)
      if (patch.description !== undefined) run('UPDATE tasks SET description = ? WHERE id = ?', patch.description, id)
      if (patch.branch !== undefined) run('UPDATE tasks SET branch = ? WHERE id = ?', patch.branch, id)
      if (patch.harness !== undefined) run('UPDATE tasks SET harness = ? WHERE id = ?', patch.harness, id)
      if (patch.model !== undefined) run('UPDATE tasks SET model = ? WHERE id = ?', patch.model, id)
      if (patch.effort !== undefined) run('UPDATE tasks SET effort = ? WHERE id = ?', patch.effort || null, id)
      if (patch.temperature !== undefined) run('UPDATE tasks SET temperature = ? WHERE id = ?', patch.temperature, id)
      if (patch.epic_id !== undefined) {
        if (patch.epic_id !== null && get<{ board_id: number }>('SELECT board_id FROM epics WHERE id = ?', patch.epic_id)?.board_id !== mustTask(id).board_id)
          throw new Error('Epic is not on this board')
        run('UPDATE tasks SET epic_id = ? WHERE id = ?', patch.epic_id, id)
      }
    },

    // dependencies
    /** Replace a task's blockers. Refuses other boards and cycles. */
    setBlockers(taskId: number, ids: number[]) {
      const t = mustTask(taskId)
      const unique = [...new Set(ids)]
      // Every dependency edge, loaded once: the checks only read, so no write can change them mid-way.
      const blockersOf = new Map<number, number[]>()
      for (const r of all<{ task_id: number; blocked_by_id: number }>('SELECT task_id, blocked_by_id FROM task_deps')) {
        blockersOf.set(r.task_id, [...(blockersOf.get(r.task_id) ?? []), r.blocked_by_id])
      }
      for (const b of unique) assertBlockerAllowed(t, mustTask(b), blockersOf)
      tx(() => {
        run('DELETE FROM task_deps WHERE task_id = ?', taskId)
        for (const b of unique) run('INSERT INTO task_deps (task_id, blocked_by_id) VALUES (?, ?)', taskId, b)
        run('UPDATE tasks SET auto_start = ? WHERE id = ?', unique.length ? 1 : 0, taskId) // a blocked task starts when unblocked
      })
    },
    /** True while any blocker is unresolved. */
    isBlocked: (taskId: number) => !!get(`SELECT 1 FROM tasks t WHERE t.id = ? AND EXISTS (${UNRESOLVED_BLOCKER})`, taskId),
    /**
     * Auto-start tasks ready to go: no unresolved blocker, parked in a column with neither an agent nor
     * verification (not a done column), and not already queued/running/waiting.
     */
    readyToAdvance: () => all<{ id: number }>(
      `SELECT t.id FROM tasks t JOIN columns c ON c.id = t.column_id
       WHERE t.auto_start = 1 AND c.trigger_json IS NULL AND c.verify_json IS NULL AND c.script_json IS NULL AND c.is_done = 0 AND t.status NOT IN ('queued', 'running', 'waiting', 'blocked')
         AND NOT EXISTS (${UNRESOLVED_BLOCKER})
       ORDER BY t.id`).map((r) => r.id),
    /**
     * First column to the right of `position` that has a runnable stage (an agent trigger or verification).
     * With a workflow, only that lane's stages (and shared columns) are considered: never another lane.
     */
    nextTriggerColumn(boardId: number, position: number, workflowId?: number | null): Column | undefined {
      const r = workflowId == null
        ? get<Row>('SELECT * FROM columns WHERE board_id = ? AND position > ? AND (trigger_json IS NOT NULL OR verify_json IS NOT NULL OR script_json IS NOT NULL) ORDER BY position LIMIT 1',
          boardId, position)
        : get<Row>(`SELECT * FROM columns WHERE board_id = ? AND position > ? AND (workflow_id = ? OR shared_role IS NOT NULL)
            AND (trigger_json IS NOT NULL OR verify_json IS NOT NULL OR script_json IS NOT NULL) ORDER BY position LIMIT 1`, boardId, position, workflowId)
      return r && toColumn(r)
    },

    // Internal fields, written by the runner and the finisher.
    /** Change a task's status; throws on a change the lifecycle doesn't allow (a bug). */
    setStatus(id: number, to: TaskStatus) {
      assertStatusChange(id, mustTask(id).status, to)
      run('UPDATE tasks SET status = ? WHERE id = ?', to, id)
    },
    setTaskState(id: number, patch: {
      branch?: string; worktree_path?: string | null
      merge_base?: string | null; epic_base_sha?: string | null; pr_url?: string | null; pr_number?: number | null; finish_error?: string | null
      finished_at?: string | null
      auto_start?: number; attention?: Attention | null; failure_bounces?: number; blocker?: TaskBlocker | null
    }) {
      for (const [k, v] of Object.entries(patch)) {
        const column = k === 'blocker' ? 'blocker_json' : k
        run(`UPDATE tasks SET ${column} = ? WHERE id = ?`, k === 'blocker' && v !== null ? JSON.stringify(v) : v as string | number | null, id)
      }
    },
    findTaskByPr(boardId: number, prNumber: number): Task | undefined {
      const row = get<{ id: number }>('SELECT * FROM tasks WHERE board_id = ? AND pr_number = ? LIMIT 1', boardId, prNumber)
      return row ? mustTask(row.id) : undefined
    },
    /** The card already working on `branch`, if any (a PR can exist before the card recorded its number). */
    findTaskByBranch(boardId: number, branch: string): Task | undefined {
      if (!branch) return undefined
      const row = get<{ id: number }>('SELECT * FROM tasks WHERE board_id = ? AND branch = ? LIMIT 1', boardId, branch)
      return row ? mustTask(row.id) : undefined
    },
    deleteTask(id: number) {
      tx(() => {
        const t = mustTask(id)
        run('DELETE FROM tasks WHERE id = ?', id)
        renumber('tasks', taskIds(t.column_id))
      })
    },
    /** Move a task to `columnId` at `index`; returns the column it came from. Updates its workflow atomically. */
    moveTask(id: number, columnId: number, index: number, workflowId?: number | null): number {
      return tx(() => {
        const t = mustTask(id)
        const targetRow = get<Row>('SELECT * FROM columns WHERE id = ?', columnId)
        if (!targetRow || Number(targetRow.board_id) !== t.board_id) throw new Error('Target column is not on this board')
        const target = toColumn(targetRow)
        const source = get<Row>('SELECT * FROM columns WHERE id = ?', t.column_id)
        const sourceRole = source ? (source.shared_role as SharedColumnRole | null) : null
        // An explicitly requested workflow must exist on this board; a derived one is trusted, as it always was.
        if (workflowId !== undefined && workflowId !== null) assertWorkflowOnBoard(mustWorkflow(workflowId), t.board_id)
        const owner = workflowForMovedTask({
          requested: workflowId,
          task: { workflow_id: t.workflow_id },
          sourceSharedRole: sourceRole,
          target: { workflow_id: target.workflow_id },
          defaultWorkflowId: getDefaultWorkflow(t.board_id)?.id ?? null
        })
        if (t.column_id !== columnId) renumber('tasks', taskIds(t.column_id).filter((x) => x !== id))
        const ids = taskIds(columnId).filter((x) => x !== id)
        ids.splice(Math.max(0, Math.min(index, ids.length)), 0, id)
        run('UPDATE tasks SET column_id = ?, workflow_id = ?, archived_at = NULL WHERE id = ?', columnId, owner, id) // moving restores an archived card
        renumber('tasks', ids)
        return t.column_id
      })
    },

    /** Archive a done column's cards (not ones with a session queued, running or waiting). Returns how many. */
    archiveDone(columnId: number): number {
      return archiveDoneIds(columnId).length
    },

    archiveDoneIds,

    // queue: tasks with status 'queued', first in first out
    /** Queue work and preserve its usage attribution alongside attachment and correction state. */
    enqueue(taskId: number, resume: boolean, message: string | null = null, attachmentIds: number[] = [], correction = false, trigger: TicketChatTrigger | null = null) {
      mustTask(taskId)
      run(`UPDATE tasks SET status = 'queued', attention = NULL, queued_at = (SELECT COALESCE(MAX(queued_at), 0) + 1 FROM tasks),
           queued_resume = ?, queued_message = ?, queued_attachments_json = ?, queued_correction = ?, queued_trigger = ? WHERE id = ?`,
        resume ? 1 : 0, message, attachmentIds.length ? JSON.stringify(attachmentIds) : null, correction ? 1 : 0, trigger, taskId)
    },
    queued: () => all<{ id: number; queued_resume: number; queued_message: string | null; queued_attachments_json: string | null; queued_correction: number; queued_trigger: TicketChatTrigger | null }>(
      "SELECT id, queued_resume, queued_message, queued_attachments_json, queued_correction, queued_trigger FROM tasks WHERE status = 'queued' ORDER BY queued_at, id"
    ).map((r) => ({
      taskId: r.id,
      resume: r.queued_resume === 1,
      message: r.queued_message ?? undefined,
      ...(r.queued_trigger ? { trigger: r.queued_trigger } : {}),
      ...(r.queued_correction ? { correction: true } : {}),
      ...(r.queued_attachments_json ? { attachmentIds: JSON.parse(r.queued_attachments_json) as number[] } : {})
    })),
    /** Stop waiting queued work for good: back to idle and drop the cancelled intent (answer/correction). */
    cancelQueued(taskId: number) {
      mustTask(taskId)
      run(`UPDATE tasks SET status = 'idle', queued_at = NULL, queued_resume = 0, queued_message = NULL, queued_correction = 0, queued_attachments_json = NULL, queued_trigger = NULL
           WHERE id = ? AND status = 'queued'`, taskId)
    },

    /**
     * Full-text trigram search across tasks (title + description), folded run conversations, saved artifacts, and epics.
     * Groups session and artifact hits under their parent ticket and orders groups by tiered best-hit relevance.
     */
    getBoard: (id: number) => boardData(id),
    /**
     * The unified Overview: attention rows, running/queued cards and in_progress (or live-session) epics from every
     * board, each in exactly one section, plus the board data needed to derive epic status and progress.
     * `epicBreakdown` reports an epic's in-memory session (kept in memory, so the caller supplies it).
     */
  }
}

export type BoardRepository = ReturnType<typeof createBoardRepository>
