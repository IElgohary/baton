import type { Board, Column, Task } from '../../shared/board/types'
import type { SessionEvent } from '../../shared/execution/types'
import { blockerKey, evidenceExcerpt, suggestedBlockerAction } from '../../shared/verification/blockers'
import type { TaskBlocker, VerificationRun } from '../../shared/verification/types'
import { columnScript, preflightScripts, regularScripts, resolveScriptSelection } from '../../shared/verification/verification'
import type { Checkout } from './checkout'
import type { PreflightActive, VerificationActive } from './active'
import type { Core } from './runner'
import { decideRoute, limitMessage, type Routes } from './routing'

/** The board's scripts: the environment gates and ordinary checks a column or preflight can select. */
export const scriptsOf = (board: Board) => board.scripts ?? board.verification_checks ?? []

export type PreflightGate =
  | { status: 'stopped' }
  | {
    status: 'passed'
    preflight: PreflightActive
    branch: string
    worktree: string
    notes: string[]
    conflicted: boolean
    events: SessionEvent[]
  }

export interface ScriptStep {
  /** Stop/quit during checkout or preflight: a blocked Resume returns to its paused state without a new notification. */
  cancelPreflight: (taskId: number, a: PreflightActive) => void
  /** Drop a cancelled preflight entry, restore its status and let the queue move on. */
  abandonPreflight: (taskId: number, a: PreflightActive) => void
  /**
   * Checkout, blocker merges and the environment gates, before any run exists. The preflight entry holds a slot from
   * its first line. Returns `passed` only while the entry is still registered and not cancelled; otherwise it has
   * already done every write and wake-up the outcome needs.
   */
  preflightGate: (
    task: Task, col: Column, board: Board, prepareCorrection: (worktree: string) => Promise<void>
  ) => Promise<PreflightGate>
  startScriptColumn: (task: Task, col: Column) => Promise<void>
}

/**
 * Script columns and preflight gates: deterministic checks run in the task's own checkout, with no agent session.
 * Environment problems are recorded as blockers and never bounce the card.
 */
