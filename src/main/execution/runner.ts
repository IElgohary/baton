import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { type SessionSpec } from './session'
import { type SessionBrowser } from './session-browser'
import { renderEpicBackground, renderEpicContext } from './epicContext'
import { isReviewStage } from './review-context'
import { type PrReviewEvidence } from '../../shared/review/types'
import { type Column, type Task } from '../../shared/board/types'
import type { TicketChatTrigger } from '../../shared/usage/observations'
import type { NotifyKind } from '../../shared/settings/types'
import type { PushEvent } from '../../shared/app/types'
import type { Spawn } from '../platform/proc'
import type { Git } from '../platform/git'
import type { Harness } from '../harnesses'
import type { Verifier } from '../verification'
import type { ExecutionRepository } from './repository'
import type { BoardRepository } from '../board'
import type { VerificationRepository } from '../verification'
import type { UsageRepository } from '../usage'
import type { SettingsRepository } from '../settings'
import type { Epic } from '../../shared/epics/types'
import type { PrCommentDraft } from '../../shared/review/types'
import type { Attachments } from '../attachments'
import { createActiveRegistry, type ActiveRegistry } from './active'
import { createAgentStep } from './agent-step'
import { createCheckout } from './checkout'
import { createControl } from './control'
import { createFanout } from './fanout'
import { createQueue } from './queue'
import { createScriptStep } from './script-step'

/**
 * What the runner reads and writes. The epic and PR-draft methods are ports: execution may not import the epics or
 * review domains, and app/db.ts passes the real repositories.
 */
export type Db = Pick<ExecutionRepository, 'lastHeadSha' | 'setRunEffort' | 'cancelFanoutGroup' | 'closeOpenRuns' | 'appendEvent' | 'listRuns' | 'getFanoutGroup' | 'lastRun' | 'createRun' | 'reopenRun' | 'setRunQuestion' | 'setRunSession' | 'listArtifacts' | 'sentAttachmentIds' | 'lastSummary' | 'saveArtifact' | 'pendingRun' | 'finishRun' | 'listFanoutRuns' | 'createFanoutGroup' | 'setFanoutGroup' | 'getRun' | 'finalizeFanoutGroup'> &
  Pick<BoardRepository, 'isGuidance' | 'waitForGuidance' | 'releaseFailedGuidance' | 'updateTask' | 'getTask' | 'setStatus' | 'setTaskState' | 'getColumn' | 'enqueue' | 'readyToAdvance' | 'workflowEntryColumn' | 'nextTriggerColumn' | 'moveTask' | 'queued' | 'isBlocked' | 'getBoard' | 'cancelQueued'> &
  Pick<VerificationRepository, 'getVerificationOutput' | 'listTaskVerificationEvidence'> &
  Pick<UsageRepository, 'allocateUsageAttempt' | 'recordUsageObservation'> & Pick<SettingsRepository, 'getSettings'> & {
    getEpicDesign(id: number): { content: string } | null
    listEpicArtifacts(id: number): { name: string; content: string }[]
    getEpic: (id: number) => Epic | undefined
    setPrCommentDrafts: (taskId: number, drafts: PrCommentDraft[] | null) => void
  }

export interface RunnerDeps {
  db: Db
  harnesses: Harness[]
  browser?: SessionBrowser
  /** Runs the board's trusted scripts for script columns, preflights, and on demand. */
  verifier?: Pick<Verifier, 'run' | 'cancel'> & Partial<Pick<Verifier, 'runPreflight' | 'runRegular' | 'runScripts' | 'runAllScripts' | 'runScript'>>
  git: Pick<Git, 'ensureWorktree' | 'branchTaken' | 'diff' | 'merge' | 'abortMerge' | 'isDirty' | 'commitAll' | 'headSha' | 'branchSha' | 'independentCommits' | 'hasRef' | 'isAncestor' | 'logOneline' | 'diffStat'> & Partial<Pick<Git, 'remoteUrl'>>
  spawn: Spawn
  approve?: (taskTitle: string, ...args: Parameters<NonNullable<SessionSpec['approve']>>) => Promise<boolean>
  /** Absolute path of a harness binary, or null if not installed. */
  resolveBin: (harnessId: string) => string | null
  worktreeRoot: string
  /** Persistent attachment store (optional in unit tests). */
  attachments?: Attachments
  push: (e: PushEvent) => void
  /** Desktop notification (e.g. the agent asked a question). */
  notify?: (kind: NotifyKind, title: string, body: string) => void
  /** A card entered a done column: finish it. */
  onFinishColumn?: (taskId: number) => void
  /** True while a card's finish is running: its dependents wait for the outcome. */
  isFinishing?: (taskId: number) => boolean
  /** Hard cap on how long `waitForIdle` waits for a killed session to actually exit. */
  stopWaitMs?: number
  /** Read-only GitHub evidence collector. Optional for isolated runner tests. */
  collectPrReviewEvidence?: (repoPath: string, number: number) => Promise<PrReviewEvidence>
}

