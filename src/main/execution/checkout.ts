import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Board, Task } from '../../shared/board/types'
import type { Run, SessionEvent } from '../../shared/execution/types'
import type { Git } from '../platform/git'
import type { Db } from './runner'

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task'

export interface CheckoutDeps {
  db: Pick<Db, 'getTask' | 'setTaskState'>
  git: Pick<Git, 'branchTaken' | 'headSha' | 'isAncestor' | 'isDirty' | 'commitAll' | 'merge' | 'abortMerge'>
  worktreeRoot: string
  /** True while the task has active work of its own (its own branch is not merged into others). */
  isActive: (taskId: number) => boolean
}

export type Checkout = ReturnType<typeof createCheckout>

/** Branch and folder naming, blocker merges, the diff baseline and checkout identity: everything about a card's Git state. */
export function createCheckout(d: CheckoutDeps) {
  /** The bare title slug, or <slug>-<board number> once; both taken is a user-visible block, not another suffix. */
  async function pickBranch(repo: string, task: { title: string; number: number }): Promise<string> {
    const base = slug(task.title)
    if (!(await d.git.branchTaken(repo, base))) return base
    const numbered = `${base}-${task.number}`
    if (!(await d.git.branchTaken(repo, numbered))) return numbered
    throw new Error(
      `Cannot start this card: the branches "${base}" and "${numbered}" already exist. ` +
      `Rename the branch or delete the colliding one, then Run again.`
    )
  }

  /** The branch and board-local folder for a first session; later sessions reuse the recorded path. */
  async function prepareNames(task: Task, board: Board): Promise<{ branch: string; worktree: string }> {
    const branch = task.branch ?? await pickBranch(board.repo_path, task)
    const folder = String(task.number)
    let worktree = task.worktree_path ?? join(d.worktreeRoot, String(board.id), folder)
    for (let n = 2; !task.worktree_path && existsSync(worktree); n++) worktree = join(d.worktreeRoot, String(board.id), `${folder}-${n}`)
    return { branch, worktree }
  }

  /**
   * Bring blockers' work into this task's worktree: merge each blocker branch (committing a blocker's leftover
   * uncommitted work first). Runs at every session start; already-merged branches are a no-op. Returns notes for
   * the agent about anything that didn't merge cleanly, and `conflicted` when a merge is left in progress.
   */
  async function mergeBlockers(blockerIds: number[], worktree: string, canResolve: boolean, record: (e: SessionEvent) => void) {
    const notes: string[] = []
    let conflicted = false
    for (const b of blockerIds.map((id) => d.db.getTask(id))) {
      if (!b.branch) continue // never ran: nothing to merge
      if (b.worktree_path && !d.isActive(b.id) && await d.git.isDirty(b.worktree_path).catch(() => false)) {
        await d.git.commitAll(b.worktree_path, `Baton: uncommitted work from "${b.title}"`)
          .catch((e) => record({ kind: 'info', text: `Could not commit ${b.branch}'s leftover changes: ${e.message}` }))
      }
      const r = await d.git.merge(worktree, b.branch)
      if (r.ok) {
        if (r.changed) record({ kind: 'info', text: `Merged blocker branch ${b.branch} ("${b.title}")` })
      } else if (r.conflicts.length && canResolve) {
        conflicted = true
        record({ kind: 'info', text: `Merging ${b.branch} conflicted in: ${r.conflicts.join(', ')}` })
        notes.push(`Merging the branch ${b.branch} (from the finished task "${b.title}") into this worktree produced conflicts in: ${r.conflicts.join(', ')}. Resolve them and commit the merge before anything else.`)
      } else {
        if (r.conflicts.length) await d.git.abortMerge(worktree) // a read-only step can't resolve it
        record({ kind: 'info', text: `Could not merge ${b.branch}: ${r.conflicts.length ? `conflicts in ${r.conflicts.join(', ')}` : r.error}` })
        notes.push(`Note: the changes from the finished task "${b.title}" (branch ${b.branch}) could not be merged into this worktree${r.conflicts.length ? ' because they conflict' : ''}, so they are missing here.`)
      }
    }
    return { notes, conflicted }
  }

  /**
   * The card's immutable diff baseline (`tasks.merge_base`): the worktree commit its own changes are measured from.
   * Recorded on the first session, after blocker branches were merged; later sessions never replace it. A merge left
   * in progress by a conflict is not a baseline yet (its content would be blamed on the card), and a baseline that
   * is gone or no longer an ancestor of the worktree (branch recreated) is re-established from the current state.
   */
  async function ensureBaseline(taskId: number, repo: string, worktree: string, conflicted: boolean): Promise<string | null> {
    const head = await d.git.headSha(worktree)
    const current = d.db.getTask(taskId).merge_base
    if (current && (await d.git.isAncestor(repo, current, head).catch(() => false))) return current
    // A merge left in progress is not a baseline yet: the conflict (and the blocker behind it) would be attributed
    // to the card. The diff falls back to the legacy range until the merge is resolved and committed.
    if (conflicted) return null
    d.db.setTaskState(taskId, { merge_base: head })
    return head
  }

  /** The task's checkout at finish time. A missing task or unreadable HEAD becomes null; it must not block finishing. */
  async function checkoutIdentity(taskId: number): Promise<Pick<Run, 'worktree' | 'branch' | 'head_sha'>> {
    const identity = { worktree: null as string | null, branch: null as string | null, head_sha: null as string | null }
    try {
      const task = d.db.getTask(taskId)
      identity.worktree = task.worktree_path
      identity.branch = task.branch
      if (task.worktree_path) {
        try { identity.head_sha = (await d.git.headSha(task.worktree_path)) || null } catch { /* HEAD lookup is best effort */ }
      }
    } catch { /* task deleted mid-run */ }
    return identity
  }

  /** Why a correction cannot resume the builder's session, or '' when it can. */
  async function checkCorrectionCompatibility(
    task: Task, builder: Run | undefined, worktree: string, harness: string, model: string
  ): Promise<string> {
    const shown = (v: string | null) => v || '(default)'
    if (!builder) return 'no previous builder run found'
    if (builder.harness !== harness) return `harness changed from ${shown(builder.harness)} to ${shown(harness)}`
    if (builder.model !== model) return `model changed from ${shown(builder.model)} to ${shown(model)}`
    if (!builder.session_id) return 'previous builder has no session id'
    if (builder.worktree !== task.worktree_path) return `worktree changed from ${builder.worktree ?? '(none)'} to ${task.worktree_path ?? '(none)'}`
    if (builder.branch !== task.branch) return `branch changed from ${builder.branch ?? '(none)'} to ${task.branch ?? '(none)'}`
    if (!builder.head_sha) return 'previous builder has no recorded HEAD'
    let head: string
    try { head = await d.git.headSha(worktree) } catch { return 'could not read the current HEAD' }
    if (!head) return 'could not read the current HEAD'
    if (head !== builder.head_sha) return `HEAD changed from ${builder.head_sha} to ${head}`
    return ''
  }

  return { prepareNames, mergeBlockers, ensureBaseline, checkoutIdentity, checkCorrectionCompatibility }
}
