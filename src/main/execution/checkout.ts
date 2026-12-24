import type { Core, RunnerDeps } from './runner'
import { prReferences, githubRepoFromRemote, boundReviewText, renderPrEvidence } from './review-context'
import { scriptsOf } from './script-step'
import { collectReviewEvidence } from '../../shared/review/reviewEvidence'
import { type Column } from '../../shared/board/types'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Board, Task } from '../../shared/board/types'
import type { Run, SessionEvent } from '../../shared/execution/types'
import type { Db } from './runner'

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task'

export interface CheckoutDeps {
  db: Db
  git: RunnerDeps['git']
  registry: Core['registry']
  handoffRoot: string
  collectPrReviewEvidence: RunnerDeps['collectPrReviewEvidence']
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

  async function prepareCombinedCheckout(task: Task, board: Board, worktree: string, record: (e: SessionEvent) => void) {
    const base = task.epic_base_sha ?? await d.git.headSha(worktree)
    if (!base) throw new Error('Could not read the combined card’s base revision.')
    if (!task.epic_base_sha) d.db.setTaskState(task.id, { epic_base_sha: base })
    const sources = new Map<string, Task>()
    for (const id of task.blocked_by) {
      const card = d.db.getTask(id)
      if (!card.branch) continue // completed manual card with no code
      if (card.worktree_path && existsSync(card.worktree_path) && await d.git.isDirty(card.worktree_path)) {
        if (d.isActive(card.id)) throw new Error(`Card #${card.number} is still being worked on. Let it finish before combining its branch.`)
        await d.git.commitAll(card.worktree_path, `Baton: uncommitted work from "${card.title}"`)
      }
      let sha = await d.git.branchSha(board.repo_path, card.branch)
      if (!sha) { // merged and deleted, usually: its last commit is then already in base
        sha = d.db.lastHeadSha(card.id, card.branch) ?? ''
        if (!sha || !(await d.git.hasRef(board.repo_path, `${sha}^{commit}`))) {
          throw new Error(`Card #${card.number}'s branch ${card.branch} is gone and its commits can't be found. Restore the branch, or remove the card from this card's blockers if its work is already in ${board.base_branch}.`)
        }
        record({ kind: 'info', text: `Branch ${card.branch} is gone: using card #${card.number}'s last recorded commit ${sha.slice(0, 12)}.` })
      }
      if (!sources.has(sha)) sources.set(sha, card)
    }
    const independent = await d.git.independentCommits(board.repo_path, [base, ...sources.keys()])
    const head = await d.git.headSha(worktree)
    let mergeInProgress = await d.git.hasRef(worktree, 'MERGE_HEAD')
    const remaining: string[] = []
    for (const [sha, card] of sources) {
      if (!independent.has(sha) || await d.git.isAncestor(worktree, sha, head)) continue
      if (mergeInProgress) {
        if (await d.git.isAncestor(worktree, sha, 'MERGE_HEAD')) continue
        remaining.push(`- Card #${card.number}, commit ${sha}`)
        continue
      }
      const merged = await d.git.merge(worktree, sha)
      if (merged.ok) continue
      if (!merged.conflicts.length) throw new Error(`Could not merge card #${card.number}: ${merged.error}`)
      mergeInProgress = true
      record({ kind: 'info', text: `Merging card #${card.number} conflicted in ${merged.conflicts.join(', ')}.` })
    }
    const instructions = [
      '## Combine the epic branches',
      'Work in this card’s checkout. Preserve the intended changes from each source card. Ask the user if the resolution depends on a product decision.',
      mergeInProgress ? 'Resolve the merge in progress and commit it before starting another merge.' : '',
      remaining.length ? `Then merge these commits in order and resolve any conflicts:\n${remaining.join('\n')}` : '',
      'Run checks relevant to the combined changes. Leave a clean, committed worktree and report the results.'
    ].filter(Boolean).join('\n\n')
    return { heads: [...independent, base], instructions }
  }

