import { isEffort } from '../../shared/harnesses/effort'
import { isTemperature } from '../../shared/harnesses/temperature'
import { basename } from 'node:path'
import { canonicalTrigger, validateTriggerShape } from '../../shared/board/columns'
import type { Column, Trigger, Workflow } from '../../shared/board/types'
import type { Epic } from '../../shared/epics/types'
import type { BoardScript, ColumnScript, ColumnVerification } from '../../shared/verification/types'
import type { Git } from '../platform/git'
import { MAX_TEXT, arrayOf, flag, id, index, nullable, obj, opt, oneOf, patch, shape, str, type Check } from '../platform/ipc-checks'
import type { BoardRepository } from './repository'

/**
 * What the board needs from the rest of the app. app/api.ts supplies these when it builds the board API. Most are lazy
 * wrappers, so a board method never reaches for another domain at construction time. The two script validators are
 * passed directly, because board may not import verification.
 */
export interface BoardPorts {
  archiveBrowser(id: number): Promise<void>
  includeInCombined(id: number, create: boolean): void
  /** Start a card that just entered a trigger column. */
  onEnter: (taskId: number) => void
  /** Start queued work now: a column, blocker or board change may have unblocked it. */
  pump: () => void
  /** Delete the worktrees of finished cards in the background (archiving a done column). */
  removeDoneWorktrees: () => Promise<unknown>
  pickDirectory: () => Promise<string | null>
  isHarness: (id: string) => boolean
  /** The first registered harness: the default for new boards and ⚡ columns. */
  defaultHarness: () => string | undefined
  maxConcurrency: () => number
  getEpic: (id: number) => Pick<Epic, 'id' | 'board_id'> | undefined
  /** Validator for a column script; it lives in verification and is passed in (see the note above). */
  validColumnScript: (script: unknown, boardScripts: BoardScript[]) => ColumnScript | null
  validColumnVerification: (v: ColumnVerification | null) => ColumnVerification | null
}

export interface BoardApiDeps {
  db: Pick<BoardRepository,
    'listBoards' | 'getBoard' | 'createBoard' | 'renameBoard' | 'updateBoardBase'
    | 'getWorkflow' | 'createWorkflow' | 'updateWorkflow' | 'deleteWorkflow'
    | 'addColumn' | 'duplicateColumn' | 'getColumn' | 'updateColumn' | 'deleteColumn' | 'moveColumn'
    | 'getTask' | 'createTask' | 'updateTask' | 'setBlockers' | 'moveTask' | 'setTaskState' | 'archiveDoneIds'>
  git: Git
  ports: BoardPorts
}

