import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { isVerifyColumn } from '../shared/columns'
import type { Board, BoardWorktree, PushEvent, Task, TaskVerification } from '../shared/types'
import { requiredChecksPass, requiredRegularChecks } from '../shared/verification'
import type { Db } from './db'
import type { Git } from './git'
import type { ExecResult } from './harnesses/types'
import { evaluateTaskVerification } from './verify'

export interface FinisherDeps {
  db: Db
  git: Pick<Git, 'isDirty' | 'headSha' | 'branchSha' | 'commitAll' | 'hasOwnCommits' | 'hasRemote' | 'remoteHasBranch' | 'isAncestor' | 'independentCommits' | 'mergeBase' | 'push' | 'mergeIntoBase' | 'removeWorktree' | 'checkoutBase' | 'merge' | 'abortMerge' | 'attachNewBranch' | 'removeBranchAt'>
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
  const preparingCardWorktrees = new Set<string>()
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
        if (t.finish_error) continue // its finish failed: the work isn't delivered yet, keep it for the retry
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

    // Notify mode, or a card following someone's PR (pushing to it is a deliberate Changes-tab action): nothing to
    // deliver. Mark it finished, save leftover work to the branch and remove the worktree (the branch stays).
    if (board.finish_mode === 'notify' || t.pr_number != null) {
      d.db.setTaskState(taskId, { finished_at: new Date().toISOString() })
      const worktree = t.worktree_path && existsSync(t.worktree_path) ? t.worktree_path : null
      if (worktree && await d.git.isDirty(worktree)) await d.git.commitAll(worktree, t.title)
      if (worktree && !d.isActive(taskId)) {
        await d.git.removeWorktree(board.repo_path, worktree)
        d.db.setTaskState(taskId, { worktree_path: null })
      }
      if (t.epic_id && board.finish_mode === 'notify') await ensureEpicWorktree(t.epic_id)
      return `Finished: ${t.branch} kept`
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
    isFinishing: (taskId: number) => inflight.has(taskId),
    /** Prepare a private snapshot first. Publish the idle card only after every branch has been merged successfully. */
    async createEpicContextTask(epicId: number): Promise<number> {
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      const { board, columns, tasks } = d.db.getBoard(epic.board_id)
      const backlog = columns.find((c) => c.shared_role === 'backlog')
      if (!backlog) throw new Error('The board has no shared Backlog column')
      const verifyColumns = new Set(columns.filter(isVerifyColumn).map((c) => c.id))
      const sourceCards = tasks.filter((t) => t.epic_id === epicId &&
        !(verifyColumns.has(t.column_id) && t.title.startsWith('Verify: ') && !t.uses_epic_context))
        .sort((a, b) => a.number - b.number)
      const ready = (t: Task) => t.resolved && !BUSY.includes(t.status) && !d.isActive(t.id) && !inflight.has(t.id)
      const unfinished = sourceCards.filter((t) => !t.uses_epic_context && !ready(t))
      if (unfinished.length) throw new Error(`Finish these epic cards first: ${unfinished.map((t) => `#${t.number} ${t.title}`).join(', ')}`)
      const branch = `baton/epic-${epicId}-${randomUUID()}`
      const worktree = join(d.worktreeRoot, String(board.id), branch.slice('baton/'.length))
      preparingCardWorktrees.add(worktree)
      let attachedTip: string | undefined
      try {
        await d.git.checkoutBase(board.repo_path, board.base_branch, worktree)
        const base = await d.git.headSha(worktree)
        const sources = new Map<string, Task>()
        for (const card of sourceCards) {
          if (!card.branch || (card.uses_epic_context && (!card.merge_base || !ready(card)))) continue
          const sha = await d.git.branchSha(board.repo_path, card.branch)
          if (card.uses_epic_context && (!sha || sha === card.merge_base)) continue
          if (card.worktree_path && existsSync(card.worktree_path) && await d.git.isDirty(card.worktree_path)) {
            throw new Error(`Card #${card.number} has uncommitted changes. Commit them before creating a combined card.`)
          }
          if (!sha) {
            if (card.merged_at) continue
            throw new Error(`Cannot find branch ${card.branch} for card #${card.number}`)
          }
          if (!sources.has(sha)) sources.set(sha, card)
        }
        // A descendant may already resolve a conflict between its ancestor and the current base.
        const independent = await d.git.independentCommits(board.repo_path, [base, ...sources.keys()])
        for (const [sha, card] of sources) {
          if (sha === base || !independent.has(sha)) continue
          const merge = await d.git.merge(worktree, sha)
          if (!merge.ok) {
            const detail = merge.conflicts.length
              ? `conflicts in ${merge.conflicts.join(', ')}. Commit the resolution on an epic card branch that includes the conflicting changes, then retry.`
              : merge.error
            throw new Error(`Could not combine card #${card.number} (${card.branch}): ${detail}`)
          }
        }
        const tip = await d.git.headSha(worktree)
        await d.git.attachNewBranch(worktree, branch)
        attachedTip = tip
        return d.db.createTask(board.id, backlog.id, `Epic context: ${epic.title}`, '', undefined, epic.id, { branch, worktree, base, tip })
      } catch (e) {
        await d.git.removeWorktree(board.repo_path, worktree)
        if (attachedTip) await d.git.removeBranchAt(board.repo_path, branch, attachedTip)
        throw e
      } finally {
        preparingCardWorktrees.delete(worktree)
      }
    },
    /**
     * The one way to finish a card: commit leftover work, deliver it per the board's finish mode, remove the worktree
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
        .finally(() => { inflight.delete(taskId); changed() })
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

    /** Delete a notify-mode epic's combined worktree (the task branches are kept). */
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
          if (e.isDirectory() && !known.has(resolve(p))) out.push({ path: p, ...(inUse(p) || preparingCardWorktrees.has(p) ? { session: true } : {}) })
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
