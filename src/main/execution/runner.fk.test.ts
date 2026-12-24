import { EventEmitter } from 'node:events'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import { fake } from '../../../test/fake-harness'
import { createDb } from '../app/db'
import { createRunner, type RunnerDeps } from './runner'

/**
 * Regression test for the PRs-screen crash
 * "Uncaught Exception: Error: FOREIGN KEY constraint failed" from appendEvent
 * (`INSERT INTO run_events (run_id, event) VALUES (?, ?)`, src/main/execution/repository.ts:107).
 *
 * Trigger (confirmed, pre-fix): `api.deleteTask`/`api.deleteBoard` kill the session
 * (`runner.forget`) and then call `finisher.cleanup(id, { waitForStop: true })`,
 * but swallow cleanup's "still running" refusal with `.catch(() => {})` and delete
 * the row anyway (src/main/app/delete.ts). Deleting the task cascades runs (and, through
 * `runs`, run_events). The session keeps streaming; the next parsed stdout line
 * calls `record` → `appendEvent` against the now-missing run, and because `record`
 * runs inside the stdout `'data'` handler the throw becomes an uncaught
 * main-process exception.
 *
 * A PR session always has a persisted run: `startSingle` (src/main/execution/agent-step.ts) calls `db.createRun`
 * before defining `record`/emitting anything, so the FK failure is
 * necessarily "run was deleted", never "run never created".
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

test('deleting a task while a PR session is still streaming does not throw FOREIGN KEY', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 5, binPaths: {} })
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const backlog = db.getBoard(boardId).columns[0]

  const child = manualChild()
  const deps: RunnerDeps = {
    db,
    harnesses: [fake],
    spawn: (() => child) as unknown as RunnerDeps['spawn'],
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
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
    resolveBin: () => '/usr/bin/node',
    worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-fk-')),
    push: () => {}
  }
  const runner = createRunner(deps)

  const id = db.createTask(boardId, backlog.id, 'PR #1: fix', 'ctx')
  const worktree = mkdtempSync(join(tmpdir(), 'baton-fk-wt-'))
  db.setTaskState(id, { pr_number: 1, pr_url: 'https://example.test/o/r/pull/1', branch: 'feat/pr-1', worktree_path: worktree })

  // (a) PRs-screen path: a writable ad-hoc session.
  db.updateTask(id, { harness: 'fake', model: 'ok' }) // openPrSession sets these
  runner.startAdhoc(id)

  // The run is created synchronously, before any event: a PR session can
  // never start with no persisted run, so the FK error must be a deleted run.
  expect(db.listRuns(id)).toHaveLength(1)
  await vi.waitFor(() => expect(db.runEvents(db.listRuns(id)[0]!.id).some((e) => e.kind === 'user')).toBe(true)) // queued → spawned
  const [run] = db.listRuns(id)
  expect(run).toBeDefined()
  expect(db.runEvents(run!.id).length).toBeGreaterThan(0)

  // (b) Delete the task (cascades runs + run_events) while the session is still alive.
  db.deleteTask(id)
  expect(db.listRuns(id)).toHaveLength(0)

  // The session keeps streaming: the next parsed line → record() → appendEvent(runId, …).
  const line = JSON.stringify({ t: 'text', v: 'still working' }) + '\n'
  expect(() => child.stdout.emit('data', line)).not.toThrow()
})
