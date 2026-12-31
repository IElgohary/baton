import { type HarnessAttachment } from '../harnesses'
import type { AgentRunnerConfig, Column, Task } from '../../shared/board/types'
import type { Marker } from '../../shared/execution/protocol'
import type { TaskBlocker } from '../../shared/verification/types'

/**
 * Work the runner holds for one task: an agent session, a script column, checkout/preflight before a run exists, or a
 * fan-out group. While an entry exists the task is busy; `waitForIdle` callers wake when the entry is removed.
 */
interface BaseActive {
  columnId: number
  /** False when the user moved/deleted the card mid-session: don't touch or route it afterwards. */
  route: boolean
  /** False when killed for card move/delete/follow-up interruption: don't overwrite task status. */
  updateStatus: boolean
  /** True once the task is being deleted: record/onSessionId/onArtifact become no-ops. */
  detached: boolean
}

export interface AgentActive extends BaseActive {
  kind: 'agent'
  /** Kills the session process; null until it has started. */
  stop: ((reason: string) => void) | null
  forceStop: (() => void) | null
  runId: number
  /** Set when we kill the session; becomes the failure summary unless the agent already finished. */
  killReason: string | null
  /** False after Stop: set the status but keep the card in its column. */
  move: boolean
  /** This session just combined its epic's branches. */
  combined?: boolean
}

export interface VerificationActive extends BaseActive {
  kind: 'verification'
  cancelled: boolean
  reason: string | null
}

/** Checkout/preflight work before an agent run exists. It holds a concurrency slot and can be cancelled. */
export interface PreflightActive extends BaseActive {
  kind: 'preflight'
  cancelled: boolean
  reason: string | null
  /** The block this Resume attempt is retrying; restored if the attempt is cancelled. */
  previousBlocker: TaskBlocker | null
}

/** Everything a fan-out child needs to render its prompt; prepared once for the whole group. */
export interface FanoutContext {
  task: Task
  column: Column
  boardName: string
  baseBranch: string
  worktree: string
  branch: string
  notes: string[]
  epicTitle: string
  epicDescription: string
  epicContext: string
  epicAttachments: HarnessAttachment[]
  addDirs?: string[]
  filesDir: string
  artifacts: { name: string; content: string }[]
  diff: string
  prevSummary: string
  blockerReferences: string
  blockerDirs: string[]
  reviewEvidence: string
  scriptOutput: string
  maxTurns: number
  idleTimeoutMin: number
}

export interface FanoutChild {
  index: number
  config: AgentRunnerConfig
  /** The effort this runner sends and records ('' = harness default or no effort setting). */
  effort: string
  /** The temperature this runner sends and records (absent: harness default or no temperature setting). */
  temperature?: number
  label: string
  runId: number
  /** A process is running (or about to start) and holds a concurrency slot. */
  live: boolean
  /** This runner has a final done/failed result for the current fan-in. */
  terminal: boolean
  /** Paused on a question; the group waits until it is answered. */
  question: boolean
  stop: ((reason: string) => void) | null
  forceStop: (() => void) | null
  killReason: string | null
}

export interface FanoutActive extends BaseActive {
  kind: 'fanout'
  /** False after Stop: set the status but keep the card in its column. */
  move: boolean
  groupId: number
  children: FanoutChild[]
  outcomes: Map<number, Marker>
  cancelled: boolean
  killReason: string | null
  context: FanoutContext | null
}

export type Active = AgentActive | VerificationActive | PreflightActive | FanoutActive

export interface ActiveRegistry {
  get(taskId: number): Active | undefined
  has(taskId: number): boolean
  /** Register new work for a task that has none. */
  add(taskId: number, a: Active): void
  /** Replace the task's entry without waking waiters: the card stays busy (preflight to agent run, failed resume to a fresh builder). */
  handOver(taskId: number, next: Active): void
  /** The only deletion. Does nothing if a newer entry has replaced `a`; otherwise deletes it and wakes `waitForIdle` callers. */
  remove(taskId: number, a: Active): void
  entries(): IterableIterator<[number, Active]>
  /** Live child processes across all tasks (a fan-out consumes one slot per runner). */
  slotCount(): number
  /** Resolve true once the task has no active work; false after `ms` (a harness that ignores SIGTERM cannot hang). */
  waitForIdle(taskId: number, ms?: number): Promise<boolean>
}

/** The in-memory registry of active work, one entry per task, plus the `waitForIdle` waiters. */
export function createActiveRegistry(defaultWaitMs: number): ActiveRegistry {
  const active = new Map<number, Active>()
  const idleWaiters = new Map<number, Set<(idle: boolean) => void>>() // taskId → waiters for its work to end

  /** Wake every waiter for the task: its work has actually finished. */
  function release(taskId: number) {
    const waiters = idleWaiters.get(taskId)
    if (!waiters) return
    idleWaiters.delete(taskId)
    for (const resolve of waiters) resolve(true)
  }

  return {
    get: (taskId) => active.get(taskId),
    has: (taskId) => active.has(taskId),
    add: (taskId, a) => { active.set(taskId, a) },
    handOver: (taskId, next) => { active.set(taskId, next) },
    remove(taskId, a) {
      if (active.get(taskId) !== a) return
      active.delete(taskId)
      release(taskId)
    },
    entries: () => active.entries(),
    slotCount() {
      let n = 0
      for (const a of active.values()) {
        if (a.kind === 'fanout') n += a.children.filter((c) => c.live).length
        else n++
      }
      return n
    },
    waitForIdle(taskId, ms = defaultWaitMs) {
      if (!active.has(taskId)) return Promise.resolve(true)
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
  }
}
