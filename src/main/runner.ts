import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Board, Column, NotifyKind, PushEvent, SessionEvent, Task, TaskBlocker, VerificationRun } from '../shared/types'
import { blockerKey, evidenceExcerpt, suggestedBlockerAction } from '../shared/blockers'
import { formatVerificationOutput, preflightChecks, regularChecks } from '../shared/verification'
import { dedupeAttachments, formatAttachmentsSection, formatUserTurn, type Attachments } from './attachments'
import type { Db } from './db'
import type { Git } from './git'
import type { Harness, HarnessAttachment } from './harnesses/types'
import { protocol, startSession, type Marker, type Spawn } from './session'
import { PR_COMMENTS_ARTIFACT, PR_RULES_REMINDER, parsePrCommentDrafts } from './prs'
import type { Verifier } from './verify'

export interface RunnerDeps {
  db: Db
  harnesses: Harness[]
  /** Runs the board's trusted checks for a verification column, preflights, and on demand. */
  verifier?: Pick<Verifier, 'run' | 'cancel'> & Partial<Pick<Verifier, 'runPreflight' | 'runRegular'>>
  git: Pick<Git, 'ensureWorktree' | 'freeBranch' | 'diff' | 'merge' | 'abortMerge' | 'isDirty' | 'commitAll' | 'headSha' | 'isAncestor'>
  spawn: Spawn
  /** Absolute path of a harness binary, or null if not installed. */
  resolveBin: (harnessId: string) => string | null
  worktreeRoot: string
  /** Persistent attachment store (optional in unit tests). */
  attachments?: Attachments
  push: (e: PushEvent) => void
  /** Desktop notification (e.g. the agent asked a question). */
  notify?: (kind: NotifyKind, title: string, body: string) => void
  /** A card entered a column with a finish action (merge / PR). */
  onFinishColumn?: (taskId: number) => void
  /** Hard cap on how long `waitForIdle` waits for a killed session to actually exit. */
  stopWaitMs?: number
}

/** Fills `{{a.b}}` placeholders; unknown ones become ''. */
export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '')
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task'

interface BaseActive {
  columnId: number
  /** False when the user moved/deleted the card mid-session: don't touch or route it afterwards. */
  route: boolean
  /** False when killed for card move/delete/follow-up interruption: don't overwrite task status. */
  updateStatus: boolean
  /** True once the task is being deleted: record/onSessionId/onArtifact become no-ops. */
  detached: boolean
}

interface AgentActive extends BaseActive {
  kind: 'agent'
  /** Kills the session process; null until it has started. */
  stop: ((reason: string) => void) | null
  forceStop: (() => void) | null
  runId: number
  /** Set when we kill the session; becomes the failure summary unless the agent already finished. */
  killReason: string | null
  /** False after Stop: set the status but keep the card in its column. */
  move: boolean
}

interface VerificationActive extends BaseActive {
  kind: 'verification'
  cancelled: boolean
  reason: string | null
}

/** Checkout/preflight work before an agent run exists. It holds a concurrency slot and can be cancelled. */
interface PreflightActive extends BaseActive {
  kind: 'preflight'
  cancelled: boolean
  reason: string | null
  /** The block this Resume attempt is retrying; restored if the attempt is cancelled. */
  previousBlocker: TaskBlocker | null
}

type Active = AgentActive | VerificationActive | PreflightActive

