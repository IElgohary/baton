import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { NotifyKind, PushEvent, Run, SessionEvent, Task, Trigger } from '../shared/types'
import type { Db } from './db'
import type { Git } from './git'
import type { Harness } from './harnesses/types'
import { protocol, startSession, type Marker, type Spawn } from './session'
import { PR_COMMENTS_ARTIFACT, PR_RULES_REMINDER, parsePrCommentDrafts } from './prs'

export interface RunnerDeps {
  db: Db
  harnesses: Harness[]
  git: Pick<Git, 'ensureWorktree' | 'freeBranch' | 'diff' | 'merge' | 'abortMerge' | 'isDirty' | 'commitAll' | 'headSha' | 'logOneline' | 'diffStat'>
  spawn: Spawn
  /** Absolute path of a harness binary, or null if not installed. */
  resolveBin: (harnessId: string) => string | null
  worktreeRoot: string
  push: (e: PushEvent) => void
  /** Desktop notification (e.g. the agent asked a question). */
  notify?: (kind: NotifyKind, title: string, body: string) => void
  /** A card entered a column with a finish action (merge / PR). */
  onFinishColumn?: (taskId: number) => void
}

/** Fills `{{a.b}}` placeholders; unknown ones become ''. */
export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '')
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task'

/** A compact handoff for a fresh builder: what the previous one did, not its transcript. */
function renderHandoff(summary: string, log: string, stat: string): string {
  return [
    '## Handoff from the previous builder',
    `### Previous builder summary\n\n${summary.trim() || '(no summary)'}`,
    `### Commits since the base branch\n\n${log.trim() || '(no commits)'}`,
    `### Changes since the base branch\n\n${stat.trim() || '(no changes)'}`
  ].join('\n\n')
}

interface Active {
  /** Kills the session process; null until it has started. */
  stop: ((reason: string) => void) | null
  forceStop: (() => void) | null
  runId: number
  columnId: number
  /** Set when we kill the session; becomes the failure summary unless the agent already finished. */
  killReason: string | null
  /** False when the user moved/deleted the card mid-session: don't touch it afterwards. */
  route: boolean
  /** False when killed for card move/delete/follow-up interruption: don't overwrite task status. */
  updateStatus: boolean
  /** False after Stop: set the status but keep the card in its column. */
  move: boolean
}