export function createScriptStep(core: Core, checkout: Checkout): ScriptStep {
  const { d, registry, changed, pump } = core
  const enter = (taskId: number, resume: boolean) => core.enter(taskId, resume)

  async function runPreflight(taskId: number, board: Board): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runPreflight) return d.verifier.runPreflight(taskId)
    const ids = new Set(preflightScripts(scriptsOf(board)).map((script) => script.id))
    return (await d.verifier.run(taskId)).filter((run) => ids.has(run.check_id))
  }

  /** Run only the ordinary scripts. */
  async function runRegular(taskId: number, board: Board): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runRegular) return d.verifier.runRegular(taskId)
    const ids = new Set(regularScripts(scriptsOf(board)).map((script) => script.id))
    return (await d.verifier.run(taskId)).filter((run) => ids.has(run.check_id))
  }

  /**
   * Run a script column's selected scripts. The real verifier owns preflight ordering and blocking; a simple test
   * double that only implements `run` is filtered down to the same selection.
   */
  async function runScriptSelection(taskId: number, board: Board, scriptIds?: string[]): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runScripts) return d.verifier.runScripts(taskId, scriptIds)
    const scripts = scriptsOf(board)
    const selected = resolveScriptSelection(scripts, scriptIds === undefined ? null : { scriptIds })
    const ids = new Set(selected.map((script) => script.id))
    const gateIds = new Set(preflightScripts(scripts).map((script) => script.id))
    // A double that implements the subset operations still gets the same preflight-before-work ordering.
    if (d.verifier.runPreflight || d.verifier.runRegular) {
      const preflight = await runPreflight(taskId, board)
      if (preflight.some((run) => run.outcome !== 'passed')) return preflight
      const regular = await runRegular(taskId, board)
      return [...preflight, ...regular.filter((run) => ids.has(run.check_id))]
    }
    const runs = await d.verifier.run(taskId)
    // Legacy doubles return only the runs for the configured board; keep them when no script ids are known.
    return ids.size || scripts.length ? runs.filter((run) => ids.has(run.check_id) || gateIds.has(run.check_id)) : runs
  }

  /**
   * Persist an environment block and notify once per distinct blocker key. Repeated equivalent blockers only
   * update the evidence/count: no second notification and no automatic attempt.
   */
  function recordBlocker(task: Task, col: Column, board: Board, runs: VerificationRun[]): TaskBlocker | null {
    const run = runs.find((r) => r.outcome === 'environment_blocked')
    if (!run) return null
    const check = scriptsOf(board).find((c) => c.id === run.check_id)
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

  function cancelPreflight(taskId: number, a: PreflightActive) {
    if (!a.updateStatus) return
    if (a.previousBlocker) {
      d.db.setStatus(taskId, 'blocked')
      d.db.setTaskState(taskId, { attention: 'blocked', blocker: a.previousBlocker })
    } else {
      d.db.setStatus(taskId, 'failed')
    }
  }

  function abandonPreflight(taskId: number, a: PreflightActive) {
    registry.remove(taskId, a)
    if (!a.detached) cancelPreflight(taskId, a)
    changed()
    pump()
  }

  async function preflightGate(
    task: Task, col: Column, board: Board, prepareCorrection: (worktree: string) => Promise<void>
  ): Promise<PreflightGate> {
    const taskId = task.id
    const previousBlocker = task.blocker
    const preflight: PreflightActive = {
      kind: 'preflight', columnId: col.id, route: Boolean(col.trigger), updateStatus: true, detached: false,
      cancelled: false, reason: null, previousBlocker
    }
    registry.add(taskId, preflight) // holds a concurrency slot and is cancellable before any run exists
    changed()
    let branch: string
    let worktree: string
    try {
      ;({ branch, worktree } = await checkout.prepareNames(task, board))
    } catch (e) {
      preflight.route = false // a collision is not a step failure: don't bounce the card to onFailure
      throw e
    }
    await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
    d.db.setTaskState(taskId, { branch, worktree_path: worktree })
    await prepareCorrection(worktree)
    const events: SessionEvent[] = []
    const { notes, conflicted } = await checkout.mergeBlockers(task.uses_epic_context ? [] : task.blocked_by, worktree, true, (event) => events.push(event))
    if (preflight.cancelled) {
      abandonPreflight(taskId, preflight)
      return { status: 'stopped' }
    }
    const preflightRuns = await runPreflight(taskId, board)
    if (preflight.cancelled) {
      abandonPreflight(taskId, preflight)
      return { status: 'stopped' }
    }
    const current = d.db.getTask(taskId)
    if (current.column_id !== col.id || current.status !== 'running') { // moved while checking
      registry.remove(taskId, preflight)
      changed()
      return { status: 'stopped' }
    }
    const failed = preflightRuns.find((run) => run.outcome !== 'passed')
    if (failed) {
      registry.remove(taskId, preflight)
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
      return { status: 'stopped' }
    }
    if (previousBlocker) d.db.setTaskState(taskId, { blocker: null }) // fresh preflight passed
    return { status: 'passed', preflight, branch, worktree, notes, conflicted, events }
  }

  /**
   * Run a script column: prepare the task's own checkout, merge blocker work without an agent resolving conflicts,
   * then run the column's selected board scripts (preflights first). Deterministic; routes only when not cancelled.
   */
  async function startScriptColumn(task: Task, col: Column) {
    const taskId = task.id
    if (!d.verifier) {
      d.db.setStatus(taskId, 'failed')
      d.db.setTaskState(taskId, { attention: 'failed' })
      return changed()
    }
    const a: VerificationActive = {
      kind: 'verification', columnId: col.id, route: true, updateStatus: true, detached: false, cancelled: false, reason: null
    }
    registry.add(taskId, a) // before any checkout work, so stop/quit can cancel it
    changed()

    try {
      const { board } = d.db.getBoard(task.board_id)
      // Same collision-safe branch/folder naming as an agent session: this task's first run may be a script column.
      const { branch, worktree } = await checkout.prepareNames(task, board)
      await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
      d.db.setTaskState(taskId, { branch, worktree_path: worktree })
      if (a.cancelled) return finishVerification(taskId, a, { runs: [], error: a.reason ?? 'Script column cancelled' })

      const fresh = d.db.getTask(taskId)
      // A deterministic step cannot ask an agent to resolve conflicts, so a conflicting blocker merge is aborted.
      await checkout.mergeBlockers(fresh.uses_epic_context ? [] : fresh.blocked_by, worktree, false, () => {})
      if (a.cancelled) return finishVerification(taskId, a, { runs: [], error: a.reason ?? 'Script column cancelled' })

      const script = columnScript(col)
      if (!script) return finishVerification(taskId, a, { runs: [], error: 'This column has no script step' })
      // Keep any previous blocker until this run produces evidence: an equivalent environment block then increments
      // its occurrence count instead of notifying again, and a pass/failure clears it in finishVerification below.
      const pending = runScriptSelection(taskId, board, script.scriptIds)
      if (a.cancelled) d.verifier.cancel(taskId) // stopped between the last script and the verifier registering
      const runs = await pending
      finishVerification(taskId, a, { runs })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      finishVerification(taskId, a, { runs: [], error: a.cancelled ? (a.reason ?? msg) : msg })
    }
  }

  /** Classify a script column's persisted evidence and route exactly once. Environment problems never bounce. */
  function finishVerification(taskId: number, a: VerificationActive, o: { runs: VerificationRun[]; error?: string }) {
    registry.remove(taskId, a)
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
      const scripts = scriptsOf(board)
      const script: Routes & { scriptIds?: string[] } = columnScript(col) ?? { onSuccess: null, onFailure: null }
      const selected = resolveScriptSelection(scripts, script)
      const selectedIds = new Set(selected.map((item) => item.id))
      const latest = new Map<string, VerificationRun>()
      for (const run of o.runs) latest.set(run.check_id, run)
      // Only an explicit environment_blocked outcome is an environment block. A regular failed script stays a failure.
      const environmentBlocked = o.runs.some((run) => run.outcome === 'environment_blocked')
      // A legacy verify column (no scriptIds) runs every non-preflight script, exactly as before. An explicit
      // subset is judged only on its own scripts; unrelated board-wide required scripts are the finish gate's job.
      const passed = selectedIds.size > 0
        ? selected.every((item) => latest.get(item.id)?.outcome === 'passed')
        : script.scriptIds !== undefined
          ? true // an explicit empty selection is vacuously complete
          : o.runs.length > 0
            ? o.runs.every((run) => run.outcome === 'passed')
            : true

      if (environmentBlocked) {
        // The scripts could not run here at all: this is not a code failure and must not consume a bounce.
        recordBlocker(task, col, board, o.runs)
        return
      }
      const limit = d.db.getSettings().maxFailureBounces
      const decision = decideRoute({
        ok: passed, routes: script, current: task, bounces: task.failure_bounces, limit,
        column: (id) => d.db.getColumn(id)
      })
      if (passed) {
        if (task.blocker) d.db.setTaskState(taskId, { blocker: null })
        d.db.setStatus(taskId, 'succeeded')
      } else {
        if (task.blocker) d.db.setTaskState(taskId, { blocker: null })
        d.db.setStatus(taskId, 'failed')
      }
      if (decision.bounces !== null) d.db.setTaskState(taskId, { failure_bounces: decision.bounces })
      if (decision.limitReached) recordTaskInfo(taskId, limitMessage(limit))
      if (decision.target) {
        d.db.moveTask(taskId, decision.target.id, Number.MAX_SAFE_INTEGER)
        enter(taskId, false)
      }
      if (decision.rests) {
        if (passed) {
          d.db.setTaskState(taskId, { attention: 'done' })
          d.notify?.('done', `Done: ${task.title}`, `${col.name}: all selected scripts passed.`)
        } else {
          d.db.setTaskState(taskId, { attention: 'failed' })
          d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: scripts failed.`)
        }
      }
    } catch (e) {
      console.error('script column finish failed', e) // e.g. task deleted mid-run
    } finally {
      changed()
      pump()
    }
  }

  /** Record an app note on the task's latest session, when it has one. */
  function recordTaskInfo(taskId: number, text: string) {
    const [run] = d.db.listRuns(taskId)
    if (!run) return
    const event = { kind: 'info' as const, text }
    d.db.appendEvent(run.id, event)
    d.push({ type: 'session', runId: run.id, taskId, event })
  }

  return { cancelPreflight, abandonPreflight, preflightGate, startScriptColumn }
}