  /** `b` is a workflow's AGENTS.md card and this worktree already holds the section it adds. */
  function hasGuidance(b: Task, worktree: string): boolean {
    const heading = b.description.match(/^## .+$/m)?.[0]
    return heading !== undefined && d.db.isGuidance(b.id) && ['AGENTS.md', 'CLAUDE.md'].some((f) => {
      try { return readFileSync(join(worktree, f), 'utf8').includes(heading) } catch { return false }
    })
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
      let r = await d.git.merge(worktree, b.branch)
      if (!r.ok && !r.conflicts.length) { // the user may have merged and deleted the branch
        const sha = d.db.lastHeadSha(b.id, b.branch)
        if (sha) r = await d.git.merge(worktree, sha)
      }
      if (!r.ok && hasGuidance(b, worktree)) { // squash-merged into the base: the worktree already has it
        if (r.conflicts.length) await d.git.abortMerge(worktree)
        continue
      }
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
  function reviewEvidenceFor(taskId: number, board: Board, currentSha: string, isDirty: boolean | null): string {
    const gaps: string[] = []
    let scripts = [] as ReturnType<typeof scriptsOf>
    let evidence = [] as ReturnType<Db['listTaskVerificationEvidence']>
    let buildRuns: Run[] = []
    let buildArtifacts: ReturnType<Db['listArtifacts']> = []
    try { scripts = scriptsOf(board) } catch (e) { gaps.push(`Script definitions unavailable: ${String(e)}`) }
    try { evidence = d.db.listTaskVerificationEvidence(taskId) } catch (e) { gaps.push(`Recorded Script results unavailable: ${String(e)}`) }
    try {
      buildRuns = d.db.listRuns(taskId).filter((run) => run.build_role === 'build')
    } catch (e) { gaps.push(`Build run summaries unavailable: ${String(e)}`) }
    try { buildArtifacts = d.db.listArtifacts(taskId) } catch (e) { gaps.push(`Build artifacts unavailable: ${String(e)}`) }
    return [collectReviewEvidence({ scripts, evidence, currentSha, isDirty, buildRuns, buildArtifacts }), ...gaps].join('\n\n')
  }

  const hasRecordedWork = (taskId: number) => d.db.listTaskVerificationEvidence(taskId).length > 0
    || d.db.listRuns(taskId).some((run) => run.build_role === 'build' && run.ended_at)
  const handoffRoot = d.handoffRoot
  async function collectReviewSnapshot(taskId: number, task: Task, column: Column, worktree: string, board: Board, baseline: string | null): Promise<{ text: string; diff: string; dirs: string[] }> {
    const activeRun = d.registry.get(taskId)
    if (activeRun && ('cancelled' in activeRun && activeRun.cancelled || 'killReason' in activeRun && activeRun.killReason)) throw new Error('Review evidence collection cancelled')
    const sections: string[] = []
    const dirs: string[] = []
    let reviewDiff = ''
    const refs = column.review_role === 'pr-review' || task.pr_number != null || task.pr_url ? prReferences(task) : []
    const invalidRefs = refs.filter((r) => r.reason)
    const numbers = [...new Set(refs.map((r) => r.number).filter((n): n is number => n !== null))]
    const repos = [...new Set(refs.map((r) => r.repo).filter((r): r is string => !!r))]
    if (invalidRefs.length) {
      sections.push(`## GitHub PR evidence\nUnavailable: ${invalidRefs.map((r) => r.reason).join(' ')}`)
    } else if (numbers.length > 1) {
      sections.push(`## GitHub PR evidence\nUnavailable: conflicting PR references were found (${numbers.map((n) => `#${n}`).join(', ')}).`)
    } else if (repos.length > 1) {
      sections.push(`## GitHub PR evidence\nUnavailable: PR URLs refer to different repositories (${repos.join(', ')}).`)
    } else if (numbers.length === 1 && d.collectPrReviewEvidence) {
      const num = numbers[0]
      try {
        let canLookup = true
        if (repos.length === 1) {
          const remote = await d.git.remoteUrl?.(board.repo_path)
          const boardRepo = remote ? githubRepoFromRemote(remote) : null
          if (!boardRepo) {
            sections.push(`## GitHub PR evidence\nUnavailable: could not verify that PR URL repository ${repos[0]} matches this board's GitHub remote; no PR lookup was made.`)
            canLookup = false
          } else if (boardRepo !== repos[0]) {
            sections.push(`## GitHub PR evidence\nUnavailable: PR URL repository ${repos[0]} does not match this board's repository ${boardRepo}; no PR lookup was made.`)
            canLookup = false
          }
        }
        if (canLookup) {
          const evidence = await d.collectPrReviewEvidence(board.repo_path, num)
          if (activeRun && ('cancelled' in activeRun && activeRun.cancelled || 'killReason' in activeRun && activeRun.killReason)) throw new Error('Review evidence collection cancelled')
          const identity = evidence.identity.available ? evidence.identity.value : null
          const responseRepo = identity?.url?.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i)
          const mismatch = identity !== null && (identity.number !== num || (responseRepo != null && Number(responseRepo[2]) !== num))
          const repoMismatch = repos.length === 1 && identity?.url &&
            (!responseRepo || repos[0] !== responseRepo[1].toLowerCase().replace(/\.git$/, ''))
          if (mismatch) {
            sections.push(`## GitHub PR evidence\nUnavailable: GitHub returned PR identity ${identity?.number ?? '(missing)'} for requested #${num}.`)
          } else if (repoMismatch) {
            sections.push(`## GitHub PR evidence\nUnavailable: GitHub returned a URL that does not match requested ${repos[0]}.`)
          } else {
            if (evidence.diff.available) reviewDiff = boundReviewText(evidence.diff.value, 18_000, 'GitHub diff')
            sections.push(`## GitHub PR evidence\n${renderPrEvidence(evidence)}`)
            if (evidence.diff.available && reviewDiff !== evidence.diff.value) {
              mkdirSync(handoffRoot, { recursive: true, mode: 0o700 })
              const dir = mkdtempSync(join(handoffRoot, `review-${taskId}-`))
              const file = join(dir, 'changes.diff')
              writeFileSync(file, evidence.diff.value, { mode: 0o600 })
              dirs.push(dir)
              sections.push(`Read the saved patch before judging. Full diff saved to ${file}`)
              if (evidence.diffTruncated) sections.push('The collector reached its limit; the file holds only the start of the diff.')
            }
          }
        }
      } catch (error) {
        if (activeRun && ('cancelled' in activeRun && activeRun.cancelled || 'killReason' in activeRun && activeRun.killReason)) throw error
        sections.push(`## GitHub PR evidence\nUnavailable: retrieval failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else if (numbers.length === 1 && !d.collectPrReviewEvidence) {
      sections.push('## GitHub PR evidence\nUnavailable: the GitHub PR evidence collector is not configured.')
    } else if (column.review_role === 'pr-review') {
      sections.push(`## GitHub PR evidence\nUnavailable: no unambiguous PR identity was found. Add a GitHub PR URL or a positive PR number to the card title or description, or link the card to a PR.`)
    }

    // A PR review judges the PR's diff, not the checkout's, but still gets what this card's own Build and Scripts recorded.
    const prOnly = column.review_role === 'pr-review'
    const recorded = !prOnly || hasRecordedWork(taskId)
    if (recorded) {
      try {
        let currentSha = ''
        let dirty: boolean | null = null
        try { currentSha = await d.git.headSha(worktree) } catch { /* revision is unknown */ }
        try { dirty = await d.git.isDirty(worktree) } catch { /* cleanliness is unknown */ }
        const localEvidence = reviewEvidenceFor(taskId, board, currentSha, dirty)
        let diffSection = ''
        if (prOnly) { /* the PR diff above is the one under review */ }
        else if (!baseline) diffSection = '### Baseline-scoped diff\nUnavailable: no valid checkout baseline was recorded; an unrelated base-branch diff was not substituted.'
        else {
          try {
            const diff = await d.git.diff(worktree, board.base_branch, { from: baseline })
            reviewDiff = diff
            const boundedDiff = boundReviewText(diff, 18_000, 'Local diff')
            reviewDiff = boundedDiff
            // A cut-off excerpt is not missing evidence: the reviewer runs in this checkout and can read the rest.
            let readMore = ''
            if (boundedDiff !== diff || /diff truncated/i.test(diff)) {
              let stat = ''
              try { stat = await d.git.diffStat(worktree, baseline) } catch { /* the file list is a convenience */ }
              readMore = `Notice: this diff excerpt is truncated. Your working directory is this checkout: read the full change there (git diff ${baseline}, or open the changed files) before judging.\n${stat ? `Changed files:\n${stat}\n` : ''}`
            }
            diffSection = `### Baseline-scoped diff\nSource: local checkout\nBaseline: ${baseline}\nCurrent revision: ${currentSha || 'unknown'}\nFreshness: ${dirty === true ? 'dirty worktree; diff may include uncommitted changes' : dirty === false ? 'checkout clean' : 'unknown (worktree cleanliness unavailable)'}\n${readMore}${boundedDiff || '(no changes since baseline)'}`
          } catch (error) { diffSection = `### Baseline-scoped diff\nUnavailable: ${error instanceof Error ? error.message : String(error)}` }
        }
        sections.push(`## Local checkout evidence\nCheckout revision: ${currentSha || 'unknown'}\nWorktree: ${dirty === true ? 'dirty' : dirty === false ? 'clean' : 'unknown (cleanliness unavailable)'}\n\n${[diffSection, localEvidence].filter(Boolean).join('\n\n')}`)
      } catch (error) {
        sections.push(`## Local checkout evidence\nUnavailable: local evidence retrieval failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { ...finishReviewSnapshot(sections, reviewDiff), dirs }
  }

  function finishReviewSnapshot(sections: string[], diff: string): { text: string; diff: string } {
    const body = sections.length ? sections.join('\n\n') : 'No review evidence sources were available.'
    const cap = 75_000
    return { text: body.length <= cap ? body : `${body.slice(0, cap)}\n\n[Review evidence truncated: remaining content omitted to fit the prompt limit.]`, diff }
  }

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

  return { collectReviewSnapshot, prepareCombinedCheckout, prepareNames, mergeBlockers, ensureBaseline, checkoutIdentity, checkCorrectionCompatibility }
}