export function createRunner(d: RunnerDeps) {
  type Queued = ReturnType<Db['queued']>[number] // the queue is the tasks table (status 'queued')
  const active = new Map<number, Active>() // taskId → session
  const idleWaiters = new Map<number, Set<(idle: boolean) => void>>() // taskId → waiters for its session to exit

  const changed = () => d.push({ type: 'changed' })

  /** Wake every `waitForIdle` caller once the task's session has actually finished. */
  function releaseIdle(taskId: number) {
    const waiters = idleWaiters.get(taskId)
    if (!waiters) return
    idleWaiters.delete(taskId)
    for (const resolve of waiters) resolve(true)
  }

  /** Resolve true once the task has no active session; false after `ms` (a harness that ignores SIGTERM cannot hang). */
  async function waitForIdle(taskId: number, ms = d.stopWaitMs ?? 15_000): Promise<boolean> {
    if (!active.has(taskId)) return true
    return new Promise<boolean>((resolve) => {
      const waiters = idleWaiters.get(taskId) ?? new Set()
      idleWaiters.set(taskId, waiters)
      let timer: NodeJS.Timeout
      const done = (idle: boolean) => {
        clearTimeout(timer)
        waiters.delete(done)
        resolve(idle)
      }
      timer = setTimeout(() => done(false), ms)
      waiters.add(done)
    })
  }

  /**
   * Run only the board's environment gates. The fallback keeps simple test doubles (which only implement `run`)
   * usable; the real verifier always provides the subset operation.
   */
  async function runPreflight(taskId: number, board: Board): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runPreflight) return d.verifier.runPreflight(taskId)
    const ids = new Set(preflightChecks(board.verification_checks ?? []).map((check) => check.id))
    return (await d.verifier.run(taskId)).filter((run) => ids.has(run.check_id))
  }

  /** Run only the ordinary correctness checks. */
  async function runRegular(taskId: number, board: Board): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runRegular) return d.verifier.runRegular(taskId)
    const ids = new Set(regularChecks(board.verification_checks ?? []).map((check) => check.id))
    return (await d.verifier.run(taskId)).filter((run) => ids.has(run.check_id))
  }

  function kill(taskId: number, reason: string, route: boolean, updateStatus = route) {
    const a = active.get(taskId)
    if (!a) return
    a.route = route
    a.updateStatus = updateStatus
    if (a.kind === 'verification' || a.kind === 'preflight') {
      a.reason ??= reason
      a.cancelled = true
      d.verifier?.cancel(taskId)
      return
    }
    a.killReason ??= reason
    a.stop?.(reason)
  }

  /**
   * Persist an environment block and notify once per distinct blocker key. Repeated equivalent blockers only
   * update the evidence/count: no second notification and no automatic attempt.
   */
  function recordBlocker(task: Task, col: Column, board: Board, runs: VerificationRun[]): TaskBlocker | null {
    const run = runs.find((r) => r.outcome === 'environment_blocked')
    if (!run) return null
    const check = (board.verification_checks ?? []).find((c) => c.id === run.check_id)
    const output = run.output_ref ? d.db.getVerificationOutput(run.output_ref)?.content : undefined
    const evidence = evidenceExcerpt(output) ||
      `${run.check_id}: environment_blocked${run.exit_code === null ? '' : ` (exit ${run.exit_code})`}`
    const current = d.db.getTask(task.id)
    const previous = current.blocker
    const base: TaskBlocker = {
      check_id: run.check_id,
      check_name: check?.name || run.check_id,
      outcome: run.outcome,
      commit_sha: run.commit_sha,
      exit_code: run.exit_code,
      verification_run_id: run.id,
      output_ref: run.output_ref,
      evidence,
      suggested_action: suggestedBlockerAction(check),
      detected_at: new Date().toISOString(),
      occurrence_count: 1,
      notified: true
    }
    const repeated = previous !== null && blockerKey(previous) === blockerKey(base)
    const blocker: TaskBlocker = repeated
      ? { ...base, detected_at: previous.detected_at, occurrence_count: previous.occurrence_count + 1, notified: true }
      : base
    if (current.status !== 'blocked') d.db.setStatus(task.id, 'blocked')
    d.db.setTaskState(task.id, { attention: 'blocked', blocker })
    if (!repeated) {
      const exit = run.exit_code === null ? '' : ` (exit ${run.exit_code})`
      const shortEvidence = evidence.length > 100 ? `…${evidence.slice(-99)}` : evidence
      d.notify?.('blocked', `Environment blocked: ${task.title}`,
        `${col.name}: ${blocker.check_name} failed${exit}. ${shortEvidence} Suggested: ${blocker.suggested_action}`)
    }
    return blocker
  }

  /** Stop/quit during checkout or preflight: a blocked Resume returns to its paused state without a new notification. */
  function cancelPreflight(taskId: number, a: PreflightActive) {
    if (!a.updateStatus) return
    if (a.previousBlocker) {
      d.db.setStatus(taskId, 'blocked')
      d.db.setTaskState(taskId, { attention: 'blocked', blocker: a.previousBlocker })
    } else {
      d.db.setStatus(taskId, 'failed')
    }
  }

  let closing = false // app quitting: start nothing new; queued tasks stay queued for the next launch
  let paused = 0 // boards being torn down: don't start queued work until they are gone (a count: deletes can overlap)

  function enter(taskId: number, resume: boolean) {
    kill(taskId, 'Card moved while running', false)
    const task = d.db.getTask(taskId)
    if (!resume) d.db.closeOpenRuns(taskId, 'Card moved before the question was answered')
    const col = d.db.getColumn(task.column_id)
    if (col?.is_done || col?.finish_on_enter) d.db.setTaskState(taskId, { failure_bounces: 0 })
    if (col?.trigger || col?.verify) d.db.enqueue(taskId, resume)
    else if (['queued', 'running', 'waiting', 'blocked'].includes(task.status)) {
      if (task.status === 'blocked') d.db.setTaskState(taskId, { attention: null, blocker: null })
      d.db.setStatus(taskId, 'idle')
    }
    changed()
    if (col?.finish_on_enter && !col.trigger && !col.verify) d.onFinishColumn?.(taskId)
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
        const col = d.db.getColumn(t.column_id)!
        // A card parked in shared Backlog starts at its own workflow's entry, never at another lane's first stage.
        const entry = col.shared_role === 'backlog' && t.workflow_id != null ? d.db.workflowEntryColumn(t.workflow_id) : undefined
        const next = entry && (entry.trigger || entry.verify) ? entry : d.db.nextTriggerColumn(t.board_id, col.position, t.workflow_id)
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
    if (closing || paused) return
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

  async function start({ taskId, resume, message, attachmentIds = [] }: Queued) {
    // Verification columns run deterministic checks, never an agent session.
    const initial = d.db.getTask(taskId)
    const initialCol = d.db.getColumn(initial.column_id)
    if (initialCol?.verify) return startVerification(initial, initialCol)

    let a: AgentActive | undefined // set once the session's run exists
    const record = (event: SessionEvent) => {
      if (!a || a.detached) return
      if (d.db.appendEvent(a.runId, event)) d.push({ type: 'session', runId: a.runId, taskId, event })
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
      // A new column = a new session. Answers, "Run again", and PR follow-ups continue the last session.
      const last = resume ? (d.db.lastRun(taskId, col.id) ?? (isPrSession || fromUser ? d.db.listRuns(taskId)[0] : undefined)) : undefined
      // The card's own harness/model wins; a model only carries over from the column (or last run) if the harness does
      // too. `||`, not `??`: a run saved without a session (a PR review guide) has harness ''. Default: the first
      // installed harness, like the pickers in the UI.
      const harnessId = task.harness || col.trigger?.harness || last?.harness ||
        (d.harnesses.find((h) => d.resolveBin(h.id)) ?? d.harnesses[0])?.id || ''
      const trigger = col.trigger && !fresh
        ? { ...col.trigger, harness: harnessId, model: task.model ?? (harnessId === col.trigger.harness ? col.trigger.model : '') }
        : { harness: harnessId, model: task.model ?? (harnessId === last?.harness ? last.model : harnessId === col.trigger?.harness ? col.trigger.model : ''), permission: 'full' as const, prompt: task.description, onSuccess: null, onFailure: null }
      const { board } = d.db.getBoard(task.board_id)
      const settings = d.db.getSettings()

      // A write-enabled agent step must not spend tokens in a broken environment. Prepare the same checkout and
      // blocker merges a session would use, run only the environment gates, and create no run/session until they pass.
      const needsPreflight = trigger.permission === 'full' && preflightChecks(board.verification_checks ?? []).length > 0
      const previousBlocker = task.blocker
      let preflight: PreflightActive | undefined
      let prepared: { branch: string; worktree: string; notes: string[]; conflicted: boolean; events: SessionEvent[] } | undefined
      if (needsPreflight) {
        preflight = {
          kind: 'preflight', columnId: col.id, route: Boolean(col.trigger), updateStatus: true, detached: false,
          cancelled: false, reason: null, previousBlocker
        }
        active.set(taskId, preflight) // holds a concurrency slot and is cancellable before any run exists
        changed()
        const branch = task.branch ?? await d.git.freeBranch(board.repo_path, `baton/${task.id}-${slug(task.title)}`)
        let worktree = task.worktree_path ?? join(d.worktreeRoot, String(board.id), String(task.id))
        for (let n = 2; !task.worktree_path && !task.branch && existsSync(worktree); n++) worktree = join(d.worktreeRoot, String(board.id), `${task.id}-${n}`)
        await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
        d.db.setTaskState(taskId, { branch, worktree_path: worktree })
        const events: SessionEvent[] = []
        const { notes, conflicted } = await mergeBlockers(task.blocked_by, worktree, true, (event) => events.push(event))
        if (preflight.cancelled) {
          active.delete(taskId)
          releaseIdle(taskId)
          if (!preflight.detached) cancelPreflight(taskId, preflight)
          changed()
          pump()
          return
        }
        const preflightRuns = await runPreflight(taskId, board)
        if (preflight.cancelled) {
          active.delete(taskId)
          releaseIdle(taskId)
          if (!preflight.detached) cancelPreflight(taskId, preflight)
          changed()
          pump()
          return
        }
        const current = d.db.getTask(taskId)
        if (current.column_id !== col.id || current.status !== 'running') { // moved while checking
          active.delete(taskId)
          releaseIdle(taskId)
          return changed()
        }
        const failed = preflightRuns.find((run) => run.outcome !== 'passed')
        if (failed) {
          active.delete(taskId)
          releaseIdle(taskId)
          if (failed.outcome === 'environment_blocked') {
            recordBlocker(task, col, board, preflightRuns)
          } else {
            if (previousBlocker) d.db.setTaskState(taskId, { blocker: null })
            d.db.setStatus(taskId, 'failed')
            d.db.setTaskState(taskId, { attention: 'failed' })
            d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: a preflight check failed.`)
          }
          changed()
          pump()
          return
        }
        active.delete(taskId) // the agent run below takes over the slot
        if (previousBlocker) d.db.setTaskState(taskId, { blocker: null }) // fresh preflight passed
        preflight = undefined
        prepared = { branch, worktree, notes, conflicted, events }
      } else if (previousBlocker) {
        // There is nothing to gate now (e.g. the board's preflights were removed): the fresh preflight passes.
        d.db.setTaskState(taskId, { blocker: null })
      }

      const reuse = last?.session_id && last.harness === trigger.harness ? last : undefined
      if (last && !reuse && last.ended_at === null) d.db.finishRun(last.id, false, 'Continued in a new session')
      const runId = reuse ? reuse.id : d.db.createRun({ task_id: taskId, column_id: col.id, harness: trigger.harness, model: trigger.model })
      // A new session the user started stays in its column; everything else routes like the column says.
      a = { kind: 'agent', stop: null, forceStop: null, runId, columnId: col.id, killReason: null, route: Boolean(col.trigger) || fresh, updateStatus: true, move: Boolean(col.trigger) && !fresh, detached: false }
      active.set(taskId, a)
      if (reuse) { d.db.reopenRun(runId); d.db.setRunQuestion(runId, null) }
      // New work isn't merged yet; auto-start has done its job once a session runs. The card's diff baseline
      // (`merge_base`) is deliberately kept: it is the immutable point its own changes are measured from.
      d.db.setTaskState(taskId, { merged_at: null, published_at: null, finished_at: null, auto_start: 0 })
      changed()

      const harness = d.harnesses.find((h) => h.id === trigger.harness)
      if (!harness) throw new Error(`Unknown harness "${trigger.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)

      // First session: pick a branch and folder nobody else uses (task ids restart with a fresh database, and a
      // leftover baton/1-… branch or folder must not hand its old work to a new task). Later sessions reuse them.
      let branch: string
      let worktree: string
      let notes: string[]
      let conflicted: boolean
      if (prepared) {
        branch = prepared.branch
        worktree = prepared.worktree
        notes = prepared.notes
        conflicted = prepared.conflicted
        for (const event of prepared.events) record(event) // merge notes happened before the run existed
      } else {
        branch = task.branch ?? await d.git.freeBranch(board.repo_path, `baton/${task.id}-${slug(task.title)}`)
        worktree = task.worktree_path ?? join(d.worktreeRoot, String(board.id), String(task.id))
        for (let n = 2; !task.worktree_path && !task.branch && existsSync(worktree); n++) worktree = join(d.worktreeRoot, String(board.id), `${task.id}-${n}`)
        await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
        d.db.setTaskState(taskId, { branch, worktree_path: worktree })
        const merged = await mergeBlockers(task.blocked_by, worktree, trigger.permission === 'full', record)
        notes = merged.notes
        conflicted = merged.conflicted
      }
      if (a.killReason) throw new Error(a.killReason)
      // The card's immutable diff baseline: the worktree as prepared (base plus cleanly merged blocker context). It is
      // recorded once and kept, so the card's own changes accumulate across sessions while inherited blocker work
      // stays out. A baseline that no longer exists / no longer contains this worktree is replaced with the current
      // worktree state, never compared against a moving merge-base (which could expose unrelated changes).
      const baseline = await ensureBaseline(taskId, board.repo_path, worktree, conflicted)

      const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
      const artifacts = d.db.listArtifacts(taskId)
      const taskAtts = d.attachments?.resolveTask(taskId) ?? []
      const epicAtts = task.epic_id ? (d.attachments?.resolveEpic(task.epic_id) ?? []) : []
      const msgAtts = attachmentIds.length ? (d.attachments?.resolveByIds(attachmentIds) ?? []) : []
      const contextAtts = dedupeAttachments(epicAtts, taskAtts)
      // For a resumed session, only task/epic attachments not yet sent in this run's transcript are new.
      const sentInReuse = reuse ? new Set(d.db.sentAttachmentIds(reuse.id)) : null
      const newContextAtts = sentInReuse ? contextAtts.filter((a) => !sentInReuse.has(a.id)) : contextAtts
      const taskAttSection = formatAttachmentsSection('Attached files for this task', taskAtts)
      const epicAttSection = formatAttachmentsSection('Attached files for this epic', epicAtts)
      const addDirs = d.attachments?.readDirs(taskId, task.epic_id)
      let prompt = render(trigger.prompt, {
        'task.title': task.title,
        'task.description': task.description,
        'task.attachments': taskAttSection,
        'epic.title': epic?.title ?? '',
        'epic.description': epic?.description ?? '',
        'epic.attachments': epicAttSection,
        'prev.summary': d.db.lastSummary(taskId),
        // Latest non-passing checks for this card only; empty once they pass or when there is no evidence.
        'verification.output': formatVerificationOutput({
          checks: board.verification_checks ?? [],
          evidence: d.db.listTaskVerificationEvidence(taskId)
        }),
        'column.name': col.name,
        'board.name': board.name,
        branch,
        base: board.base_branch,
        worktree,
        diff: trigger.prompt.includes('{{diff}}') ? await d.git.diff(worktree, board.base_branch, baseline ? { from: baseline } : undefined) : '',
        artifacts: artifacts.map((x) => `### ${x.name}\n\n${x.content}`).join('\n\n'),
        ...Object.fromEntries(artifacts.map((x) => [`artifact.${x.name}`, x.content]))
      })
      if (taskAttSection && !trigger.prompt.includes('{{task.attachments}}')) prompt += `\n\n${taskAttSection}`
      if (epicAttSection && !trigger.prompt.includes('{{epic.attachments}}')) prompt += `\n\n${epicAttSection}`
      const rules = (notes.length ? `\n\n${notes.join('\n')}` : '') + (harness.promptNote?.(trigger.permission) ?? '') + protocol({ questions: true })
      // A resumed session already knows the rules; a fresh one (nothing to resume) needs them with the answer.
      // PR sessions always get a concise draft/approval rules reminder so the gate stays active.
      const context = formatUserTurn(`Task: ${task.title}\n\n${task.description}`, contextAtts)
      const newContextSection = reuse ? formatAttachmentsSection('Newly attached files', newContextAtts) : ''
      const rawUserTurnText = message !== undefined ? formatUserTurn(message, msgAtts) : ''
      const userTurnText = newContextSection
        ? (rawUserTurnText ? `${rawUserTurnText}\n\n${newContextSection}` : newContextSection)
        : rawUserTurnText
      const firstTurn = fresh
        ? `${context}\n\nInstruction from the user:\n${userTurnText}${isPrSession ? `\n\n${PR_RULES_REMINDER}` : ''}${rules}`
        : message !== undefined
          ? (isPrSession
            ? (reuse ? `${userTurnText}\n\n${PR_RULES_REMINDER}` : `${prompt}\n\n${PR_RULES_REMINDER}${rules}\n\nFollow-up from user:\n${userTurnText}`)
            : reuse ? userTurnText
              : last?.question ? `${prompt}\n\nYou asked the user: ${last.question}\nTheir answer: ${userTurnText}${rules}`
                : `${prompt}\n\nMessage from the user:\n${userTurnText}${rules}`)
          : (reuse ? `Run this step again on the current state of the worktree.\n\n${prompt}` : prompt + rules)
      const firstTurnAttachments: HarnessAttachment[] =
        reuse ? dedupeAttachments(newContextAtts, msgAtts) : dedupeAttachments(contextAtts, msgAtts)

      record({ kind: 'info', text: `${reuse ? 'Resumed' : 'Started'} ${harness.name} session · ${trigger.model || 'default model'} · ${trigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })
      const session = startSession({
        harness, bin, cwd: worktree, model: trigger.model, permission: trigger.permission,
        resume: reuse?.session_id ?? undefined,
        addDirs,
        firstTurn,
        firstTurnAttachments,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        onEvent: record,
        onSessionId: (id) => { if (!a?.detached) d.db.setRunSession(runId, id) },
        onArtifact: (x) => {
          if (a?.detached) return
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
      finish(taskId, a, await session.result)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!a) { // failed before the session existed: don't leave the card 'running' with nothing behind it
        console.error('session start failed', e)
        const pending = active.get(taskId)
        if (pending?.kind === 'preflight') {
          active.delete(taskId)
          if (pending.cancelled) cancelPreflight(taskId, pending)
          else if (pending.previousBlocker) {
            d.db.setStatus(taskId, 'blocked')
            d.db.setTaskState(taskId, { attention: 'blocked', blocker: pending.previousBlocker })
          } else d.db.setStatus(taskId, 'failed')
          changed()
          pump()
          return
        }
        d.db.setStatus(taskId, 'failed')
        return changed()
      }
      record({ kind: 'info', text: msg })
      finish(taskId, a, { type: 'failed', text: msg })
    }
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
      if (b.worktree_path && !active.has(b.id) && await d.git.isDirty(b.worktree_path).catch(() => false)) {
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

  /** Record an app note on the task's latest session, when it has one. */
  function appendTaskInfo(taskId: number, text: string) {
    const [run] = d.db.listRuns(taskId)
    if (!run) return
    const event = { kind: 'info' as const, text }
    d.db.appendEvent(run.id, event)
    d.push({ type: 'session', runId: run.id, taskId, event })
  }

  /**
   * Run a verification column: prepare the task's own checkout, merge blocker work without an agent resolving
   * conflicts, then run every configured board check. The result is deterministic and routes only when not cancelled.
   */
  async function startVerification(task: Task, col: Column) {
    const taskId = task.id
    if (!d.verifier) {
      d.db.setStatus(taskId, 'failed')
      d.db.setTaskState(taskId, { attention: 'failed' })
      return changed()
    }
    const a: VerificationActive = {
      kind: 'verification', columnId: col.id, route: true, updateStatus: true, detached: false, cancelled: false, reason: null
    }
    active.set(taskId, a) // before any checkout work, so stop/quit can cancel it
    changed()

    try {
      const { board } = d.db.getBoard(task.board_id)
      // Same collision-safe branch/folder naming as an agent session: this task's first run may be verification.
      const branch = task.branch ?? await d.git.freeBranch(board.repo_path, `baton/${task.id}-${slug(task.title)}`)
      let worktree = task.worktree_path ?? join(d.worktreeRoot, String(board.id), String(task.id))
      for (let n = 2; !task.worktree_path && !task.branch && existsSync(worktree); n++) worktree = join(d.worktreeRoot, String(board.id), `${task.id}-${n}`)
      await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
      d.db.setTaskState(taskId, { branch, worktree_path: worktree })
      if (a.cancelled) return finishVerification(taskId, a, { runs: [], error: a.reason ?? 'Verification cancelled' })

      const fresh = d.db.getTask(taskId)
      // A deterministic step cannot ask an agent to resolve conflicts, so a conflicting blocker merge is aborted.
      await mergeBlockers(fresh.blocked_by, worktree, false, () => {})
      if (a.cancelled) return finishVerification(taskId, a, { runs: [], error: a.reason ?? 'Verification cancelled' })

      const checks = board.verification_checks ?? []
      let runs: VerificationRun[]
      if (preflightChecks(checks).length > 0) {
        // Environment gates first; a failure stops before any correctness check can run or bounce the card.
        runs = await runPreflight(taskId, board)
        if (a.cancelled) d.verifier.cancel(taskId)
        if (a.cancelled) return finishVerification(taskId, a, { runs, error: a.reason ?? 'Verification cancelled' })
        if (runs.some((run) => run.outcome !== 'passed')) return finishVerification(taskId, a, { runs })
        if (fresh.blocker) d.db.setTaskState(taskId, { blocker: null }) // the fresh preflight passed
        const regular = await runRegular(taskId, board)
        if (a.cancelled) d.verifier.cancel(taskId)
        runs = [...runs, ...regular]
      } else {
        if (fresh.blocker) d.db.setTaskState(taskId, { blocker: null })
        const pending = d.verifier.run(taskId)
        if (a.cancelled) d.verifier.cancel(taskId) // stopped between the last check and the verifier registering
        runs = await pending
      }
      finishVerification(taskId, a, { runs })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      finishVerification(taskId, a, { runs: [], error: a.cancelled ? (a.reason ?? msg) : msg })
    }
  }

  /** Classify persisted verification evidence and route exactly once. Environment problems never bounce. */
  function finishVerification(taskId: number, a: VerificationActive, o: { runs: VerificationRun[]; error?: string }) {
    const wasActive = active.get(taskId) === a
    if (wasActive) {
      active.delete(taskId)
      releaseIdle(taskId)
    }
    if (a.detached) {
      changed()
      pump()
      return
    }
    try {
      const task = d.db.getTask(taskId)
      if (a.cancelled) {
        // Stop marks it failed in place; a blocked Resume returns to its paused state; a card move/quit must not
        // overwrite its new stage.
        if (a.updateStatus && task.status === 'running') {
          if (task.blocker) {
            d.db.setStatus(taskId, 'blocked')
            d.db.setTaskState(taskId, { attention: 'blocked' })
          } else d.db.setStatus(taskId, 'failed')
        }
        return
      }
      const col = d.db.getColumn(a.columnId)
      if (!col || task.column_id !== a.columnId) return // moved away without a cancellation: never route the old stage
      if (o.error) {
        if (task.blocker) {
          // A Resume attempt that could not complete (checkout/verifier error) stays paused, with its evidence.
          d.db.setStatus(taskId, 'blocked')
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else {
          d.db.setStatus(taskId, 'failed')
          d.db.setTaskState(taskId, { attention: 'failed' })
          d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: ${o.error}`)
        }
        return
      }

      const board = d.db.getBoard(task.board_id).board
      const checks = board.verification_checks ?? []
      const latest = new Map<string, VerificationRun>()
      for (const run of o.runs) latest.set(run.check_id, run)
      // Only an explicit environment_blocked outcome is an environment block. A regular failed check stays a failure.
      const environmentBlocked = o.runs.some((run) => run.outcome === 'environment_blocked')
      const requiredPassed = regularChecks(checks).filter((check) => check.required).every((check) => {
        const run = latest.get(check.id)
        return !!run && run.outcome === 'passed' && !run.worktree_dirty
      })
      const verify = col.verify

      if (environmentBlocked) {
        // The checks could not run here at all: this is not a code failure and must not consume a bounce.
        recordBlocker(task, col, board, o.runs)
      } else if (requiredPassed) {
        if (task.blocker) d.db.setTaskState(taskId, { blocker: null })
        d.db.setStatus(taskId, 'succeeded')
        const next = verify?.onSuccess ? d.db.getColumn(verify.onSuccess) : undefined
        const to = next?.board_id === task.board_id ? next : undefined
        if (!to || (!to.trigger && !to.verify) || to.is_done || to.finish_on_enter) {
          d.db.setTaskState(taskId, { failure_bounces: 0 })
        }
        if (to) {
          d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
          enter(taskId, false)
        }
        if (!to || (!to.trigger && !to.verify && !to.finish_on_enter)) {
          d.db.setTaskState(taskId, { attention: 'done' })
          d.notify?.('done', `Done: ${task.title}`, `${col.name}: all required verification checks passed.`)
        }
      } else {
        if (task.blocker) d.db.setTaskState(taskId, { blocker: null })
        d.db.setStatus(taskId, 'failed')
        const next = verify?.onFailure ? d.db.getColumn(verify.onFailure) : undefined
        let to = next?.board_id === task.board_id ? next : undefined
        if (to) {
          const { maxFailureBounces } = d.db.getSettings()
          if (task.failure_bounces < maxFailureBounces) {
            d.db.setTaskState(taskId, { failure_bounces: task.failure_bounces + 1 })
          } else {
            to = undefined
            appendTaskInfo(taskId, `Stopped: reached failure-bounce limit (${maxFailureBounces}).`)
          }
        }
        if (to) {
          d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
          enter(taskId, false)
        }
        if (!to || (!to.trigger && !to.verify && !to.finish_on_enter)) {
          d.db.setTaskState(taskId, { attention: 'failed' })
          d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: verification checks failed.`)
        }
      }
    } catch (e) {
      console.error('verification finish failed', e) // e.g. task deleted mid-run
    } finally {
      changed()
      pump()
    }
  }

  function finish(taskId: number, a: AgentActive, o: Marker) {
    const wasActive = active.get(taskId) === a
    if (wasActive) {
      active.delete(taskId)
      releaseIdle(taskId)
    }
    if (a.detached) {
      // The task's rows are being (or have been) cascade-deleted: touch no DB row, route nothing, notify nobody.
      changed()
      pump()
      return
    }
    try {
      if (o.type === 'question' && a.updateStatus && !a.killReason) {
        // Session stays open (ended_at NULL) until the user answers; it doesn't hold a concurrency slot.
        d.db.setRunQuestion(a.runId, o.text)
        d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
        d.notify?.('question', `Question: ${d.db.getTask(taskId).title}`, o.text)
      } else {
        const ok = o.type === 'done'
        let summary = o.type === 'question' ? (a.killReason ?? 'Stopped') : o.text
        if (a.updateStatus) {
          const task = d.db.getTask(taskId)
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
              if (d.db.appendEvent(a.runId, event)) d.push({ type: 'session', runId: a.runId, taskId, event })
              summary = summary ? `${summary}\n${limitMsg}` : limitMsg
            }
          }
          if (ok && (!to || (!to.trigger && !to.verify) || to.is_done || to.finish_on_enter)) {
            d.db.setTaskState(taskId, { failure_bounces: 0 })
          }
          d.db.finishRun(a.runId, ok, summary)
          if (to) {
            d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
            enter(taskId, false)
          }
          // The card stops here and waits for the user, unless it moved on to another step or to a finish
          // column (the finisher notifies). Stopped by the user: they know.
          if (!a.killReason && !to?.trigger && !to?.verify && !to?.finish_on_enter) {
            d.db.setTaskState(taskId, { attention: ok ? 'done' : 'failed' })
            d.notify?.(ok ? 'done' : 'failed', `${ok ? 'Done' : 'Failed'}: ${task.title}`, `${d.db.getColumn(a.columnId)?.name ?? ''}: ${summary}`)
          }
        } else {
          d.db.finishRun(a.runId, ok, summary)
        }
      }
    } catch (e) {
      console.error('session finish failed', e) // e.g. task deleted mid-run
    }
    changed()
    pump()
  }

  return {
    /** A task landed in a column (moved or created): start a new session if it has a trigger. */
    onEnter: (taskId: number) => enter(taskId, false),
    /**
     * Start a PR card's first session (the PRs view's "Start session"). It goes through the queue like any other
     * session, so it respects the concurrency limit and a board teardown; `start` runs it with the card's
     * harness/model, full-auto, on the card's description (the PR seed prompt), in its existing worktree.
     */
    startAdhoc(taskId: number) {
      if (active.has(taskId)) return
      d.db.enqueue(taskId, false)
      changed()
      pump()
    },
    /** "Run again": continue the task's last session in its current column. Never a way out of a block. */
    retry: (taskId: number) => {
      if (d.db.getTask(taskId).status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      d.db.setTaskState(taskId, { failure_bounces: 0 })
      enter(taskId, true)
    },
    /**
     * Explicitly resume a blocked card: queue it normally (dependencies and concurrency still apply) and let the
     * normal start path rerun preflight from scratch. The blocker and bounce count are preserved until it passes.
     */
    resumeBlocked(taskId: number) {
      const task = d.db.getTask(taskId)
      if (task.status !== 'blocked') throw new Error('This card is not environment-blocked')
      d.db.enqueue(taskId, true)
      changed()
      pump()
    },
    /** Send the user's answer to the session paused on a question. */
    answer(taskId: number, text: string, attachmentIds: number[] = []) {
      if (!d.db.pendingRun(taskId)) throw new Error('This task is not waiting for an answer')
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      d.db.enqueue(taskId, true, text, attachmentIds)
      changed()
      pump()
    },
    /**
     * Send a message to a card's latest session, resuming it; a running session is interrupted first (steering).
     * Works on any card that has had a session, in any column.
     */
    followUp(taskId: number, text: string, attachmentIds: number[] = []) {
      const task = d.db.getTask(taskId)
      if (task.status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      if (task.pr_number == null && !task.worktree_path && d.db.listRuns(taskId).length === 0) {
        throw new Error('This task has no session to follow up on')
      }
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      if (active.has(taskId)) kill(taskId, 'Interrupted by follow-up', false)
      d.db.enqueue(taskId, true, text, attachmentIds)
      changed()
      pump()
    },
    /** Start a fresh session on any card with the user's instruction; one still running is stopped first. */
    newSession(taskId: number, text: string, attachmentIds: number[] = []) {
      if (d.db.getTask(taskId).status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      if (active.has(taskId)) kill(taskId, 'Replaced by a new session', false)
      d.db.closeOpenRuns(taskId, 'Replaced by a new session')
      d.db.enqueue(taskId, false, text, attachmentIds)
      changed()
      pump()
    },
    /** Re-check blocked tasks (e.g. after dependencies changed). */
    pump,
    /** Stop the queue while a board is torn down so queued tasks on it can't start mid-delete. */
    pause: () => { paused++ },
    resume: () => { paused-- },
    /** True once the task has no active session; bounded by `stopWaitMs` so a stuck harness can't hang a delete. */
    waitForIdle,
    /** Stop a running, queued or waiting task; it stays in its column, marked failed (or blocked on a Resume). */
    stop(taskId: number) {
      const task = d.db.getTask(taskId)
      const { status } = task
      const a = active.get(taskId)
      if (status === 'running' && a) {
        if (a.kind === 'agent') {
          a.move = false
          return kill(taskId, 'Stopped by user', true) // the session's end marks it failed
        }
        return kill(taskId, 'Stopped by user', false, true) // cancel checks/preflight, mark in place
      }
      // Queued (maybe behind its previous session, which was already told to exit and won't route it) or waiting.
      d.db.closeOpenRuns(taskId, 'Stopped by user')
      if (status === 'queued') {
        if (task.blocker) {
          d.db.setStatus(taskId, 'blocked') // stopping a queued Resume returns to the paused state
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else d.db.setStatus(taskId, 'idle')
      } else if (status === 'waiting') d.db.setStatus(taskId, 'failed')
      else if (status === 'running') {
        if (task.blocker) {
          d.db.setStatus(taskId, 'blocked')
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else d.db.setStatus(taskId, 'failed') // running: start() died early
      }
      changed()
    },
    /** Before deleting a task: detach its session from the database, then kill it without routing. */
    forget(taskId: number) {
      const a = active.get(taskId)
      if (a) a.detached = true // stop every DB write before any row is cascade-deleted
      // A queued follow-up would otherwise start a fresh, undetached session as soon as this one exits.
      if (d.db.getTask(taskId).status === 'queued') d.db.setStatus(taskId, 'idle')
      kill(taskId, 'Task deleted', false)
    },
    /** App quitting: SIGTERM every session; `force` = SIGKILL whatever is still alive. */
    killAll({ force = false } = {}) {
      closing = true
      for (const [id, a] of active) {
        if (a.kind === 'verification' || a.kind === 'preflight') kill(id, 'Interrupted (app closed)', false)
        else if (force) a.forceStop?.()
        else kill(id, 'Interrupted (app closed)', false)
      }
    },
    activeCount: () => active.size,
    isActive: (taskId: number) => active.has(taskId)
  }
}

export type Runner = ReturnType<typeof createRunner>
