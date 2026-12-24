import type { ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Board, Task } from '../../shared/board/types'
import type { BoardScript, TaskVerification, VerificationCheck, VerificationOutcome, VerificationRun } from '../../shared/verification/types'
import { evaluateVerification, isPreflightCheck, preflightChecks, regularChecks, resolveScriptSelection, taskOverrideApplies } from '../../shared/verification/verification'
import type { Git } from '../platform/git'
import type { Spawn } from '../platform/proc'
import type { VerificationRepository } from './repository'
import type { BoardRepository } from '../board'

/** What verification reads and writes: its own tables, and the card and board it checks. */
export type VerifyDb = Pick<BoardRepository, 'getTask' | 'getBoard' | 'setTaskState'> & Pick<VerificationRepository, 'getLatestTaskVerificationOverride' | 'invalidateTaskVerificationOverride' | 'listTaskVerificationRuns' | 'listVerificationOverrides' | 'saveVerificationOutput' | 'saveVerificationRun' | 'getVerificationRun' | 'updateVerificationRun'>
type Db = VerifyDb

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_KILL_GRACE_MS = 2000
const TRUNCATION_MARKER = '\n… (output truncated)'
/** Ambient Git variables that would redirect a command into another repository or index. */
const AMBIENT_GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']

const iso = () => new Date().toISOString()
const message = (e: unknown) => (e instanceof Error ? e.message : String(e))

/** A check can't run here at all (checkout or environment problem), which is not the same as failing. */
class Blocked extends Error {}

export interface VerifyDeps {
  db: Db
  git: Pick<Git, 'ensureWorktree' | 'headSha' | 'isDirty' | 'worktreeInfo' | 'branchSha'>
  spawn: Spawn
  /** Where a task checkout lives when the task has no recorded worktree_path: `<root>/<boardId>/<taskId>`. */
  worktreeRoot: string
  /** Bytes kept independently for stdout and stderr. */
  maxOutputBytes?: number
  /** SIGTERM → SIGKILL grace period for a check's process group. */
  killGraceMs?: number
}

export interface LiveVerificationDeps {
  db: Db
  git: Pick<Git, 'headSha' | 'isDirty' | 'branchSha'>
}

/**
 * The one live verification snapshot used by the API, the finish gate and the verifier: the current revision,
 * whether its worktree is dirty, every check's evaluated evidence, and the task-level human override. A stale
 * task override is marked invalidated when observed; it is never turned into a passing check outcome.
 */
export async function evaluateTaskVerification(d: LiveVerificationDeps, taskId: number): Promise<TaskVerification> {
  const task = d.db.getTask(taskId)
  const { board } = d.db.getBoard(task.board_id)
  let currentSha = ''
  let isDirty = false
  const worktree = task.worktree_path && existsSync(task.worktree_path) ? task.worktree_path : null
  if (worktree) {
    try {
      currentSha = await d.git.headSha(worktree)
      isDirty = await d.git.isDirty(worktree)
    } catch {
      // A broken checkout has no trustworthy current revision; never fall back to the branch here.
      currentSha = ''
      isDirty = false
    }
  } else if (task.branch) {
    currentSha = await d.git.branchSha(board.repo_path, task.branch).catch(() => '')
  }

  let override = d.db.getLatestTaskVerificationOverride(task.id) ?? null
  if (override && override.invalidated_at === null && (override.commit_sha !== currentSha || isDirty)) {
    d.db.invalidateTaskVerificationOverride(override.id)
    override = { ...override, invalidated_at: new Date().toISOString() }
  }

  return {
    taskId: task.id,
    boardId: board.id,
    currentSha,
    isDirty,
    checks: evaluateVerification({
      checks: board.scripts ?? board.verification_checks ?? [],
      runs: d.db.listTaskVerificationRuns(task.id),
      overrides: d.db.listVerificationOverrides(board.id),
      currentSha,
      isDirty
    }),
    override,
    override_applies: taskOverrideApplies(override, currentSha, isDirty)
  }
}

interface Active {
  cancelled: boolean
  /** Why the run was cancelled, for a run stopped before its command could start. */
  reason: string | null
  /** SIGTERM the check's process group (SIGKILL follows after the grace period). */
  terminate: ((reason: string) => void) | null
  forceKill: (() => void) | null
}

