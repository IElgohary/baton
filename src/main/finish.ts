import { existsSync, readdirSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isVerifyColumn } from '../shared/columns'
import type { Board, PushEvent, Task, TaskVerification } from '../shared/types'
import { requiredChecksPass, requiredRegularChecks } from '../shared/verification'
import type { Db } from './db'
import type { Git } from './git'
import type { ExecResult } from './harnesses/types'
import { evaluateTaskVerification } from './verify'

export interface FinisherDeps {
  db: Db
  git: Pick<Git, 'isDirty' | 'headSha' | 'branchSha' | 'commitAll' | 'hasOwnCommits' | 'hasRemote' | 'remoteHasBranch' | 'isAncestor' | 'mergeBase' | 'push' | 'mergeIntoBase' | 'removeWorktree' | 'checkoutBase' | 'merge' | 'abortMerge'>
  /** Where task worktrees live; notify-mode combined epic worktrees are created under it too. */
  worktreeRoot: string
  /** The same live verification snapshot the API uses; defaults to evaluating from db + git. */
  verification?: (taskId: number) => Promise<TaskVerification>
  /** Runs the GitHub CLI (`gh`) in `cwd`. */
  gh: (args: string[], cwd: string) => Promise<ExecResult>
  /** True while an agent session is running for the task. */
  isActive: (taskId: number) => boolean
  push: (e: PushEvent) => void
  /** Shows a system notification (auto-finishes only: a finish the user started shows its result in the app). */
  notify?: (kind: 'finished', title: string, body: string) => void
  /** How long an auto-finish waits for a just-killed session to exit. */
  activeWaitMs?: number
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * Finishing a task: commit leftover work, then get it into the base branch per the board's finish mode —
 * a local `--no-ff` merge, a pull request, a pushed branch (publish), or nothing at all (notify only).
 * Epic tasks in PR mode get *stacked* PRs: the PR targets the branch holding its unmerged blockers' work.
 * Afterwards the worktree is removed (notify mode keeps it, unless finished with `cleanup`); the branch is kept.
 * Notify mode also builds one combined worktree per epic once every task is finished.
 */
export function createFinisher(d: FinisherDeps) {
  const inflight = new Map<number, Promise<void>>() // taskId → running finish (a second call joins it)
  const repoLocks = new Map<string, Promise<unknown>>() // one finish at a time per repo (shared main checkout)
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
   * Where a blocker's work lives, for stacking: null once it's in base; else its own branch — or, if its PR was
   * merged into another (stacked) branch, that branch.
   */
  async function blockerRef(b: Task, board: Board): Promise<string | null> {
    if (!b.branch || await d.git.isAncestor(board.repo_path, b.branch, board.base_branch)) return null
    if (b.pr_url) {
      const r = await d.gh(['pr', 'view', b.pr_url, '--json', 'state,baseRefName'], board.repo_path)
      const pr = r.code === 0 ? (JSON.parse(r.stdout) as { state: string; baseRefName: string }) : null
      if (pr?.state === 'MERGED') return pr.baseRefName === board.base_branch ? null : pr.baseRefName
    }
    return b.branch
  }

  /** PR base: the base branch, or (epic task with unmerged blockers) the branch to stack on. */
  async function prBase(t: Task, board: Board): Promise<{ base: string; parent?: Task; alsoIncludes: string[] }> {
    if (!t.epic_id) return { base: board.base_branch, alsoIncludes: [] }
    const refs = new Map<string, Task>() // branch → the blocker it came from
    for (const b of t.blocked_by.map((id) => d.db.getTask(id))) {
      const ref = await blockerRef(b, board)
      if (ref && ref !== board.base_branch) refs.set(ref, b)
    }
    const open = [...refs.keys()]
    if (!open.length) return { base: board.base_branch, alsoIncludes: [] }
    // Stack on the branch that already contains the others (a chain). For a diamond no single branch does:
    // take the last one and say so in the PR body.
    let parent = open[open.length - 1]
    for (const b of open) {
      let containsAll = true
      for (const o of open) if (o !== b && !(await d.git.isAncestor(board.repo_path, o, b))) containsAll = false
      if (containsAll) { parent = b; break }
    }
    const alsoIncludes: string[] = []
    for (const o of open) if (o !== parent && !(await d.git.isAncestor(board.repo_path, o, parent))) alsoIncludes.push(o)
    // A PR base must exist on the remote. Don't push over a remote copy (it may be ahead of ours).
    if (!(await d.git.remoteHasBranch(board.repo_path, parent))) await d.git.push(board.repo_path, parent)
    return { base: parent, parent: refs.get(parent), alsoIncludes }
  }

  function prBody(t: Task, base: string, stack: { parent?: Task; alsoIncludes: string[] }): string {
    const epic = t.epic_id ? d.db.getEpic(t.epic_id) : undefined
    const summary = d.db.lastSummary(t.id).trim()
    const artifacts = d.db.listArtifacts(t.id).map((a) => a.name)
    return [
      t.description.trim(),
      summary && `### Agent summary\n\n${summary}`,
      artifacts.length ? `Artifacts: ${artifacts.join(', ')}` : '',
      epic && `Part of epic **${epic.title}**.`,
      stack.parent && `Stacked on \`${base}\`${stack.parent.pr_url ? ` (${stack.parent.pr_url})` : ''} from "${stack.parent.title}" — merge that first.`,
      stack.alsoIncludes.length ? `Also contains unmerged changes from: ${stack.alsoIncludes.map((b) => `\`${b}\``).join(', ')}.` : '',
      '_Created by Baton._'
    ].filter(Boolean).join('\n\n')
  }

  /**
   * Notify mode only: once every non-verify task of an epic is finished, create one worktree at
   * `<worktreeRoot>/<board>/epic-<id>-combined` with all the epic's branches merged, for reviewing the whole epic.
   * Created once; the user removes it (or it goes with the epic). Failures here never fail the finish itself.
   */
  async function ensureEpicWorktree(epicId: number): Promise<void> {
    try {
      const epic = d.db.getEpic(epicId)
      if (!epic || epic.worktree_path) return
      const { board, columns, tasks } = d.db.getBoard(epic.board_id)
      if (board.finish_mode !== 'notify') return
      const epicTasks = tasks.filter((t) => t.epic_id === epicId)
      const verifyColumns = new Set(columns.filter(isVerifyColumn).map((c) => c.id))
      const doneColumns = new Set(columns.filter((c) => c.is_done).map((c) => c.id))
      const real = epicTasks.filter((t) => !verifyColumns.has(t.column_id))
      const finished = (t: Task) => t.finished_at != null || doneColumns.has(t.column_id)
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
   * Is a card's work done with? Its branch has commits since it started and all of them are in the base (local or
   * origin), or every pull request whose head is exactly this branch's tip was merged or closed (a same-named branch
   * from another fork or install has a different tip, so it can't count).
   */
  async function landed(board: Board, branch: string, start: string | null): Promise<boolean> {
    let tip: string
    try {
      tip = await d.git.branchSha(board.repo_path, branch)
      if (start && await d.git.hasOwnCommits(board.repo_path, branch, [start])) {
        for (const base of [`origin/${board.base_branch}`, board.base_branch]) {
          if (await d.git.isAncestor(board.repo_path, branch, base)) return true
        }
      }
    } catch { return false } // branch gone: nothing to tell by
    const r = await d.gh(['pr', 'list', '--head', branch, '--state', 'all', '--json', 'state,headRefOid'], board.repo_path)
    if (r.code !== 0) return false
    const states = (JSON.parse(r.stdout || '[]') as { state: string; headRefOid: string }[]).filter((p) => p.headRefOid === tip).map((p) => p.state)
    return states.length > 0 && !states.includes('OPEN')
  }

  let sweeps: Promise<unknown> = Promise.resolve()
  async function sweepOnce(checkLanded: boolean): Promise<number> {
    let n = 0
    for (const { id } of d.db.listBoards()) {
      const { board, columns, tasks, epics } = d.db.getBoard(id)
      const done = new Set(columns.filter((c) => c.is_done).map((c) => c.id))
      for (const t of tasks) {
        if (!t.worktree_path || d.isActive(t.id) || BUSY.includes(t.status)) continue
        const archived = !!t.archived_at
        if (!archived && !(checkLanded && done.has(t.column_id) && t.branch && await landed(board, t.branch, t.merge_base))) continue
        // Re-check after the slow PR lookup: a session may have started on the card meanwhile.
        const now = d.db.getTask(t.id)
        if (!now.worktree_path || d.isActive(t.id) || BUSY.includes(now.status) || inflight.has(t.id)) continue
        // Landed but edited since (someone kept working in it): leave it for the user.
        if (!archived && existsSync(now.worktree_path) && await d.git.isDirty(now.worktree_path)) continue
        try { await finisher.cleanup(t.id); n++ } catch (e) { console.error(`worktree sweep: card ${t.id}`, e) }
      }
      for (const e of epics) {
        const own = tasks.filter((t) => t.epic_id === e.id)
        if (!e.worktree_path || !own.length || !own.every((t) => t.archived_at)) continue
        try { await finisher.removeEpicWorktree(e.id); n++ } catch (err) { console.error(`worktree sweep: epic ${e.id}`, err) }
      }
    }
    return n
  }

  /** Returns what happened, for the notification; null if there was nothing to finish. */
  async function run(taskId: number, auto: boolean, cleanup: boolean): Promise<string | null> {
    // Auto-finish (card entered a finish column): a session killed by that move may still be exiting.
    for (let waited = 0; auto && d.isActive(taskId) && waited < (d.activeWaitMs ?? 15_000); waited += 200) await sleep(200)
    // Re-finishing is fine: new commits get merged again / pushed to the open PR.
    const t = d.db.getTask(taskId)
    if (d.isActive(taskId)) throw new Error('An agent session is still running for this task. Stop it or let it finish first.')
    const { board } = d.db.getBoard(t.board_id)
    // Gate before the never-ran shortcut too: a required board must not silently skip a task with no branch.
    await requireVerification(taskId, auto, board)
    if (!t.branch) {
      if (auto) return null // never ran: nothing to finish, not an error
      throw new Error('This task has no branch yet: it never ran an agent session, so there is nothing to finish.')
    }

    if (board.finish_mode === 'notify') {
      d.db.setTaskState(taskId, { finished_at: new Date().toISOString() })
      if (!cleanup) {
        if (t.epic_id) await ensureEpicWorktree(t.epic_id)
        return t.worktree_path ? `Worktree ready at ${t.worktree_path}` : `Branch ready: ${t.branch}`
      }
      // "Finish & remove worktree": save leftover work to the branch, then delete the folder (the branch stays).
      const worktree = t.worktree_path && existsSync(t.worktree_path) ? t.worktree_path : null
      if (worktree && await d.git.isDirty(worktree)) await d.git.commitAll(worktree, t.title)
      if (worktree && !d.isActive(taskId)) {
        await d.git.removeWorktree(board.repo_path, worktree)
        d.db.setTaskState(taskId, { worktree_path: null })
      }
      if (t.epic_id) await ensureEpicWorktree(t.epic_id)
      return worktree ? `Finished: removed the worktree, kept ${t.branch}` : `Branch ready: ${t.branch}`
    }

    const worktree = t.worktree_path && existsSync(t.worktree_path) ? t.worktree_path : null
    if (worktree && await d.git.isDirty(worktree)) await d.git.commitAll(worktree, t.title)

    // No changes of its own (a question, an investigation, work done on another branch, a verify card holding only
    // its blockers' merged work): nothing to push or open a PR for. Merge mode handles this below already.
    const blockerBranches = t.blocked_by.map((id) => d.db.getTask(id).branch).filter((b): b is string => !!b)
    const empty = board.finish_mode !== 'merge' &&
      !(await d.git.hasOwnCommits(board.repo_path, t.branch, [board.base_branch, ...blockerBranches]))
    if (empty) {
      d.db.setTaskState(taskId, { finished_at: new Date().toISOString() })
    } else if (board.finish_mode === 'merge') {
      // Nothing new since the last merge: don't require a clean main checkout for a no-op.
      if (!(await d.git.isAncestor(board.repo_path, t.branch, board.base_branch))) {
        await d.git.mergeIntoBase(board.repo_path, board.base_branch, t.branch, `Merge task: ${t.title}`)
      }
      // The card's diff baseline (`merge_base`) is left untouched: it is the immutable point the card's own changes
      // are measured from, so the merged card keeps showing only them (never its blockers' work).
      d.db.setTaskState(taskId, { merged_at: new Date().toISOString() })
    } else if (board.finish_mode === 'publish') {
      if (!(await d.git.hasRemote(board.repo_path))) {
        throw new Error('This repository has no "origin" remote, so the branch cannot be pushed. Switch the board\'s finish mode, or add an "origin" remote.')
      }
      await d.git.push(board.repo_path, t.branch)
      d.db.setTaskState(taskId, { published_at: new Date().toISOString() })
    } else {
      if (!(await d.git.hasRemote(board.repo_path))) {
        throw new Error('This repository has no "origin" remote, so a pull request cannot be opened. Switch the board to local merge, or add a remote.')
      }
      const stack = await prBase(t, board)
      if (stack.base === board.base_branch && !(await d.git.remoteHasBranch(board.repo_path, stack.base))) {
        throw new Error(`The board's base branch "${stack.base}" isn't on origin (merged and deleted?), so a pull request can't target it. Pick another base branch in the board header.`)
      }
      await d.git.push(board.repo_path, t.branch)
      // Only an OPEN PR is reused (the push above updated it); after a merged/closed one, new work gets a new PR.
      const existing = await d.gh(['pr', 'view', t.branch, '--json', 'url,state'], board.repo_path)
      const pr = existing.code === 0 ? (JSON.parse(existing.stdout) as { url: string; state: string }) : null
      let url = pr?.state === 'OPEN' ? pr.url : ''
      if (!url) {
        const r = await d.gh(['pr', 'create', '--base', stack.base, '--head', t.branch, '--title', t.title, '--body', prBody(t, stack.base, stack)], board.repo_path)
        if (r.code !== 0) throw new Error(`gh pr create failed: ${(r.stderr || r.stdout).trim()}`)
        url = r.stdout.trim().split('\n').pop() ?? ''
      }
      d.db.setTaskState(taskId, { pr_url: url })
    }

    // The branch stays (PRs and dependents need it). Keep the worktree if a new session grabbed it meanwhile.
    const now = d.db.getTask(taskId)
    if (worktree && !d.isActive(taskId) && now.status !== 'queued' && now.status !== 'running') {
      await d.git.removeWorktree(board.repo_path, worktree)
      d.db.setTaskState(taskId, { worktree_path: null })
    }
    if (empty) return `No changes on ${t.branch}: nothing to ${board.finish_mode === 'pr' ? 'open a pull request for' : 'push'}`
    return board.finish_mode === 'merge' ? `Merged into ${board.base_branch}` : board.finish_mode === 'publish' ? `Pushed to origin/${t.branch}` : `Pull request: ${d.db.getTask(taskId).pr_url}`
  }

  const finisher = {
    /**
     * Finish a task; throws with a readable reason (also stored on the task). `auto` = triggered by a finish
     * column: waits for a just-killed session and quietly skips tasks that never ran. `cleanup` = notify mode's
     * "finish & remove worktree": save leftover work to the branch, then delete the folder.
     */
    finish(taskId: number, { auto = false, cleanup = false } = {}): Promise<void> {
      const running = inflight.get(taskId)
      if (running) return running
      const task = d.db.getTask(taskId)
      const repo = d.db.getBoard(task.board_id).board.repo_path
      const p = withRepoLock(repo, () => run(taskId, auto, cleanup))
        .then((done) => {
          d.db.setTaskState(taskId, { finish_error: null })
          if (auto && done) {
            d.db.setTaskState(taskId, { attention: 'done' })
            d.notify?.('finished', `Finished: ${task.title}`, done)
          }
        })
        .catch((e) => {
          const msg = e instanceof Error ? e.message : String(e)
          d.db.setTaskState(taskId, { finish_error: msg })
          if (auto) {
            d.db.setTaskState(taskId, { attention: 'failed' })
            d.notify?.('finished', `Couldn't finish: ${task.title}`, msg)
          }
          throw new Error(msg)
        })
        .finally(() => { inflight.delete(taskId); changed() })
      inflight.set(taskId, p)
      return p
    },

    /** Notify mode: finish the task and remove its worktree (leftover work is committed to the branch first). */
    finishAndCleanup(taskId: number): Promise<void> {
      return this.finish(taskId, { cleanup: true })
    },

    /** Delete the task's worktree folder, committing leftover work to its branch first. Refused while a session runs. */
    async cleanup(taskId: number) {
      const t = d.db.getTask(taskId)
      if (d.isActive(taskId)) throw new Error('An agent session is still running for this task.')
      if (!t.worktree_path) return
      if (existsSync(t.worktree_path) && await d.git.isDirty(t.worktree_path)) {
        await d.git.commitAll(t.worktree_path, `${t.title} (uncommitted work saved before removing the worktree)`)
      }
      await d.git.removeWorktree(d.db.getBoard(t.board_id).board.repo_path, t.worktree_path)
      d.db.setTaskState(taskId, { worktree_path: null })
      changed()
    },

    /** Delete a notify-mode epic's combined worktree (the task branches are kept). */
    async removeEpicWorktree(epicId: number) {
      const epic = d.db.getEpic(epicId)
      if (!epic?.worktree_path) return
      await d.git.removeWorktree(d.db.getBoard(epic.board_id).board.repo_path, epic.worktree_path)
      d.db.setEpicState(epicId, { worktree_path: null })
      changed()
    },

    /**
     * Remove the worktrees nothing needs any more, each via cleanup (leftover work is committed, the branch stays):
     * archived cards; with `checkLanded`, finished cards whose work is in base or whose PR was merged or closed;
     * and an epic's combined worktree once all its cards are archived. Returns how many were removed.
     */
    sweep(checkLanded = false): Promise<number> {
      const run = sweeps.then(() => sweepOnce(checkLanded)) // one sweep at a time: two would clean the same card at once
      sweeps = run.catch(() => 0)
      return run
    },

    /** Folders under the worktree root that no card or epic points to (left by crashes, older versions or agents). */
    orphanWorktrees(inUse: (dir: string) => boolean = () => false): string[] {
      const used = new Set<string>()
      for (const { id } of d.db.listBoards()) {
        const { tasks, epics } = d.db.getBoard(id)
        for (const x of [...tasks, ...epics]) if (x.worktree_path) used.add(resolve(x.worktree_path))
      }
      const dirs = (p: string) => existsSync(p) ? readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(p, e.name)) : []
      return dirs(d.worktreeRoot).flatMap(dirs).filter((p) => !used.has(resolve(p)) && !inUse(p))
    },

    /** Delete one folder from orphanWorktrees, through git when its board still exists. */
    async removeOrphanWorktree(dir: string, inUse?: (dir: string) => boolean) {
      if (!this.orphanWorktrees(inUse).includes(dir)) throw new Error('That folder is not an unused worktree.')
      const boardId = Number(basename(dirname(dir)))
      const repo = d.db.listBoards().find((b) => b.id === boardId)?.repo_path
      if (repo) await d.git.removeWorktree(repo, dir)
      else await rm(dir, { recursive: true, force: true })
    }
  }
  return finisher
}

const BUSY: string[] = ['queued', 'running', 'waiting', 'blocked']

export type Finisher = ReturnType<typeof createFinisher>