/** Boards, workflows, columns and cards: the structure a user edits on the board. */
export function createBoardApi(d: BoardApiDeps) {
  const { db, git, ports } = d

  /** Renderer input is untrusted: check the whole trigger, and only an explicit 'full' may run unrestricted. */
  const validTrigger = (t: Trigger | null): Trigger | null => {
    if (t === null) return t
    const valid = validateTriggerShape(t, {
      isHarness: (id) => ports.isHarness(id),
      maxConcurrency: ports.maxConcurrency()
    })
    return canonicalTrigger(valid)
  }

  /** A branch the user may pick for a card that has none yet: a valid, free local branch name. */
  const validateNewBranch = async (repo: string, raw: string) => {
    const name = raw.trim()
    if (!name) throw new Error('Branch name cannot be empty')
    if (name.startsWith('-')) throw new Error('Branch name cannot start with "-"')
    if (!(await git.isValidBranchName(repo, name))) throw new Error(`"${name}" is not a valid branch name`)
    if (await git.branchTaken(repo, name)) throw new Error(`Branch "${name}" already exists. Pick another name.`)
    return name
  }

  return {
    listBoards: () => db.listBoards(),
    getBoard: (id: number) => db.getBoard(id),
    async newBoard(): Promise<number | null> {
      const dir = await ports.pickDirectory()
      if (!dir) return null
      const root = await git.root(dir)
      if (!root) throw new Error(`${dir} is not inside a git repository`)
      return db.createBoard(basename(root), root, await git.defaultBranch(root), ports.defaultHarness() ?? '')
    },
    listBranches: (id: number) => git.branches(db.getBoard(id).board.repo_path),
    renameBoard: (id: number, name: string) => db.renameBoard(id, name.trim() || 'Untitled'),
    async updateBaseBranch(id: number, branch: string) {
      const name = String(branch).trim()
      await git.assertBranch(db.getBoard(id).board.repo_path, name) // passed to git later: must be a real branch
      db.updateBoardBase(id, name)
    },
    // workflows
    createWorkflow(boardId: number, name: string, entryColumn: { name: string }): Workflow {
      if (!Number.isSafeInteger(boardId) || boardId <= 0) throw new Error('Invalid board id')
      db.getBoard(boardId) // board must exist
      return db.createWorkflow(boardId, name, entryColumn?.name ?? name)
    },
    updateWorkflow(id: number, patch: { name?: string; entry_column_id?: number }) {
      if (patch.name !== undefined && !patch.name.trim()) throw new Error('A workflow needs a name')
      db.updateWorkflow(id, patch)
    },
    deleteWorkflow: (id: number) => db.deleteWorkflow(id),

    // columns
    addColumn: (boardId: number, name: string, workflowId?: number | null) =>
      db.addColumn(boardId, name.trim() || 'New column', workflowId),
    duplicateColumn: (id: number) => db.duplicateColumn(id),
    updateColumn(id: number, patch: Partial<Pick<Column, 'name' | 'is_done' | 'finish_on_enter' | 'trigger' | 'script' | 'verify' | 'review_role' | 'build_role'>>) {
      if (patch.review_role !== undefined && patch.review_role !== null && patch.review_role !== 'review' && patch.review_role !== 'pr-review') {
        throw new Error('Invalid review role')
      }
      if (patch.build_role != null && patch.build_role !== 'build') throw new Error('Invalid build role')
      const valid = patch.trigger !== undefined ? validTrigger(patch.trigger) : undefined
      if (patch.trigger !== undefined) patch = { ...patch, trigger: valid ?? null }
      const current = db.getColumn(id)
      if (!current) throw new Error(`Column ${id} not found`)
      const boardScripts = db.getBoard(current.board_id).board.scripts ?? []
      let script: ColumnScript | null | undefined
      if (patch.script !== undefined) script = ports.validColumnScript(patch.script, boardScripts)
      else if (patch.verify !== undefined) {
        const verify = ports.validColumnVerification(patch.verify)
        script = verify ? { onSuccess: verify.onSuccess, onFailure: verify.onFailure } : null
      }
      const nextScript = script !== undefined ? script : (current.script ?? current.verify)
      const trigger = patch.trigger !== undefined ? patch.trigger : current.trigger
      const finishOnEnter = patch.finish_on_enter !== undefined ? (patch.finish_on_enter ? 1 : 0) : current.finish_on_enter
      if (trigger && nextScript) throw new Error('A column cannot both run an agent and a script (verification)')
      if (nextScript && finishOnEnter) throw new Error('A script (verification) column cannot finish cards on entry')
      if (nextScript) {
        for (const route of [nextScript.onSuccess, nextScript.onFailure]) {
          if (route !== null && db.getColumn(route)?.board_id !== current.board_id) {
            throw new Error(`Script (verification) route ${route} is not a column on this board`)
          }
        }
      }
      const nextPatch = script === undefined
        ? patch
        : { ...patch, script, verify: script ? { onSuccess: script.onSuccess, onFailure: script.onFailure } : null }
      db.updateColumn(id, nextPatch)
      ports.pump() // marking a column done can unblock tasks
    },
    deleteColumn: (id: number) => db.deleteColumn(id),
    moveColumn: (id: number, toIndex: number) => db.moveColumn(id, toIndex),

    // tasks
    /**
     * Two shapes are supported:
     *  - createTask(boardId, columnId, title, description?, epicId?) — the low-level per-column call;
     *  - createTask(boardId, title, description?, epicId?, workflowId?) — creates in the workflow's entry
     *    column, or in shared Backlog when no workflow is chosen.
     */
    createTask(
      boardId: number,
      columnIdOrTitle: number | string,
      titleOrDescription = '',
      descriptionOrEpicId: string | number | null = '',
      epicIdOrWorkflowId: number | null = null
    ) {
      const byColumn = typeof columnIdOrTitle === 'number'
      const title = byColumn ? titleOrDescription : columnIdOrTitle
      const description = byColumn ? (typeof descriptionOrEpicId === 'string' ? descriptionOrEpicId : '') : titleOrDescription
      const epicId = byColumn ? epicIdOrWorkflowId : (typeof descriptionOrEpicId === 'number' ? descriptionOrEpicId : null)
      const workflowId = byColumn ? null : epicIdOrWorkflowId
      const epic = epicId ? ports.getEpic(epicId) : undefined // ignore a stale/foreign epic rather than half-create the task
      let columnId: number
      if (byColumn) columnId = columnIdOrTitle
      else if (workflowId !== null) {
        const workflow = db.getWorkflow(workflowId)
        if (!workflow || workflow.board_id !== boardId) throw new Error('Workflow is not on this board')
        columnId = workflow.entry_column_id
      } else {
        const { columns } = db.getBoard(boardId)
        const backlog = columns.find((c) => c.shared_role === 'backlog')
        if (!backlog) throw new Error('The board has no shared Backlog column')
        columnId = backlog.id
      }
      const id = db.createTask(boardId, columnId, title.trim() || 'Untitled', description, byColumn ? undefined : workflowId ?? undefined)
      if (epic?.board_id === boardId) {
        db.updateTask(id, { epic_id: epic.id })
        ports.includeInCombined(epic.id, false)
      }
      ports.onEnter(id)
      return id
    },
    async updateTask(id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null; effort?: string | null; temperature?: number | null; branch?: string }) {
      if (patch.harness != null && !ports.isHarness(patch.harness)) throw new Error(`Unknown harness "${patch.harness}"`)
      if (patch.effort != null && !isEffort(patch.effort)) throw new Error(`Invalid effort "${patch.effort}"`)
      if (patch.temperature != null && !isTemperature(patch.temperature)) throw new Error(`Invalid temperature "${patch.temperature}"`)
      if (patch.branch !== undefined) {
        const task = db.getTask(id)
        if (task.branch !== null) throw new Error('This card already has a branch; existing branches are never renamed.')
        const { board } = db.getBoard(task.board_id)
        patch = { ...patch, branch: await validateNewBranch(board.repo_path, patch.branch) }
      }
      db.updateTask(id, patch)
      if (patch.epic_id && !d.db.getTask(id).uses_epic_context) ports.includeInCombined(patch.epic_id, false)
    },
    setBlockers(id: number, blockerIds: number[]) {
      db.setBlockers(id, blockerIds)
      ports.pump() // may have unblocked it
    },
    moveTask(id: number, columnId: number, index: number, workflowId?: number | null) {
      const from = db.moveTask(id, columnId, index, workflowId)
      if (from !== columnId) {
        // You moved it yourself: no auto-start, and a stale environment block no longer applies here.
        db.setTaskState(id, { auto_start: 0, failure_bounces: 0, blocker: null })
        ports.onEnter(id)
      }
    },
    /**
     * The user opened the card: only a finished card stops asking for attention. A card that needs an answer,
     * that failed, or that is blocked keeps its mark until it is answered, run again, or dismissed.
     */
    seenTask(id: number) {
      if (db.getTask(id).attention === 'done') db.setTaskState(id, { attention: null })
    },
    /** The user dismissed the card from the Overview: it stops asking for attention, whatever it needs. */
    dismissTask(id: number) {
      if (db.getTask(id).attention) db.setTaskState(id, { attention: null })
    },
    /** Archive a done column's cards; any worktree they still have is removed in the background. */
    async archiveDone(columnId: number) {
      const ids = db.archiveDoneIds(columnId)
      ports.removeDoneWorktrees().catch((e) => console.error('worktree cleanup failed', e))
      await Promise.all(ids.map((id) => ports.archiveBrowser(id)))
      return ids.length
    },
  }
}

