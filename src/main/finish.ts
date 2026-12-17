import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isVerifyColumn } from '../shared/columns'
import type { Board, BoardWorktree, PushEvent, Task, TaskVerification } from '../shared/types'
import { requiredChecksPass, requiredRegularChecks } from '../shared/verification'
import type { Db } from './db'
import type { Git } from './git'
import { evaluateTaskVerification } from './verify'

export interface FinisherDeps {
  db: Db
  git: Pick<Git, 'isDirty' | 'headSha' | 'branchSha' | 'commitAll' | 'removeWorktree' | 'checkoutBase' | 'merge' | 'abortMerge'>
  /** Where task worktrees live; combined epic worktrees are created under it too. */
  worktreeRoot: string
  /** The same live verification snapshot the API uses; defaults to evaluating from db + git. */
  verification?: (taskId: number) => Promise<TaskVerification>
  /** True while an agent session is running for the task. */
  isActive: (taskId: number) => boolean
  push: (e: PushEvent) => void
  /** Shows a system notification (auto-finishes only: a finish the user started shows its result in the app). */
  notify?: (kind: 'finished', title: string, body: string) => void
  /** A finish ended, either way: start the dependents that waited for it. */
  onSettled?: () => void
  /** How long an auto-finish waits for a just-killed session to exit. */
  activeWaitMs?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Finishing a task: commit leftover work to its branch, remove the worktree, keep the branch and notify. Getting the
 * branch into the base branch is up to the user. Once every task of an epic is finished, it gets one combined worktree.
 */
export function createFinisher(d: FinisherDeps) {
  const inflight = new Map<number, Promise<void>>() // taskId → running finish (a second call joins it)
  const repoLocks = new Map<string, Promise<unknown>>() // one finish at a time per repo (they share its git metadata)
  const changed = () => d.push({ type: 'changed' })
  const verificationSnapshot = (taskId: number) =>
    d.verification ? d.verification(taskId) : evaluateTaskVerification({ db: d.db, git: d.git }, taskId)

  /**
   * The board's verification gate, checked before every finish side effect. Automatic finishes accept only current
   * passing evidence; a manual finish may instead use a current, clean, non-stale task-level human override.
   */
  async function requireVerification(taskId: number, auto: boolean, board: Board): Promise<void> {
    if (!(board.scripts_required ?? board.verification_required)) return
    const required = requiredRegularChecks(board.scripts ?? board.verification_checks ?? [])
    if (!required.length) return
    const status = await verificationSnapshot(taskId)
    if (requiredChecksPass(status.checks)) return

    const failures = status.checks.filter((e) => !e.check.preflight && e.check.required && !(e.outcome === 'passed' && !e.stale))
    const describe = (e: (typeof failures)[number]) => {
      const name = e.check.name || e.check.id
      if (!status.currentSha) return `${name}: no current revision (the task has no branch or commit)`
      if (e.stale) {
        if (status.isDirty) return `${name}: stale (the task worktree has uncommitted changes)`
        return `${name}: stale (evidence is for ${e.run?.commit_sha || 'another revision'}, not ${status.currentSha})`
      }
      return `${name}: ${e.outcome}`
    }
    const reason = failures.map(describe).join('; ')
    const prefix = `Required verification has not passed for this revision: ${reason}`

    // A human override never authorizes an automatic finish.
    if (auto) throw new Error(`${prefix}. Finish the task manually after recording a verification override if this is expected.`)
    if (status.override_applies) return
    if (status.override) {
      throw new Error(`${prefix}. The verification override is stale (recorded for ${status.override.commit_sha}); record a new override with a reason to finish manually.`)
    }
    throw new Error(`${prefix}. Record a verification override with a reason to finish manually.`)
  }

  function withRepoLock<T>(repo: string, fn: () => Promise<T>): Promise<T> {
    const next = (repoLocks.get(repo) ?? Promise.resolve()).catch(() => {}).then(fn)
    repoLocks.set(repo, next)
    return next
  }

  /**
   * Once every non-verify task of an epic is finished, create one worktree at
   * `<worktreeRoot>/<board>/epic-<id>-combined` with all the epic's branches merged, for reviewing the whole epic.
   * Created once; the user removes it (or it goes with the epic). Failures here never fail the finish itself.
   */
  async function ensureEpicWorktree(epicId: number): Promise<void> {
    try {
      const epic = d.db.getEpic(epicId)
      if (!epic || epic.worktree_path) return
      const { board, columns, tasks } = d.db.getBoard(epic.board_id)
      const epicTasks = tasks.filter((t) => t.epic_id === epicId)
      const verifyColumns = new Set(columns.filter(isVerifyColumn).map((c) => c.id))
      const doneColumns = new Set(columns.filter((c) => c.is_done).map((c) => c.id))
      const real = epicTasks.filter((t) => !verifyColumns.has(t.column_id))
      const finished = (t: Task) => !t.finish_error && (t.finished_at != null || doneColumns.has(t.column_id))
      if (!real.length || !real.every(finished)) return
      const branches = epicTasks.map((t) => t.branch).filter((b): b is string => !!b)
      if (!branches.length) return
      const dir = join(d.worktreeRoot, String(board.id), `epic-${epicId}-combined`)
      await d.git.checkoutBase(board.repo_path, board.base_branch, dir)
      for (const branch of branches) {
        const r = await d.git.merge(dir, branch)
        if (!r.ok && r.conflicts.length) await d.git.abortMerge(dir) // a conflicting branch is skipped, the rest still merge
      }
      d.db.setEpicState(epicId, { worktree_path: dir })
    } catch (e) {
      console.error('combined epic worktree failed', e)
    }
  }

  /**
   * Move a finished card into its board's Done column. Skipped if it is already in a done column, or if it moved or
   * started a session while finishing (the user's move wins).
   */
  function toDone(taskId: number, startColumn: number) {
    const t = d.db.getTask(taskId)
    if (t.column_id !== startColumn || d.isActive(taskId) || BUSY.includes(t.status)) return
    const { columns } = d.db.getBoard(t.board_id)
    if (columns.find((c) => c.id === t.column_id)?.is_done) return
    const done = columns.find((c) => c.shared_role === 'done') ?? columns.find((c) => c.is_done)
    if (done) d.db.moveTask(taskId, done.id, Number.MAX_SAFE_INTEGER)
  }

  let cleanups: Promise<unknown> = Promise.resolve()
  /** `boardId` limits the sweep to one board (the board settings' purge); without it, every board. */
  async function removeDoneOnce(boardId?: number): Promise<number> {
    let n = 0
    for (const { id } of boardId ? [{ id: boardId }] : d.db.listBoards()) {
      const { columns, tasks, epics } = d.db.getBoard(id)
      const done = new Set(columns.filter((c) => c.is_done).map((c) => c.id))
      for (const { id: taskId } of tasks) {
        const t = d.db.getTask(taskId) // fresh: earlier cleanups awaited git, a session may have started since
        if (!t.worktree_path || !(t.archived_at || done.has(t.column_id))) continue
        if (d.isActive(t.id) || BUSY.includes(t.status) || inflight.has(t.id)) continue
        if (t.finish_error) continue // its finish failed: keep it for the retry
        try { await finisher.cleanup(t.id); n++ } catch (e) { console.error(`worktree cleanup: card ${t.id}`, e) }
      }
      for (const e of epics) {
        const own = tasks.filter((t) => t.epic_id === e.id)
        if (!e.worktree_path || !own.length || !own.every((t) => t.archived_at)) continue
        try { await finisher.removeEpicWorktree(e.id); n++ } catch (err) { console.error(`worktree cleanup: epic ${e.id}`, err) }
      }
    }
    return n
  }

  /** Returns what happened, for the notification; null if there was nothing to finish. */
  async function run(taskId: number, auto: boolean): Promise<string | null> {
    // Auto-finish (card entered a finish column): a session killed by that move may still be exiting.
    for (let waited = 0; auto && d.isActive(taskId) && waited < (d.activeWaitMs ?? 15_000); waited += 200) await sleep(200)
    const t = d.db.getTask(taskId)
    if (d.isActive(taskId)) throw new Error('An agent session is still running for this task. Stop it or let it finish first.')
    if (t.uses_epic_context && !t.merge_base) throw new Error('Finish combining the epic branches in this card before finishing it.')
    const { board } = d.db.getBoard(t.board_id)
    // Gate before the never-ran shortcut too: a required board must not silently skip a task with no branch.
    await requireVerification(taskId, auto, board)
    if (!t.branch) {
      if (auto) return null // never ran: nothing to finish, not an error
      throw new Error('This task has no branch yet: it never ran an agent session, so there is nothing to finish.')
    }

    // Save leftover work to the branch, remove the worktree, keep the branch. Baton never merges, pushes or opens a PR.
    const worktree = t.worktree_path && existsSync(t.worktree_path) ? t.worktree_path : null
    if (worktree && await d.git.isDirty(worktree)) await d.git.commitAll(worktree, t.title)
    if (d.isActive(taskId) || BUSY.includes(d.db.getTask(taskId).status)) return null // a new session took the card over
    if (worktree) {
      await d.git.removeWorktree(board.repo_path, worktree)
      d.db.setTaskState(taskId, { worktree_path: null })
    }
    d.db.setTaskState(taskId, { finished_at: new Date().toISOString() })
    if (t.epic_id) await ensureEpicWorktree(t.epic_id)
    return `Finished: ${t.branch} kept`
  }

  const finisher = {
    isFinishing: (taskId: number) => inflight.has(taskId),
    /**
     * The one way to finish a card: commit leftover work to its branch, remove the worktree
     * and move the card to Done. Throws with a readable reason (also stored on the task). `auto` = the card entered
     * Done: waits for a just-killed session and quietly skips tasks that never ran.
     */
    finish(taskId: number, { auto = false } = {}): Promise<void> {
      const running = inflight.get(taskId)
      if (running) return running
      const task = d.db.getTask(taskId)
      const repo = d.db.getBoard(task.board_id).board.repo_path
      if (task.finish_error) d.db.setTaskState(taskId, { finish_error: null })
      const p = withRepoLock(repo, () => run(taskId, auto))
        .then((done) => {
          d.db.setTaskState(taskId, { finish_error: null })
          if (done) toDone(taskId, task.column_id)
          if (auto && done) {
            d.db.setTaskState(taskId, { attention: 'done' })
            d.notify?.('finished', `Finished: ${task.title}`, done)
          }
        })
        .catch((e) => {
          const msg = e instanceof Error ? e.message : String(e)
          const busyNow = d.isActive(taskId) || BUSY.includes(d.db.getTask(taskId).status)
          d.db.setTaskState(taskId, { finish_error: msg, ...(auto && !busyNow ? { attention: 'failed' as const } : {}) })
          if (auto && !busyNow) d.notify?.('finished', `Couldn't finish: ${task.title}`, msg)
          throw new Error(msg)
        })
        .finally(() => { inflight.delete(taskId); changed(); d.onSettled?.() })
      inflight.set(taskId, p)
      return p
    },

    /** Delete the task's worktree folder, committing leftover work to its branch first. Refused while a session runs. */
    async cleanup(taskId: number) {
      const t = d.db.getTask(taskId)
      if (d.isActive(taskId)) throw new Error('An agent session is still running for this task.')
      if (!t.worktree_path) return
      if (existsSync(t.worktree_path) && await d.git.isDirty(t.worktree_path)) {
        await d.git.commitAll(t.worktree_path, `${t.title} (uncommitted work saved before removing the worktree)`)
      }
      // A session may have started on the card while committing: it needs the folder.
      if (d.isActive(taskId) || BUSY.includes(d.db.getTask(taskId).status)) throw new Error('An agent session started on this task.')
      await d.git.removeWorktree(d.db.getBoard(t.board_id).board.repo_path, t.worktree_path)
      d.db.setTaskState(taskId, { worktree_path: null })
      changed()
    },

    /** Delete an epic's combined worktree (the task branches are kept). */
    async removeEpicWorktree(epicId: number) {
      const epic = d.db.getEpic(epicId)
      if (!epic?.worktree_path) return
      await d.git.removeWorktree(d.db.getBoard(epic.board_id).board.repo_path, epic.worktree_path)
      d.db.setEpicState(epicId, { worktree_path: null })
      changed()
    },

    /**
     * Cards in Done or archived keep no worktree (an epic's combined one goes once all its cards are archived).
     * Run after archiving and at startup; a card with a session going is left alone. With `boardId`, only that
     * board is swept (the board settings' purge). Returns how many were removed.
     */
    removeDone(boardId?: number): Promise<number> {
      const run = cleanups.then(() => removeDoneOnce(boardId)) // one at a time: two would clean the same card at once
      cleanups = run.catch(() => 0)
      return run
    },
    /**
     * A board's worktree folders: each card's and epic's, plus folders under `<worktreeRoot>/<board>` nothing points
     * to (left by crashes, older versions or agents). `inUse` marks session checkouts (planning, review guides).
     */
    worktrees(boardId: number, inUse: (dir: string) => boolean = () => false): BoardWorktree[] {
      const { tasks, epics } = d.db.getBoard(boardId)
      const out: BoardWorktree[] = []
      for (const t of tasks) if (t.worktree_path) out.push({ path: t.worktree_path, taskId: t.id, title: t.title })
      for (const e of epics) if (e.worktree_path) out.push({ path: e.worktree_path, epicId: e.id, title: e.title })
      const known = new Set(out.map((w) => resolve(w.path)))
      const dir = join(d.worktreeRoot, String(boardId))
      if (existsSync(dir)) {
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          const p = join(dir, e.name)
          if (e.isDirectory() && !known.has(resolve(p))) out.push({ path: p, ...(inUse(p) ? { session: true } : {}) })
        }
      }
      return out
    },

    /** Delete a folder no card, epic or session uses (one `worktrees` lists without an owner). */
    async removeUnusedWorktree(boardId: number, dir: string, inUse?: (dir: string) => boolean) {
      const w = this.worktrees(boardId, inUse).find((x) => x.path === dir)
      if (!w || w.taskId || w.epicId || w.session) throw new Error('That folder is in use or is not one of this board\'s worktrees.')
      await d.git.removeWorktree(d.db.getBoard(boardId).board.repo_path, dir)
    }
  }
  return finisher
}

const BUSY: string[] = ['queued', 'running', 'waiting', 'blocked']

export type Finisher = ReturnType<typeof createFinisher>