interface Checkout {
  /** Real (symlink-free) absolute path of the task worktree. */
  path: string
}

interface CommandResult {
  code: number | null
  signal: NodeJS.Signals | null
  spawnError: NodeJS.ErrnoException | null
  timedOut: boolean
  killReason: string | null
  stdout: string
  stderr: string
  stdoutTruncated: boolean
  stderrTruncated: boolean
}

/** A byte-bounded accumulator for one child stream. */
function capture(max: number) {
  const chunks: Buffer[] = []
  let size = 0
  let truncated = false
  return {
    push(chunk: Buffer) {
      if (size >= max) {
        truncated = true
        return
      }
      const take = chunk.subarray(0, max - size)
      chunks.push(take)
      size += take.length
      if (take.length < chunk.length) truncated = true
    },
    text: () => Buffer.concat(chunks).toString('utf8'),
    truncated: () => truncated
  }
}

interface OutputParts {
  cmd: string
  args: string[]
  cwd: string
  sha: string
  outcome: VerificationOutcome
  exitCode: number | null
  diagnostics: string[]
  stdout: string
  stderr: string
  startedAt: string
  endedAt: string
}

function formatOutput(o: OutputParts): string {
  const lines = [
    `$ ${[o.cmd, ...o.args].join(' ')}`,
    `cwd: ${o.cwd || '(unresolved)'}`,
    `commit: ${o.sha || '(unknown)'}`,
    `outcome: ${o.outcome}${o.exitCode !== null ? ` (exit ${o.exitCode})` : ''}`,
    `started: ${o.startedAt}`,
    `ended: ${o.endedAt}`
  ]
  if (o.diagnostics.length) lines.push('', ...o.diagnostics.map((d) => `note: ${d}`))
  lines.push('', '--- stdout ---', o.stdout, '--- stderr ---', o.stderr)
  return lines.join('\n')
}

/** process.env (including the adopted login-shell PATH) without ambient Git redirection, plus the check's env. */
function checkEnv(check: VerificationCheck): NodeJS.ProcessEnv {
  const env = { ...process.env }
  for (const k of AMBIENT_GIT_VARS) delete env[k]
  return { ...env, ...check.env }
}

/**
 * Run a board's configured verification commands against a task's checkout, deterministically and without a shell or
 * an agent. Every recorded run is bound to the HEAD the worktree had before execution; a worktree that is (or becomes)
 * dirty or moves to another commit can never produce a `passed` outcome.
 */