export type BoardApi = ReturnType<typeof createBoardApi>

const runnerConfig = shape({ harness: str, model: str, prompt: str, effort: opt(isEffort), temperature: opt(isTemperature) })
const triggerArg: Check = (v) => nullable(obj)(v) && (v === null || shape({
  harness: str, model: str, prompt: str, effort: opt(isEffort), temperature: opt(isTemperature), permission: oneOf('read', 'full'),
  onSuccess: nullable(index), onFailure: nullable(index), runners: opt(arrayOf(runnerConfig, 16))
})(v))
/** Low-level createTask(boardId, columnId, …) takes an id; the high-level form takes a title string. */
const createTaskArgs: Check = (v) => {
  if (id(v)) return true
  return typeof v === 'string' && v.length <= MAX_TEXT
}

/**
 * Argument checks for the board's methods. The script column checks come from verification and are passed in, so
 * the board never imports verification.
 */
export function createBoardArgs(scripts: { columnScript: Check; columnVerification: Check }): { [K in keyof BoardApi]: Check[] } {
  return {
    listBoards: [],
    getBoard: [id],
    newBoard: [],
    listBranches: [id],
    renameBoard: [id, str],
    updateBaseBranch: [id, str],
    createWorkflow: [id, str, shape({ name: str })],
    updateWorkflow: [id, patch({ name: str, entry_column_id: id })],
    deleteWorkflow: [id],
    addColumn: [id, str, opt(nullable(id))],
    duplicateColumn: [id],
    updateColumn: [id, patch({
      name: str, is_done: flag, finish_on_enter: flag, trigger: triggerArg,
      review_role: nullable(oneOf('review', 'pr-review')),
      build_role: nullable(oneOf('build')),
      script: scripts.columnScript,
      verify: scripts.columnVerification
    })],
    deleteColumn: [id],
    moveColumn: [id, index],
    createTask: [id, createTaskArgs, opt(str), opt((v) => str(v) || nullable(id)(v)), opt(nullable(id))],
    updateTask: [id, patch({ title: str, description: str, epic_id: nullable(id), harness: nullable(str), model: nullable(str), effort: nullable(isEffort), temperature: nullable(isTemperature), branch: str })],
    setBlockers: [id, arrayOf(id)],
    moveTask: [id, id, index, opt(nullable(id))],
    seenTask: [id],
    dismissTask: [id],
    archiveDone: [id]
  }
}
