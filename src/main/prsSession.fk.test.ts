import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { fake } from '../../test/fake-harness'
import { createApi } from './api'
import { createDb } from './db'
import { createRunner, type RunnerDeps } from './runner'

/**
 * Integration regression test for the PRs-screen "Start session" path:
 * `api.openPrSession` → `runner.startAdhoc` (queue) → `start` → (start/stop/delete/board-delete).
 *
 * The crash was "Uncaught Exception: Error: FOREIGN KEY constraint failed" from
 * `db.appendEvent` (`INSERT INTO run_events (run_id, event) VALUES (?, ?)`,
 * src/main/db.ts): a session killed by `api.deleteTask` / `api.deleteBoard`
 * kept streaming, and the next parsed stdout line wrote an event for a run row
 * that the cascade delete had already removed.
 *
 * `runner.fk.test.ts` guards the lower-level runner + `db.deleteTask` ordering.
 * This file drives the real API entry point (`api.openPrSession`, `api.deleteTask`,
 * `api.deleteBoard`, `api.stopTask`) with a real runner, so it covers
 * the exact code path the PRs screen exercises.
 */

/** A ChildProcess the test drives by hand: emit fake-harness JSON lines on `stdout`. */
function manualChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    stdin: PassThrough
    pid: number
    kill: (signal?: NodeJS.Signals) => boolean
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.pid = 4242
  child.kill = () => true
  return child
}

/** One fake-harness stdout line: `{ t: 'text', v: '…' }` normalizes to a text event. */
const textLine = (v: string) => JSON.stringify({ t: 'text', v }) + '\n'

function setup() {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 5, binPaths: {} })
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const child = manualChild()
  let spawns = 0
  const deps: RunnerDeps = {
    db,
    harnesses: [fake],
    spawn: (() => { spawns++; return child }) as unknown as RunnerDeps['spawn'],
    git: {
      ensureWorktree: async () => {},
      branchTaken: async () => false,
      diff: async () => '',
      isDirty: async () => false,
      commitAll: async () => {},
      merge: async () => ({ ok: true, changed: false, conflicts: [], error: '' }),
      abortMerge: async () => {},
      headSha: async () => '0000000000000000000000000000000000000000',
      isAncestor: async () => true,
      logOneline: async () => '',
      diffStat: async () => ''
    },
    resolveBin: () => process.execPath,
    worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-prs-fk-')),
    push: () => {},
    // Bound the wait when a test intentionally leaves the child running.
    stopWaitMs: 50
  }
  const runner = createRunner(deps)
  const worktree = mkdtempSync(join(tmpdir(), 'baton-prs-fk-wt-'))

  const api = createApi({
    db, runner, harnesses: [fake],
    breakdowns: { stop: () => {} } as never,
    finisher: { cleanup: async () => {} } as never,
    prs: {
      getPrContext: async (bId: number, num: number) => {
        const id = db.createTask(bId, db.getBoard(bId).columns[0].id, `PR #${num}: fix`, 'seed')
        db.setTaskState(id, {
          pr_number: num,
          pr_url: `https://example.test/o/r/pull/${num}`,
          branch: `feat/pr-${num}`,
          worktree_path: worktree
        })
        return { task: db.getTask(id), seedPrompt: 'seed prompt', reused: false }
      }
    } as never,
    git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveBin: () => process.execPath,
    pickDirectory: async () => null,
    openPath: async () => {},
    openExternal: async () => {},
    openTerminal: async () => {}
  })
  return { db, runner, api, child, boardId, spawns: () => spawns }
}

/** Capture the main process logs a broken session would write (the crash, or a dropped-event warning). */
function captureLogs() {
  const errors: unknown[][] = []
  const warns: unknown[][] = []
  const errorSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errors.push(a) })
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation((...a) => { warns.push(a) })
  return {
    errors, warns,
    restore: () => { errorSpy.mockRestore(); warnSpy.mockRestore() }
  }
}