export function createRunner(d: RunnerDeps) {
  type Queued = ReturnType<Db['queued']>[number] // the queue is the tasks table (status 'queued')
  const active = new Map<number, Active>() // taskId → session

  const changed = () => d.push({ type: 'changed' })

  function kill(taskId: number, reason: string, route: boolean) {
    const a = active.get(taskId)
    if (!a) return
    a.killReason ??= reason
    a.route = route
    a.updateStatus = route
    a.stop?.(reason)
  }

  let closing = false // app quitting: start nothing new; queued tasks stay queued for the next launch

  function enter(taskId: number, resume: boolean, correction = false) {
    kill(taskId, 'Card moved while running', false)
    const task = d.db.getTask(taskId)
    if (!resume) d.db.closeOpenRuns(taskId, 'Card moved before the question was answered')
    const col = d.db.getColumn(task.column_id)
    if (col?.is_done || col?.finish_on_enter) d.db.setTaskState(taskId, { failure_bounces: 0 })
    if (col?.trigger) d.db.enqueue(taskId, resume, null, correction)
    else if (['queued', 'running', 'waiting'].includes(task.status)) d.db.setStatus(taskId, 'idle')
    changed()
    if (col?.finish_on_enter && !col.trigger) d.onFinishColumn?.(taskId)
    pump() // also advances/starts dependents this card may have just unblocked
  }

  let advancing = false
  /**
   * Move auto-start tasks whose blockers have all resolved (session succeeded, or in a done column) from their
   * parked column to the next ⚡ column, which starts them. Checked on every queue pump, so it also catches
   * blockers that resolved earlier (e.g. before a restart).
   */
  function advanceReady() {
    if (advancing) return
    advancing = true
    try {
      for (const id of d.db.readyToAdvance()) {
        const t = d.db.getTask(id)
        const next = d.db.nextTriggerColumn(t.board_id, d.db.getColumn(t.column_id)!.position)
        d.db.setTaskState(id, { auto_start: 0 }) // once; dragging it back later leaves it alone
        if (!next) continue
        d.db.moveTask(id, next.id, Number.MAX_SAFE_INTEGER)
        enter(id, false)
      }
    } finally {
      advancing = false
    }
  }

  function pump() {
    if (closing) return
    advanceReady()
    const max = Math.max(1, d.db.getSettings().maxConcurrency)
    while (active.size < max) {
      // Skip tasks whose previous session is still shutting down, and tasks whose blockers aren't done.
      const q = d.db.queued().find((q) => !active.has(q.taskId) && !d.db.isBlocked(q.taskId))
      if (!q) break
      d.db.setStatus(q.taskId, 'running') // off the queue now, even if start() throws early
      start(q).catch((e) => console.error('session start failed', e))
    }
  }

  async function start({ taskId, resume, message, correction }: Queued) {
    let a: Active | undefined // set once the session's run exists
    // Whether a turn completed successfully since this session started. A correction resume that dies before any
    // such turn (harness error, early process exit) has no session left to continue.
    let resumeTurnCompleted = false
    const record = (event: SessionEvent) => {
      if (!a) return
      if (event.kind === 'turn_end' && event.ok) resumeTurnCompleted = true
      d.db.appendEvent(a.runId, event)
      d.push({ type: 'session', runId: a.runId, taskId, event })
    }

    try {
      const task = d.db.getTask(taskId)
      const col = d.db.getColumn(task.column_id)
      const isPrSession = task.pr_number != null
      // The user's own message (an answer, a follow-up, or a new session's instruction) runs in any column.
      const fromUser = message !== undefined
      const fresh = fromUser && !resume // "New session": the message is the instruction, nothing is resumed
      if (!col || (!col.trigger && !isPrSession && !fromUser)) { // trigger removed while queued
        d.db.setStatus(taskId, 'idle')
        return changed()
      }
      // An automatic Review -> Build bounce resumes the original builder. The failed reviewer is the newest run;
      // capture it before creating the correction's run row so its summary can be part of the first turn.
      const correctionStart = correction && !fromUser
      const failedReview = correctionStart ? d.db.listRuns(taskId)[0] : undefined
      const builder = correctionStart
        ? d.db.listRuns(taskId).find((r) => r.column_id === col.id && (!failedReview || r.id < failedReview.id))
        : undefined
      // What the card would use if this correction had to start from scratch. Computed independently of the
      // candidate builder so a user's harness/model change is never silently overridden by the old session.
      const effectiveHarness = task.harness || col.trigger?.harness ||
        (d.harnesses.find((h) => d.resolveBin(h.id)) ?? d.harnesses[0])?.id || ''
      const effectiveModel = task.model ?? (effectiveHarness === col.trigger?.harness ? col.trigger?.model ?? '' : '')
      // A correction only resumes after every compatibility check passes (see checkCorrectionCompatibility).
      let resumingCorrection = false
      let correctionReason = ''
      let handoff = ''
      // A new column = a new session. Answers, "Run again", and PR follow-ups continue the last session.
      const last = resume ? (d.db.lastRun(taskId, col.id) ?? (isPrSession || fromUser ? d.db.listRuns(taskId)[0] : undefined)) : undefined
      // The card's own harness/model wins; a model only carries over from the column (or last run) if the harness does
      // too. `||`, not `??`: a run saved without a session (a PR review guide) has harness ''. Default: the first
      // installed harness, like the pickers in the UI. A correction resumes the builder's session, so it must use the
      // builder's harness/model too; a fresh fallback uses the card's current effective harness/model.
      const harnessId = correctionStart ? effectiveHarness
        : task.harness || col.trigger?.harness || last?.harness ||
          (d.harnesses.find((h) => d.resolveBin(h.id)) ?? d.harnesses[0])?.id || ''
      let trigger = col.trigger && !fresh
        ? { ...col.trigger, harness: harnessId, model: correctionStart ? effectiveModel : task.model ?? (harnessId === col.trigger.harness ? col.trigger.model : '') }
        : { harness: harnessId, model: task.model ?? (harnessId === last?.harness ? last.model : harnessId === col.trigger?.harness ? col.trigger.model : ''), permission: 'full' as const, prompt: task.description, onSuccess: null, onFailure: null }
      // The fallback builder uses what the card would use from scratch, not the builder's saved session settings.
      const fallbackTrigger = { ...trigger }
      const { board } = d.db.getBoard(task.board_id)
      const settings = d.db.getSettings()

      const reuse = !resumingCorrection && last?.session_id && last.harness === trigger.harness ? last : undefined
      if (last && !reuse && last.ended_at === null) d.db.finishRun(last.id, false, 'Continued in a new session')
      const runId = reuse ? reuse.id : d.db.createRun({ task_id: taskId, column_id: col.id, harness: trigger.harness, model: trigger.model })
      // A new session the user started stays in its column; everything else routes like the column says.
      a = { stop: null, forceStop: null, runId, columnId: col.id, killReason: null, route: Boolean(col.trigger) || fresh, updateStatus: true, move: Boolean(col.trigger) && !fresh }
      active.set(taskId, a) // before any await, so the concurrency limit sees this task immediately
      if (reuse) { d.db.reopenRun(runId); d.db.setRunQuestion(runId, null) }
      // New work isn't merged yet; auto-start has done its job once a session runs.
      d.db.setTaskState(taskId, { merged_at: null, published_at: null, finished_at: null, merge_base: null, auto_start: 0 })
      changed()

      const harness = d.harnesses.find((h) => h.id === trigger.harness)
      if (!harness) throw new Error(`Unknown harness "${trigger.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)

      // First session: pick a branch and folder nobody else uses (task ids restart with a fresh database, and a
      // leftover baton/1-… branch or folder must not hand its old work to a new task). Later sessions reuse them.
      const branch = task.branch ?? await d.git.freeBranch(board.repo_path, `baton/${task.id}-${slug(task.title)}`)
      let worktree = task.worktree_path ?? join(d.worktreeRoot, String(board.id), String(task.id))
      for (let n = 2; !task.worktree_path && !task.branch && existsSync(worktree); n++) worktree = join(d.worktreeRoot, String(board.id), `${task.id}-${n}`)
      await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
      d.db.setTaskState(taskId, { branch, worktree_path: worktree })

      if (correctionStart) {
        // Strictly before mergeBlockers: merging a blocker moves HEAD and would look like someone else changed the
        // checkout. A reviewer is read-only, so any HEAD movement means the builder's session is no longer safe.
        const reason = await checkCorrectionCompatibility(task, builder, worktree, effectiveHarness, effectiveModel)
        if (reason) correctionReason = reason
        else {
          resumingCorrection = true
          trigger = { ...trigger, harness: builder!.harness, model: builder!.model }
          // A new run row in Build (so it is runs[0] in the UI) carrying the builder's session id.
          d.db.setRunSession(runId, builder!.session_id!)
        }
        // Before mergeBlockers: the handoff describes the previous builder's state, not blocker commits. It is ready
        // for a compatibility fallback, and also for a fallback when the stored session turns out to be gone.
        const [log, stat] = await Promise.all([
          d.git.logOneline(worktree, board.base_branch).catch(() => ''),
          d.git.diffStat(worktree, board.base_branch).catch(() => '')
        ])
        handoff = renderHandoff(builder?.summary ?? '', log, stat)
      }

      const notes = await mergeBlockers(task.blocked_by, worktree, trigger.permission === 'full', record)
      if (a.killReason) throw new Error(a.killReason)

      const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
      const artifacts = d.db.listArtifacts(taskId)
      const renderPrompt = async (t: Trigger) => render(t.prompt, {
        'task.title': task.title,
        'task.description': task.description,
        'epic.title': epic?.title ?? '',
        'epic.description': epic?.description ?? '',
        'prev.summary': d.db.lastSummary(taskId),
        'column.name': col.name,
        'board.name': board.name,
        branch,
        base: board.base_branch,
        worktree,
        diff: t.prompt.includes('{{diff}}') ? await d.git.diff(worktree, board.base_branch) : '',
        artifacts: artifacts.map((x) => `### ${x.name}\n\n${x.content}`).join('\n\n'),
        ...Object.fromEntries(artifacts.map((x) => [`artifact.${x.name}`, x.content]))
      })
      const sessionRules = (t: Trigger, h: Harness, turnNotes: string[]) =>
        (turnNotes.length ? `\n\n${turnNotes.join('\n')}` : '') + (h.promptNote?.(t.permission) ?? '') + protocol({ questions: true })
      // The same first turn for any fresh builder started as a fallback: normal Build prompt, rules, then the handoff.
      const buildFreshBuilderTurn = async (t: Trigger, h: Harness, turnNotes: string[], turnHandoff: string) =>
        `${await renderPrompt(t)}${sessionRules(t, h, turnNotes)}${turnHandoff}`
      const prompt = resumingCorrection || correctionStart ? '' : await renderPrompt(trigger)
      const rules = sessionRules(trigger, harness, notes)
      // A resumed session already knows the rules; a fresh one (nothing to resume) needs them with the answer.
      // PR sessions always get a concise draft/approval rules reminder so the gate stays active.
      const context = `Task: ${task.title}\n\n${task.description}`
      let firstTurn: string
      if (resumingCorrection) {
        // The builder already knows the task and its instructions: send only the new findings and what changed.
        const review = artifacts.find((x) => x.name === 'review.md')
        const plan = artifacts.find((x) => x.name === 'plan.md')
        // SQLite timestamps have second precision: an equal `updated_at` is the builder's own plan unless the
        // artifact was written by a later run.
        const planIsNewer = plan && (!builder!.ended_at || plan.updated_at > builder!.ended_at ||
          (plan.updated_at === builder!.ended_at && plan.run_id > builder!.id))
        const findings: string[] = []
        if (review?.content.trim()) findings.push(`### review.md\n\n${review.content.trim()}`)
        if (failedReview?.summary) findings.push(`### Failed review summary\n\n${failedReview.summary}`)
        const sections = [
          context,
          findings.length ? `Latest review findings:\n\n${findings.join('\n\n')}` : 'Latest review findings:\n\nNo findings were recorded.',
          ...(planIsNewer ? [`Plan (updated since the previous build):\n\n${plan!.content}`] : []),
          ...(notes.length ? [`Notes:\n\n${notes.join('\n')}`] : []),
          'Fix the findings listed above. Commit your changes with a clear message, then summarize what you changed.'
        ]
        firstTurn = sections.join('\n\n')
      } else if (correctionStart) {
        firstTurn = await buildFreshBuilderTurn(trigger, harness, notes, handoff)
      } else {
        firstTurn = fresh
          ? `${context}\n\nInstruction from the user:\n${message}${isPrSession ? `\n\n${PR_RULES_REMINDER}` : ''}${rules}`
          : message !== undefined
            ? (isPrSession
              ? (reuse ? `${message}\n\n${PR_RULES_REMINDER}` : `${prompt}\n\n${PR_RULES_REMINDER}${rules}\n\nFollow-up from user:\n${message}`)
              : reuse ? message
                : last?.question ? `${prompt}\n\nYou asked the user: ${last.question}\nTheir answer: ${message}${rules}`
                  : `${prompt}\n\nMessage from the user:\n${message}${rules}`)
            : (reuse ? `Run this step again on the current state of the worktree.\n\n${prompt}` : prompt + rules)
      }

      if (resumingCorrection) record({ kind: 'info', text: `Resumed builder session from run #${builder!.id}` })
      else if (correctionStart) record({ kind: 'info', text: `Started a fresh builder: ${correctionReason}` })
      record({ kind: 'info', text: `${reuse || resumingCorrection ? 'Resumed' : 'Started'} ${harness.name} session · ${trigger.model || 'default model'} · ${trigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })
      const session = startSession({
        harness, bin, cwd: worktree, model: trigger.model, permission: trigger.permission,
        resume: reuse?.session_id ?? (resumingCorrection ? builder!.session_id ?? undefined : undefined),
        firstTurn,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        onEvent: record,
        onSessionId: (id) => d.db.setRunSession(runId, id),
        onArtifact: (x) => {
          d.db.saveArtifact({ task_id: taskId, run_id: runId, column_id: col.id, ...x })
          if (x.name === PR_COMMENTS_ARTIFACT) {
            const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
            if (parsed) d.db.setPrCommentDrafts(taskId, parsed)
          }
          changed()
        }
      })
      a.stop = session.kill
      a.forceStop = session.forceKill
      if (a.killReason) session.kill(a.killReason) // killed while starting
      const result = await session.result

      // A correction resumes the builder's stored harness session. If that session is gone, the harness can fail
      // before completing a single turn. Finish that attempt quietly and try exactly one fresh builder instead.
      const missingSession = resumingCorrection && !resumeTurnCompleted && result.type === 'failed' && !a.killReason
      if (!missingSession) {
        await finish(taskId, a, result)
        return
      }
      const resumeError = result.text.trim() || 'the harness session is no longer available'
      const resumeSummary = `Could not resume builder session: ${resumeError}`
      let fallbackTurn: string
      try {
        fallbackTurn = await buildFreshBuilderTurn(fallbackTrigger, harness, notes, handoff)
      } catch (e) {
        // Keep the original resume failure as the outcome; a prompt-building error must not create another run.
        record({ kind: 'info', text: e instanceof Error ? e.message : String(e) })
        await finish(taskId, a, result)
        return
      }
      // Stop/move/delete while the fallback prompt was prepared must win over the retry.
      const resumeActive = a
      const inColumn = () => {
        try { return d.db.getTask(taskId).column_id === resumeActive.columnId } catch { return false } // deleted
      }
      const identity = !resumeActive.killReason && inColumn() ? await checkoutIdentity(taskId) : null
      if (resumeActive.killReason || !inColumn()) {
        await finish(taskId, resumeActive, result)
        return
      }
      // The failed resume belongs to the same step: record it without routing the card or counting a bounce.
      d.db.finishRun(resumeActive.runId, false, resumeSummary, identity ?? undefined)
      // One fresh builder, never a resume, so it cannot trigger this fallback again. Its own failure routes normally.
      const freshRunId = d.db.createRun({ task_id: taskId, column_id: col.id, harness: fallbackTrigger.harness, model: fallbackTrigger.model })
      a = { stop: null, forceStop: null, runId: freshRunId, columnId: col.id, killReason: null, route: Boolean(col.trigger), updateStatus: true, move: Boolean(col.trigger) }
      active.set(taskId, a)
      record({ kind: 'info', text: `${resumeSummary}. Started a fresh builder instead.` })
      record({ kind: 'info', text: `Started ${harness.name} session · ${fallbackTrigger.model || 'default model'} · ${fallbackTrigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })
      const fallbackSession = startSession({
        harness, bin, cwd: worktree, model: fallbackTrigger.model, permission: fallbackTrigger.permission,
        firstTurn: fallbackTurn,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        onEvent: record,
        onSessionId: (id) => d.db.setRunSession(freshRunId, id),
        onArtifact: (x) => {
          d.db.saveArtifact({ task_id: taskId, run_id: freshRunId, column_id: col.id, ...x })
          if (x.name === PR_COMMENTS_ARTIFACT) {
            const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
            if (parsed) d.db.setPrCommentDrafts(taskId, parsed)
          }
          changed()
        }
      })
      a.stop = fallbackSession.kill
      a.forceStop = fallbackSession.forceKill
      if (a.killReason) fallbackSession.kill(a.killReason)
      await finish(taskId, a, await fallbackSession.result)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!a) { // failed before the session existed: don't leave the card 'running' with nothing behind it
        console.error('session start failed', e)
        d.db.setStatus(taskId, 'failed')
        return changed()
      }
      record({ kind: 'info', text: msg })
      await finish(taskId, a, { type: 'failed', text: msg })
    }
  }

  /**
   * Bring blockers' work into this task's worktree: merge each blocker branch (committing a blocker's leftover
   * uncommitted work first). Runs at every session start; already-merged branches are a no-op. Returns notes for
   * the agent about anything that didn't merge cleanly.
   */
  async function mergeBlockers(blockerIds: number[], worktree: string, canResolve: boolean, record: (e: SessionEvent) => void) {
    const notes: string[] = []
    for (const b of blockerIds.map((id) => d.db.getTask(id))) {
      if (!b.branch) continue // never ran: nothing to merge
      if (b.worktree_path && !active.has(b.id) && await d.git.isDirty(b.worktree_path).catch(() => false)) {
        await d.git.commitAll(b.worktree_path, `Baton: uncommitted work from "${b.title}"`)
          .catch((e) => record({ kind: 'info', text: `Could not commit ${b.branch}'s leftover changes: ${e.message}` }))
      }
      const r = await d.git.merge(worktree, b.branch)
      if (r.ok) {
        if (r.changed) record({ kind: 'info', text: `Merged blocker branch ${b.branch} ("${b.title}")` })
      } else if (r.conflicts.length && canResolve) {
        record({ kind: 'info', text: `Merging ${b.branch} conflicted in: ${r.conflicts.join(', ')}` })
        notes.push(`Merging the branch ${b.branch} (from the finished task "${b.title}") into this worktree produced conflicts in: ${r.conflicts.join(', ')}. Resolve them and commit the merge before anything else.`)
      } else {
        if (r.conflicts.length) await d.git.abortMerge(worktree) // a read-only step can't resolve it
        record({ kind: 'info', text: `Could not merge ${b.branch}: ${r.conflicts.length ? `conflicts in ${r.conflicts.join(', ')}` : r.error}` })
        notes.push(`Note: the changes from the finished task "${b.title}" (branch ${b.branch}) could not be merged into this worktree${r.conflicts.length ? ' because they conflict' : ''}, so they are missing here.`)
      }
    }
    return notes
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

  async function finish(taskId: number, a: Active, o: Marker) {
    try {
      const current = (() => {
        try { return d.db.getTask(taskId) } catch { return undefined } // deleted mid-run
      })()
      if (o.type === 'question' && a.updateStatus && !a.killReason && current && current.column_id === a.columnId) {
        // Session stays open (ended_at NULL) until the user answers; it doesn't hold a concurrency slot.
        d.db.setRunQuestion(a.runId, o.text)
        d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
        d.notify?.('question', `Question: ${current.title}`, o.text)
      } else {
        // Keep the active slot while reading Git so Stop, a move, or a new session can cancel routing.
        const identity = await checkoutIdentity(taskId)
        const ok = o.type === 'done' && !a.killReason
        let summary = a.killReason ?? (o.type === 'question' ? 'Stopped' : o.text)
        // Re-read after the await: the card may have moved or been deleted while we were finishing. Never write a
        // status or route for a task that is gone or no longer sits in the session's column.
        const task = (() => {
          try { return d.db.getTask(taskId) } catch { return undefined }
        })()
        if (a.updateStatus && task && task.column_id === a.columnId) {
          d.db.setStatus(taskId, ok ? 'succeeded' : 'failed')
          const trigger = a.route ? d.db.getColumn(a.columnId)?.trigger : undefined
          const next = ok ? trigger?.onSuccess : trigger?.onFailure
          const nextCol = next && a.move && task.column_id === a.columnId ? d.db.getColumn(next) : undefined
          let to = nextCol?.board_id === task.board_id ? nextCol : undefined
          if (!ok && to) {
            const { maxFailureBounces } = d.db.getSettings()
            if (task.failure_bounces < maxFailureBounces) {
              d.db.setTaskState(taskId, { failure_bounces: task.failure_bounces + 1 })
            } else {
              to = undefined
              const limitMsg = `Stopped: reached failure-bounce limit (${maxFailureBounces}).`
              const event = { kind: 'info' as const, text: limitMsg }
              d.db.appendEvent(a.runId, event)
              d.push({ type: 'session', runId: a.runId, taskId, event })
              summary = summary ? `${summary}\n${limitMsg}` : limitMsg
            }
          }
          if (ok && (!to || !to.trigger || to.is_done || to.finish_on_enter)) {
            d.db.setTaskState(taskId, { failure_bounces: 0 })
          }
          d.db.finishRun(a.runId, ok, summary, identity)
          if (to) {
            // An automatic failed step bouncing into a full-auto column resumes that column's earlier session
            // (the builder), never the failing step's own session.
            const builder = !ok && to.trigger?.permission === 'full' ? d.db.lastRun(taskId, to.id) : undefined
            // Enter the correction path even without a session id: the compatibility check then starts a fresh builder.
            const correction = Boolean(builder && builder.id < a.runId)
            d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
            if (active.get(taskId) === a) active.delete(taskId)
            enter(taskId, false, correction)
          }
          // The card stops here and waits for the user, unless it moved on to another step or to a finish
          // column (the finisher notifies). Stopped by the user: they know.
          if (!a.killReason && !to?.trigger && !to?.finish_on_enter) {
            d.db.setTaskState(taskId, { attention: ok ? 'done' : 'failed' })
            d.notify?.(ok ? 'done' : 'failed', `${ok ? 'Done' : 'Failed'}: ${task.title}`, `${d.db.getColumn(a.columnId)?.name ?? ''}: ${summary}`)
          }
        } else {
          d.db.finishRun(a.runId, ok, summary, identity)
        }
      }
    } catch (e) {
      console.error('session finish failed', e) // e.g. task deleted mid-run
    } finally {
      if (active.get(taskId) === a) active.delete(taskId)
    }
    changed()
    pump()
  }

  return {
    /** A task landed in a column (moved or created): start a new session if it has a trigger. */
    onEnter: (taskId: number) => enter(taskId, false),
    /** Start a one-off session on a task (e.g. from the PRs view) in its existing worktree without requiring a column trigger. */
    startAdhoc(taskId: number, opts: { harness: string; model: string; permission: 'read' | 'full'; prompt: string }) {
      if (active.has(taskId)) return
      const harness = d.harnesses.find((h) => h.id === opts.harness)
      if (!harness) throw new Error(`Unknown harness "${opts.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)
      const task = d.db.getTask(taskId)
      if (!task.worktree_path) throw new Error('Task has no worktree')

      const runId = d.db.createRun({ task_id: taskId, column_id: task.column_id, harness: opts.harness, model: opts.model })
      const a: Active = { stop: null, forceStop: null, runId, columnId: task.column_id, killReason: null, route: false, updateStatus: true, move: false }
      active.set(taskId, a)
      if (task.status !== 'queued') d.db.setStatus(taskId, 'queued')
      d.db.setStatus(taskId, 'running')
      changed()

      const record = (e: SessionEvent) => {
        d.db.appendEvent(runId, e)
        d.push({ type: 'session', runId, taskId, event: e })
      }
      const settings = d.db.getSettings()
      const firstTurn = opts.prompt + (harness.promptNote?.(opts.permission) ?? '') + protocol({ questions: true })
      record({ kind: 'info', text: `Started ${harness.name} session · ${opts.model || 'default model'} · ${opts.permission === 'read' ? 'read-only' : 'full-auto'} · ${task.worktree_path}` })
      const session = startSession({
        harness, bin, cwd: task.worktree_path, model: opts.model, permission: opts.permission,
        firstTurn,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        onEvent: record,
        onSessionId: (id) => d.db.setRunSession(runId, id),
        onArtifact: (x) => {
          d.db.saveArtifact({ task_id: taskId, run_id: runId, column_id: task.column_id, ...x })
          if (x.name === PR_COMMENTS_ARTIFACT) {
            const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
            if (parsed) d.db.setPrCommentDrafts(taskId, parsed)
          }
          changed()
        }
      })
      a.stop = session.kill
      a.forceStop = session.forceKill
      if (a.killReason) session.kill(a.killReason)
      void session.result.then((res) => finish(taskId, a, res)).catch((e) => console.error('session finish failed', e))
    },
    /** "Run again": continue the task's last session in its current column. */
    retry: (taskId: number) => {
      d.db.setTaskState(taskId, { failure_bounces: 0 })
      enter(taskId, true)
    },
    /** Send the user's answer to the session paused on a question. */
    answer(taskId: number, text: string) {
      if (!d.db.pendingRun(taskId)) throw new Error('This task is not waiting for an answer')
      d.db.enqueue(taskId, true, text)
      changed()
      pump()
    },
    /**
     * Send a message to a card's latest session, resuming it; a running session is interrupted first (steering).
     * Works on any card that has had a session, in any column.
     */
    followUp(taskId: number, text: string) {
      const task = d.db.getTask(taskId)
      if (task.pr_number == null && !task.worktree_path && d.db.listRuns(taskId).length === 0) {
        throw new Error('This task has no session to follow up on')
      }
      if (active.has(taskId)) kill(taskId, 'Interrupted by follow-up', false)
      d.db.enqueue(taskId, true, text)
      changed()
      pump()
    },
    /** Start a fresh session on any card with the user's instruction; one still running is stopped first. */
    newSession(taskId: number, text: string) {
      if (active.has(taskId)) kill(taskId, 'Replaced by a new session', false)
      d.db.closeOpenRuns(taskId, 'Replaced by a new session')
      d.db.enqueue(taskId, false, text)
      changed()
      pump()
    },
    /** Re-check blocked tasks (e.g. after dependencies changed). */
    pump,
    /** Stop a running, queued or waiting task; it stays in its column, marked failed. */
    stop(taskId: number) {
      const { status } = d.db.getTask(taskId)
      const a = active.get(taskId)
      if (status === 'running' && a) {
        a.move = false
        return kill(taskId, 'Stopped by user', true) // the session's end marks it failed
      }
      // Queued (maybe behind its previous session, which was already told to exit and won't route it) or waiting.
      d.db.closeOpenRuns(taskId, 'Stopped by user')
      if (status === 'queued') d.db.cancelQueued(taskId)
      else if (status === 'waiting' || status === 'running') d.db.setStatus(taskId, 'failed') // running: start() died early
      changed()
    },
    /** Before deleting a task: kill its session without routing (deleting the row takes it off the queue). */
    forget(taskId: number) {
      kill(taskId, 'Task deleted', false)
    },
    /** App quitting: SIGTERM every session; `force` = SIGKILL whatever is still alive. */
    killAll({ force = false } = {}) {
      closing = true
      for (const [id, a] of active) force ? a.forceStop?.() : kill(id, 'Interrupted (app closed)', false)
    },
    activeCount: () => active.size,
    isActive: (taskId: number) => active.has(taskId)
  }
}

export type Runner = ReturnType<typeof createRunner>