export function createVerifier(d: VerifyDeps) {
  const active = new Map<number, Active>()

  async function realOf(p: string, what: string): Promise<string> {
    try {
      return await realpath(p)
    } catch {
      throw new Blocked(`${what} (${p}) does not exist.`)
    }
  }

  /** The task's own checkout: recreated from its branch when missing, and validated before use. */
  async function resolveCheckout(task: Task, board: Board): Promise<Checkout> {
    if (!task.branch) throw new Blocked('The task has no branch, so there is no commit-bound checkout to verify.')
    const dir = task.worktree_path || join(d.worktreeRoot, String(board.id), String(task.id))
    if (!existsSync(dir)) {
      try {
        await d.git.ensureWorktree(board.repo_path, board.base_branch, task.branch, dir)
        d.db.setTaskState(task.id, { worktree_path: dir })
      } catch (e) {
        throw new Blocked(`Could not create the task checkout at ${dir}: ${message(e)}`)
      }
    }
    const repo = await realOf(board.repo_path, 'The board repository')
    const path = await realOf(dir, 'The task checkout')
    if (path === repo) {
      throw new Blocked(`The task checkout is the board's main checkout (${board.repo_path}); refusing to verify there.`)
    }
    const info = await d.git.worktreeInfo(path)
    if (!info.top) throw new Blocked(`${dir} is not a git worktree.`)
    if ((await realOf(info.top, 'The checkout top-level')) !== path) {
      throw new Blocked(`${dir} is not the top of its checkout (${info.top}).`)
    }
    if (info.branch !== task.branch) {
      throw new Blocked(`${dir} is checked out on "${info.branch ?? 'a detached HEAD'}", not the task branch "${task.branch}".`)
    }
    const repoInfo = await d.git.worktreeInfo(repo)
    if (!repoInfo.commonDir) throw new Blocked(`The board repository ${board.repo_path} is not a git checkout.`)
    if (!info.commonDir) throw new Blocked(`Could not read the common Git directory of ${dir}.`)
    if ((await realOf(info.commonDir, 'The checkout common directory')) !== (await realOf(repoInfo.commonDir, 'The board repository common directory'))) {
      throw new Blocked(`${dir} belongs to a different git repository than ${board.repo_path}.`)
    }
    if (!info.gitDir) throw new Blocked(`Could not read the Git directory of ${dir}.`)
    // In a main checkout the git dir *is* the common dir; a linked worktree has its own under <common>/worktrees/.
    if ((await realOf(info.gitDir, 'The checkout Git directory')) === (await realOf(info.commonDir, 'The checkout common directory'))) {
      throw new Blocked(`${dir} is a main checkout, not a linked worktree of ${board.repo_path}.`)
    }
    return { path }
  }

  /** The check's configured cwd, strictly inside the task worktree (after resolving `..` and symlinks). */
  async function resolveCwd(worktree: string, cwd: string): Promise<string> {
    const rel = cwd ?? ''
    if (isAbsolute(rel)) throw new Blocked(`Verification cwd "${rel}" must be relative to the task worktree.`)
    const target = resolve(worktree, rel)
    let real: string
    try {
      real = await realpath(target)
    } catch {
      throw new Blocked(`Verification cwd "${rel || '.'}" does not exist in the task worktree.`)
    }
    const inside = relative(worktree, real)
    // A `..` path component (or an absolute path on another drive) means an escape, including via symlinks.
    if (isAbsolute(inside) || inside === '..' || inside.startsWith(`..${sep}`)) {
      throw new Blocked(`Verification cwd "${rel}" points outside the task worktree.`)
    }
    const st = await stat(real).catch(() => null)
    if (!st?.isDirectory()) throw new Blocked(`Verification cwd "${rel || '.'}" is not a directory.`)
    return real
  }

  /**
   * Spawn one command (argument array, no shell) in its own process group and capture bounded output.
   * Cancellation and timeouts terminate the whole group, so helpers the command started die with it.
   */
  function executeCommand(check: VerificationCheck, cwd: string, env: NodeJS.ProcessEnv, a: Active): Promise<CommandResult> {
    return new Promise((resolveResult) => {
      const max = d.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
      const out = capture(max)
      const err = capture(max)
      let child: ChildProcess | null = null
      let settled = false
      let timer: NodeJS.Timeout | null = null
      let forceTimer: NodeJS.Timeout | null = null
      let code: number | null = null
      let signal: NodeJS.Signals | null = null
      let spawnError: NodeJS.ErrnoException | null = null
      let timedOut = false
      let killReason: string | null = null

      const finish = () => {
        if (settled) return
        settled = true
        if (timer) clearTimeout(timer)
        if (forceTimer) clearTimeout(forceTimer)
        a.terminate = null
        a.forceKill = null
        resolveResult({
          code, signal, spawnError, timedOut, killReason,
          stdout: out.text(), stderr: err.text(),
          stdoutTruncated: out.truncated(), stderrTruncated: err.truncated()
        })
      }
      const killGroup = (sig: NodeJS.Signals) => {
        if (!child?.pid) return
        try {
          process.kill(-child.pid, sig) // negative pid: the child's whole process group
        } catch {
          try {
            process.kill(child.pid, sig)
          } catch { /* already gone */ }
        }
      }
      const terminate = (reason: string) => {
        if (killReason) return
        killReason = reason
        killGroup('SIGTERM')
        forceTimer = setTimeout(() => killGroup('SIGKILL'), d.killGraceMs ?? DEFAULT_KILL_GRACE_MS)
        forceTimer.unref?.()
      }

      try {
        child = d.spawn(check.cmd, check.args, {
          cwd,
          env,
          shell: false,
          detached: process.platform !== 'win32', // own process group, so kill(-pid) takes its children too
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        })
      } catch (e) {
        spawnError = e as NodeJS.ErrnoException
        finish()
        return
      }

      a.terminate = terminate
      a.forceKill = () => killGroup('SIGKILL')
      child.stdout?.on('data', (b: Buffer) => out.push(b))
      child.stderr?.on('data', (b: Buffer) => err.push(b))
      child.on('error', (e) => {
        spawnError = e as NodeJS.ErrnoException
        err.push(Buffer.from(`Could not start "${check.cmd}": ${e.message}\n`))
        // A spawn failure doesn't reliably emit 'close' on every platform.
        setTimeout(finish, 0).unref?.()
      })
      child.on('close', (c, s) => {
        code = c
        signal = s
        finish()
      })
      // A helper the command left running can hold the pipes open forever; 'close' would never arrive.
      child.on('exit', () => {
        setTimeout(() => {
          child?.stdout?.destroy()
          child?.stderr?.destroy()
        }, 3000).unref?.()
      })

      if (a.cancelled) terminate('Verification cancelled')
      const seconds = Math.max(0, Number(check.timeoutSeconds) || 0)
      if (seconds > 0) {
        timer = setTimeout(() => {
          timedOut = true
          terminate(`Timed out after ${seconds}s`)
        }, seconds * 1000)
        timer.unref?.()
      }
    })
  }

  function persistOutput(boardId: number, ref: string, content: string) {
    d.db.saveVerificationOutput({ output_ref: ref, board_id: boardId, content })
  }

  /** Record a run that could not execute at all (checkout, cwd, or Git setup problem). */
  function blockedRun(task: Task, board: Board, check: VerificationCheck, o: {
    sha?: string
    cwd?: string
    dirty?: number
    reason: string
    startedAt: string
  }): VerificationRun {
    const endedAt = iso()
    const ref = `verify-${randomUUID()}`
    persistOutput(board.id, ref, formatOutput({
      cmd: check.cmd, args: check.args ?? [], cwd: o.cwd ?? '', sha: o.sha ?? '',
      outcome: 'environment_blocked', exitCode: null, diagnostics: [o.reason],
      stdout: '', stderr: '', startedAt: o.startedAt, endedAt
    }))
    const id = d.db.saveVerificationRun({
      board_id: board.id, task_id: task.id, check_id: check.id, commit_sha: o.sha ?? '', cmd: check.cmd, args: [...(check.args ?? [])],
      cwd: o.cwd ?? '', worktree_dirty: o.dirty ?? 0, outcome: 'environment_blocked', exit_code: null,
      started_at: o.startedAt, ended_at: endedAt, output_ref: ref
    })
    return d.db.getVerificationRun(id)!
  }

  async function executeCheck(task: Task, board: Board, check: VerificationCheck, a: Active): Promise<VerificationRun> {
    const startedAt = iso()

    let checkout: Checkout
    try {
      checkout = await resolveCheckout(task, board)
    } catch (e) {
      return blockedRun(task, board, check, { reason: message(e), startedAt })
    }

    // Evidence is bound to the revision that was checked out *before* the command runs.
    let sha = ''
    let dirtyBefore = false
    try {
      sha = await d.git.headSha(checkout.path)
      dirtyBefore = await d.git.isDirty(checkout.path)
    } catch (e) {
      return blockedRun(task, board, check, { reason: `Could not read the task checkout's Git state: ${message(e)}`, startedAt })
    }

    let cwd: string
    try {
      cwd = await resolveCwd(checkout.path, check.cwd)
    } catch (e) {
      return blockedRun(task, board, check, { sha, dirty: dirtyBefore ? 1 : 0, reason: message(e), startedAt })
    }

    // Insert before execution so an interrupted run can be closed as not_run (db.recover) while keeping its evidence.
    const runId = d.db.saveVerificationRun({
      board_id: board.id, task_id: task.id, check_id: check.id, commit_sha: sha, cmd: check.cmd, args: [...(check.args ?? [])], cwd,
      worktree_dirty: dirtyBefore ? 1 : 0, outcome: 'not_run', started_at: startedAt, ended_at: null
    })

    let result: CommandResult
    if (a.cancelled) {
      result = {
        code: null, signal: null, spawnError: null, timedOut: false, killReason: a.reason ?? 'Verification cancelled',
        stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false
      }
    } else {
      result = await executeCommand(check, cwd, checkEnv(check), a)
    }

    let afterSha = sha
    let dirtyAfter = dirtyBefore
    let gitError: string | null = null
    try {
      afterSha = await d.git.headSha(checkout.path)
      dirtyAfter = await d.git.isDirty(checkout.path)
    } catch (e) {
      gitError = message(e)
    }

    const headChanged = afterSha !== sha
    const dirty = dirtyBefore || dirtyAfter || headChanged || gitError !== null
    const diagnostics: string[] = []
    let outcome: VerificationOutcome
    const preflight = isPreflightCheck(check)

    if (result.spawnError) {
      // Starting the executable is an environment problem, never a code failure: it must not bounce the card.
      outcome = 'environment_blocked'
      diagnostics.push(`Could not start "${check.cmd}": ${result.spawnError.message}`)
    } else if (result.code === 126 || result.code === 127) {
      outcome = 'environment_blocked'
      diagnostics.push(`Command is not executable (exit ${result.code}).`)
    } else if (result.timedOut || result.killReason || result.signal) {
      outcome = preflight ? 'environment_blocked' : 'failed'
      diagnostics.push(result.killReason ?? `Terminated by ${result.signal}.`)
    } else if (result.code !== 0) {
      outcome = preflight ? 'environment_blocked' : 'failed'
      diagnostics.push(`Exit code ${result.code}.`)
    } else {
      outcome = 'passed'
    }

    if (gitError) {
      diagnostics.push(`Could not read the task checkout after running: ${gitError}`)
      if (outcome === 'passed') outcome = 'environment_blocked'
    }
    if (dirty) {
      if (dirtyBefore) diagnostics.push('The worktree was dirty before the script ran.')
      if (dirtyAfter) diagnostics.push('The worktree became dirty during the script (side effect).')
      if (headChanged) diagnostics.push(`HEAD changed from ${sha || '(unknown)'} to ${afterSha || '(unknown)'} during the script.`)
      // The command's exit code decides the command result; the recorded dirty state makes its evidence stale.
      diagnostics.push('This run\'s evidence is stale for the current clean revision.')
    }
    // A preflight is an environment gate: anything short of a clean pass blocks the step as environmental.
    // Only the trusted command's own deterministic result is considered; no agent claim can influence this.
    if (preflight && outcome !== 'passed' && outcome !== 'environment_blocked') {
      diagnostics.push('Preflight did not pass; the step is environment-blocked.')
      outcome = 'environment_blocked'
    }

    const endedAt = iso()
    const ref = `verify-${randomUUID()}`
    persistOutput(board.id, ref, formatOutput({
      cmd: check.cmd, args: check.args ?? [], cwd, sha, outcome, exitCode: result.code, diagnostics,
      stdout: result.stdoutTruncated ? result.stdout + TRUNCATION_MARKER : result.stdout,
      stderr: result.stderrTruncated ? result.stderr + TRUNCATION_MARKER : result.stderr,
      startedAt, endedAt
    }))
    d.db.updateVerificationRun(runId, {
      outcome,
      exit_code: result.code,
      worktree_dirty: dirty ? 1 : 0,
      ended_at: endedAt,
      output_ref: ref
    })
    return d.db.getVerificationRun(runId)!
  }

  /** Reject a second verification of the same task: two would race over one checkout and its commit snapshot. */
  async function exclusive<T>(taskId: number, fn: (a: Active) => Promise<T>): Promise<T> {
    if (active.has(taskId)) throw new Error(`A verification is already running for task ${taskId}`)
    const a: Active = { cancelled: false, reason: null, terminate: null, forceKill: null }
    active.set(taskId, a)
    try {
      return await fn(a)
    } finally {
      active.delete(taskId)
    }
  }

  async function executeChecks(task: Task, board: Board, checks: VerificationCheck[], a: Active): Promise<VerificationRun[]> {
    const runs: VerificationRun[] = []
    for (const check of checks) {
      if (a.cancelled) break
      runs.push(await executeCheck(task, board, check, a))
    }
    return runs
  }

  const scriptsOf = (board: Board): BoardScript[] => board.scripts ?? board.verification_checks ?? []

  function runSelection(taskId: number, select: (checks: BoardScript[]) => BoardScript[]): Promise<VerificationRun[]> {
    return exclusive(taskId, async (a) => {
      const task = d.db.getTask(taskId)
      const board = d.db.getBoard(task.board_id).board
      return executeChecks(task, board, select(scriptsOf(board)), a)
    })
  }

  /** Preflights first; selected script work only when every environment gate passed. */
  async function executeScriptSelection(task: Task, board: Board, selected: BoardScript[], a: Active): Promise<VerificationRun[]> {
    const gates = preflightChecks(scriptsOf(board))
    const runs = await executeChecks(task, board, gates, a)
    if (a.cancelled || runs.some((run) => run.outcome !== 'passed')) return runs
    runs.push(...await executeChecks(task, board, selected.filter((script) => !isPreflightCheck(script)), a))
    return runs
  }

  return {
    /**
     * Run every configured check for the task's board: all preflights first (in configured order), then the regular
     * checks (in configured order). Stops early when cancelled.
     */
    run(taskId: number): Promise<VerificationRun[]> {
      return exclusive(taskId, async (a) => {
        const task = d.db.getTask(taskId)
        const board = d.db.getBoard(task.board_id).board
        const checks = scriptsOf(board)
        return executeChecks(task, board, [...preflightChecks(checks), ...regularChecks(checks)], a)
      })
    },

    /** Manual all-scripts operation (script terminology alias of run). */
    runAllScripts(taskId: number): Promise<VerificationRun[]> {
      return exclusive(taskId, async (a) => {
        const task = d.db.getTask(taskId)
        const board = d.db.getBoard(task.board_id).board
        const checks = scriptsOf(board)
        return executeChecks(task, board, [...preflightChecks(checks), ...regularChecks(checks)], a)
      })
    },

    /** Run only the environment gates, in configured order. */
    runPreflight(taskId: number): Promise<VerificationRun[]> {
      return runSelection(taskId, preflightChecks)
    },

    /** Run only the ordinary scripts, in configured order. */
    runRegular(taskId: number): Promise<VerificationRun[]> {
      return runSelection(taskId, regularChecks)
    },

    /**
     * Run a script column's selection: preflights first, then the selected scripts (all non-preflight scripts when
     * `scriptIds` is omitted) in board-configured order. A blocked preflight stops before any selected work.
     */
    runScripts(taskId: number, scriptIds?: string[]): Promise<VerificationRun[]> {
      return exclusive(taskId, async (a) => {
        const task = d.db.getTask(taskId)
        const board = d.db.getBoard(task.board_id).board
        const selected = resolveScriptSelection(scriptsOf(board), scriptIds === undefined ? null : { scriptIds })
        return executeScriptSelection(task, board, selected, a)
      })
    },

    /** Run one configured script (by id) for the task's board. */
    runScript(taskId: number, scriptId: string): Promise<VerificationRun> {
      return exclusive(taskId, async (a) => {
        const task = d.db.getTask(taskId)
        const board = d.db.getBoard(task.board_id).board
        const script = scriptsOf(board).find((c) => c.id === scriptId)
        if (!script) throw new Error(`Script "${scriptId}" is not configured for this board`)
        return executeCheck(task, board, script, a)
      })
    },

    /** Run one configured check (by id) for the task's board. */
    runCheck(taskId: number, checkId: string): Promise<VerificationRun> {
      return exclusive(taskId, async (a) => {
        const task = d.db.getTask(taskId)
        const board = d.db.getBoard(task.board_id).board
        const check = scriptsOf(board).find((c) => c.id === checkId)
        if (!check) throw new Error(`Script "${checkId}" is not configured for this board`)
        return executeCheck(task, board, check, a)
      })
    },

    /** Terminate the task's active check (SIGTERM, then SIGKILL) and stop any remaining checks. */
    cancel(taskId: number): boolean {
      const a = active.get(taskId)
      if (!a) return false
      a.cancelled = true
      a.reason ??= 'Verification cancelled'
      if (a.terminate) a.terminate(a.reason)
      return true
    },

    /** App quitting: SIGTERM every active check; `force` = SIGKILL whatever is still alive. */
    killAll({ force = false } = {}) {
      for (const a of active.values()) {
        a.cancelled = true
        a.reason ??= 'Interrupted (app closed)'
        if (force) a.forceKill?.()
        else if (a.terminate) a.terminate(a.reason)
      }
    },

    /** SIGKILL every process group still running (after the quit grace period). */
    forceKillAll() {
      for (const a of active.values()) {
        a.cancelled = true
        a.reason ??= 'Interrupted (app closed)'
        a.forceKill?.()
      }
    },

    activeCount: () => active.size,
    isActive: (taskId: number) => active.has(taskId)
  }
}

export type Verifier = ReturnType<typeof createVerifier>