test('PRs screen: start a session on a PR, then delete the task while it streams — no FK error', async () => {
  const { db, runner, api, child, boardId, spawns } = setup()

  // The PRs screen's "Start session" button.
  const { task } = await api.openPrSession(boardId, 1, 'fake', 'ok')
  await vi.waitFor(() => expect(spawns()).toBe(1)) // queued → spawned
  expect(runner.isActive(task.id)).toBe(true)
  const [run] = db.listRuns(task.id)
  expect(run).toBeDefined()
  expect(db.runEvents(run!.id).length).toBeGreaterThan(0)

  // The session is streaming normally before the delete.
  child.stdout.emit('data', textLine('working'))
  expect(db.runEvents(run!.id).some((e) => e.kind === 'text' && e.text === 'working')).toBe(true)

  const logs = captureLogs()
  try {
    const deleting = api.deleteTask(task.id)
    child.stdout.emit('data', textLine('while stopping'))
    child.emit('exit', 0); child.emit('close', 0)
    await deleting
    expect(db.listRuns(task.id)).toHaveLength(0)

    // The run row is gone; the still-open session's next line must be dropped, never trip the FK.
    expect(() => child.stdout.emit('data', textLine('late'))).not.toThrow()
    expect(db.runEvents(run!.id)).toEqual([])
    expect(logs.errors).toEqual([]) // pre-safe(): the FK throw propagates as an uncaught exception
    expect(logs.warns).toEqual([]) // pre-forget(): appendEvent logs "dropped session event for missing run"
  } finally {
    logs.restore()
  }
})

test('PRs screen: start a session on a PR, then delete the board while it streams — no FK error', async () => {
  const { db, runner, api, child, boardId, spawns } = setup()

  const { task } = await api.openPrSession(boardId, 1, 'fake', 'ok')
  await vi.waitFor(() => expect(spawns()).toBe(1)) // queued → spawned
  expect(runner.isActive(task.id)).toBe(true)
  const [run] = db.listRuns(task.id)
  child.stdout.emit('data', textLine('working'))

  const logs = captureLogs()
  try {
    const deleting = api.deleteBoard(boardId)
    child.stdout.emit('data', textLine('while stopping'))
    child.emit('exit', 0); child.emit('close', 0)
    await deleting
    expect(db.listRuns(task.id)).toHaveLength(0)

    expect(() => child.stdout.emit('data', textLine('late'))).not.toThrow()
    expect(db.runEvents(run!.id)).toEqual([])
    expect(logs.errors).toEqual([])
    expect(logs.warns).toEqual([])
  } finally {
    logs.restore()
  }
})

test('PRs screen: stop a running session, then a late line is still safe', async () => {
  const { db, runner, api, child, boardId, spawns } = setup()

  const { task } = await api.openPrSession(boardId, 1, 'fake', 'ok')
  await vi.waitFor(() => expect(spawns()).toBe(1)) // queued → spawned
  expect(runner.isActive(task.id)).toBe(true)
  const [run] = db.listRuns(task.id)

  expect(() => api.stopTask(task.id)).not.toThrow()
  // Stop only requests the kill; the run still exists, so a late line is persisted (no FK issue).
  expect(() => child.stdout.emit('data', textLine('after stop'))).not.toThrow()
  expect(db.runEvents(run!.id).some((e) => e.kind === 'text' && e.text === 'after stop')).toBe(true)
})

test('deletion keeps the card and checkout when its agent does not exit in time', async () => {
  const { api, db, child, boardId, spawns } = setup()
  const { task } = await api.openPrSession(boardId, 1, 'fake', 'ok')
  await vi.waitFor(() => expect(spawns()).toBe(1))
  await expect(api.deleteTask(task.id)).rejects.toThrow(/still running/)
  expect(db.getTask(task.id)).toMatchObject({ worktree_path: task.worktree_path, status: 'failed' })
  child.emit('exit', 0); child.emit('close', 0)
  await api.deleteTask(task.id)
  expect(() => db.getTask(task.id)).toThrow()
})

test('PRs screen: a follow-up queued behind the running session does not start once the card is deleted', async () => {
  const { runner, api, child, boardId, spawns } = setup()

  const { task } = await api.openPrSession(boardId, 1, 'fake', 'ok')
  await vi.waitFor(() => expect(spawns()).toBe(1)) // queued → spawned
  runner.followUp(task.id, 'steer') // interrupts the session and queues the follow-up behind it
  expect(spawns()).toBe(1)

  const deleting = api.deleteTask(task.id)
  child.emit('exit', 0); child.emit('close', 0) // the old session exits mid-delete, which pumps the queue
  await deleting

  expect(spawns()).toBe(1) // no fresh, undetached session for a card that is being deleted
  expect(runner.isActive(task.id)).toBe(false)
})