/**
 * The shared context every execution module receives. The late-bound functions (`pump`, `enter`, `kill`) are
 * wrappers over modules that are built after the ones holding them, so no module imports a sibling's values.
 */
export interface Core {
  epicContextFor(task: Task, prompts: string[]): string
  epicDocuments(id: number): { name: string; content: string }[]
  stageOf(id: number): Column | undefined
  createBlockerSnapshot(task: Task): string | undefined
  removeBlockerSnapshot(path: string | undefined): void
  cardFilesDir(id: number, prompts: string[]): string
  d: RunnerDeps
  registry: ActiveRegistry
  changed: () => void
  pump: () => void
  enter: (taskId: number, resume: boolean, correction?: boolean, origin?: TicketChatTrigger) => void
  kill: (taskId: number, reason: string, route: boolean, updateStatus?: boolean) => void
}

/**
 * The runner's public surface. Each execution step lives in its own module: `queue` (admission), `control` (enter and
 * kill), `agent-step` (one session), `fanout` (parallel read-only runners), `script-step` (scripts and preflight),
 * `checkout` (branch, folder and blockers), `prompt` and `routing` (pure).
 */
export function createRunner(d: RunnerDeps) {
  const registry = createActiveRegistry(d.stopWaitMs ?? 15_000)
  const changed = () => d.push({ type: 'changed' })

  /** Combined cards get the whole epic; every other epic card gets its background, minus what its prompts already show. */
  /** What a ticket can read from its epic: the documents its sessions saved, and the latest design. */
  function epicDocuments(epicId: number): { name: string; content: string }[] {
    const design = d.db.getEpicDesign(epicId)
    return [...(design ? [{ name: 'design.md', content: design.content }] : []), ...d.db.listEpicArtifacts(epicId)]
  }

  function epicContextFor(task: Task, prompts: string[]): string {
    const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
    if (!epic) return ''
    return task.uses_epic_context ? renderEpicContext(d.db, epic, task)
      : renderEpicBackground(d.db, epic, task, !prompts.every((p) => /{{\s*epic\.description\s*}}/.test(p)))
  }

  /** A column with its purpose worked out: a read-only step that sends failures back to a full-auto step is a Review. */
  function stageOf(columnId: number): Column | undefined {
    const col = d.db.getColumn(columnId)
    if (!col || isReviewStage(col) || col.trigger?.permission !== 'read' || col.trigger.onFailure == null) return col
    return d.db.getColumn(col.trigger.onFailure)?.trigger?.permission === 'full' ? { ...col, review_role: 'review' } : col
  }

  // Sessions delete their own copies when they end; anything here was left behind by a crash or a forced quit.
  const handoffRoot = join(d.worktreeRoot, '.handoffs')
  removeBlockerSnapshot(handoffRoot)

  function createBlockerSnapshot(task: Task) {
    if (!task.blocked_by.length) return undefined
    mkdirSync(handoffRoot, { recursive: true, mode: 0o700 })
    return mkdtempSync(join(handoffRoot, `card-${task.id}-`))
  }

  function removeBlockerSnapshot(path: string | undefined) {
    if (!path) return
    try { rmSync(path, { recursive: true, force: true }) }
    catch (error) { console.error('Could not remove blocker snapshot', error) }
  }

  /** Where `{{card.files}}` points: the card's own folder, created only for prompts that use it, deleted with the card. */
  function cardFilesDir(taskId: number, prompts: string[]): string {
    const dir = d.attachments?.dirForTask(taskId)
    if (!dir || !prompts.some((p) => /{{\s*card\.files\s*}}/.test(p))) return ''
    mkdirSync(dir, { recursive: true })
    return dir
  }

  const core: Core = {
    epicContextFor, epicDocuments, stageOf, createBlockerSnapshot, removeBlockerSnapshot, cardFilesDir,
    d,
    registry,
    changed,
    pump: () => queue.pump(),
    enter: (taskId, resume, correction, origin) => control.enter(taskId, resume, correction, origin),
    kill: (taskId, reason, route, updateStatus) => control.kill(taskId, reason, route, updateStatus)
  }
  const checkout = createCheckout({ registry, handoffRoot, collectPrReviewEvidence: d.collectPrReviewEvidence, db: d.db, git: d.git, worktreeRoot: d.worktreeRoot, isActive: (id) => registry.has(id) })
  const scripts = createScriptStep(core, checkout)
  const agent = createAgentStep(core, { checkout, scripts })
  const fanout = createFanout(core, { checkout, startSingle: (q) => agent.startSingle(q) })
  const control = createControl(core, (taskId, a, reason) => fanout.cancel(taskId, a, reason))
  const queue = createQueue(core, {
    script: (task, col) => scripts.startScriptColumn(task, col),
    fanout: (q) => fanout.start(q),
    single: (q) => agent.startSingle(q)
  })

  return {
    /** A task landed in a column (moved or created): start a new session if it has a trigger. */
    onEnter: (taskId: number) => control.enter(taskId, false),
    /**
     * Start a PR card's first session (the PRs view's "Start session"). It goes through the queue like any other
     * session, so it respects the concurrency limit and a board teardown; `start` runs it with the card's
     * harness/model, full-auto, on the card's description (the PR seed prompt), in its existing worktree.
     */
    startAdhoc(taskId: number) {
      if (registry.has(taskId)) return
      d.db.enqueue(taskId, false)
      changed()
      queue.pump()
    },
    /** "Run again": continue the task's last session in its current column. Never a way out of a block. */
    retry: (taskId: number) => {
      if (d.db.getTask(taskId).status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      d.db.setTaskState(taskId, { failure_bounces: 0 })
      control.enter(taskId, true, false, 'run_again')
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
      queue.pump()
    },
    /** Send the user's answer to the session paused on a question (oldest pending runner first). */
    answer(taskId: number, text: string, attachmentIds: number[] = []) {
      const pending = d.db.pendingRun(taskId)
      if (!pending) throw new Error('This task is not waiting for an answer')
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      const a = registry.get(taskId)
      if (a?.kind === 'fanout' && pending.fanout_group_id === a.groupId) return fanout.answer(taskId, a, pending.id, text)
      d.db.enqueue(taskId, true, text, attachmentIds, false, 'answer')
      changed()
      queue.pump()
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
      if (registry.has(taskId)) control.kill(taskId, 'Interrupted by follow-up', false)
      d.db.enqueue(taskId, true, text, attachmentIds, false, 'follow_up')
      changed()
      queue.pump()
    },
    /** Start a fresh session on any card with the user's instruction; one still running is stopped first. */
    newSession(taskId: number, text: string, attachmentIds: number[] = []) {
      if (d.db.getTask(taskId).status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      if (registry.has(taskId)) control.kill(taskId, 'Replaced by a new session', false)
      d.db.closeOpenRuns(taskId, 'Replaced by a new session')
      d.db.enqueue(taskId, false, text, attachmentIds, false, 'new_session')
      changed()
      queue.pump()
    },
    /** Re-check blocked tasks (e.g. after dependencies changed). */
    pump: () => queue.pump(),
    /** Stop the queue while a board is torn down so queued tasks on it can't start mid-delete. */
    pause: () => queue.pause(),
    resume: () => queue.resume(),
    /** True once the task has no active session; bounded by `stopWaitMs` so a stuck harness can't hang a delete. */
    waitForIdle: (taskId: number, ms?: number) => registry.waitForIdle(taskId, ms),
    /** Stop a running, queued or waiting task; it stays in its column, marked failed (or blocked on a Resume). */
    stop(taskId: number) {
      const task = d.db.getTask(taskId)
      const { status } = task
      const a = registry.get(taskId)
      if ((status === 'running' || status === 'waiting') && a?.kind === 'fanout') {
        a.move = false
        return control.kill(taskId, 'Stopped by user', true, true)
      }
      if (status === 'running' && a) {
        if (a.kind === 'agent') {
          a.move = false
          return control.kill(taskId, 'Stopped by user', true) // the session's end marks it failed
        }
        return control.kill(taskId, 'Stopped by user', false, true) // cancel checks/preflight, mark in place
      }
      // Queued (maybe behind its previous session, which was already told to exit and won't route it) or waiting.
      d.db.closeOpenRuns(taskId, 'Stopped by user')
      if (status === 'queued') {
        if (task.blocker) {
          d.db.setStatus(taskId, 'blocked') // stopping a queued Resume returns to the paused state
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else d.db.cancelQueued(taskId)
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
      const a = registry.get(taskId)
      if (a) a.detached = true // stop every DB write before any row is cascade-deleted
      // A queued follow-up would otherwise start a fresh, undetached session as soon as this one exits.
      if (d.db.getTask(taskId).status === 'queued') d.db.setStatus(taskId, 'idle')
      control.kill(taskId, 'Task deleted', false)
    },
    /** App quitting: SIGTERM every session; `force` = SIGKILL whatever is still alive. */
    killAll({ force = false } = {}) {
      queue.close()
      for (const [id, a] of registry.entries()) {
        if (a.kind === 'verification' || a.kind === 'preflight') control.kill(id, 'Interrupted (app closed)', false)
        else if (a.kind === 'fanout') {
          if (force) fanout.forceKill(a)
          else control.kill(id, 'Interrupted (app closed)', false)
        } else if (force) a.forceStop?.()
        else control.kill(id, 'Interrupted (app closed)', false)
      }
    },
    activeCount: () => registry.slotCount(),
    isActive: (taskId: number) => {
      const a = registry.get(taskId)
      return !!a && (a.kind !== 'fanout' || a.children.some((c) => c.live))
    }
  }
}

export type Runner = ReturnType<typeof createRunner>
