import { deriveEpicStatus } from '../../shared/epics/epicStatus'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { VerificationCheck } from '../../shared/verification/types'
import { staleExplanation } from '../../renderer/src/verification/status'
import { fake } from '../../../test/fake-harness'
import { createApi } from './api'
import { createDb, type Db } from './db'
import { createFinisher } from '../delivery/finish'
import { createGit } from '../platform/git'
import { exec } from '../platform/proc'
import { createRunner } from '../execution/runner'
import { createVerifier, evaluateTaskVerification } from '../verification/verify'

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd }).toString().trim()

const until = async (cond: () => boolean, ms = 15_000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 25))
  }
}

const check = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: process.execPath, args: ['-e', 'process.exit(0)'],
  cwd: '', env: {}, required: true, timeoutSeconds: 30, ...patch
})

/**
 * The whole main process, wired exactly like the app: one live verification evaluator shared by the API and the
 * finish gate, a real verifier/runner/finisher, and a real Git repo + linked worktrees.
 */
function setup(o: { dbFile?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'baton-verify-int-'))
  const repo = join(root, 'repo')
  const origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'a.txt'), 'base\n')
  sh(repo, 'add', '.')
  sh(repo, 'commit', '-qm', 'init')
  sh(repo, 'remote', 'add', 'origin', origin)
  sh(repo, 'push', '-q', 'origin', 'main')

  const dbFile = o.dbFile ?? join(root, 'baton.db')
  const worktreeRoot = join(root, 'worktrees')
  const git = createGit(exec)
  const notes: string[] = []

  const notesFn = (kind: string, title: string, body: string) => notes.push(`${kind}|${title}|${body}`)

  function wire(database: Db) {
    const verification = (taskId: number) => evaluateTaskVerification({ db: database, git }, taskId)
    const verifier = createVerifier({ db: database, git, spawn, worktreeRoot, maxOutputBytes: 64 * 1024, killGraceMs: 500 })
    let finisher: ReturnType<typeof createFinisher>
    const runner = createRunner({
      db: database, harnesses: [fake], verifier, git, spawn,
      resolveBin: () => process.execPath,
      worktreeRoot,
      push: () => {},
      notify: notesFn as never,
      isFinishing: (id) => finisher.isFinishing(id),
      onFinishColumn: (id) => { finisher.finish(id, { auto: true }).catch(() => {}) }
    })
    finisher = createFinisher({
      db: database, git, worktreeRoot,
      isActive: runner.isActive, push: () => {}, notify: notesFn as never, activeWaitMs: 200, verification, onSettled: runner.pump
    })
    const api = createApi({
    limits: {} as never,
      db: database, runner, verifier, verification, finisher,
      breakdowns: {} as never, prs: {} as never, git, harnesses: [fake],
      exec: async () => ({ code: 0, stdout: '', stderr: '' }),
      resolveBin: () => process.execPath,
      pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
    })
    return { verifier, runner, finisher, api, verification }
  }

  const db = createDb(dbFile)
  const boardId = db.createBoard('b', repo, 'main', 'fake')
  const columns = db.getBoard(boardId).columns
  const backlog = columns.find((c) => c.name === 'Backlog')!
  const build = columns.find((c) => c.name === 'Build')!
  const review = columns.find((c) => c.name === 'Review')!
  const done = columns.find((c) => c.is_done)!
  // Entering Done auto-finishes the card: exactly what a user's drag does.
  db.updateColumn(done.id, { finish_on_enter: 1 })
  // The fake harness plays the scenario named by the model; both stages finish with [DONE].
  db.updateColumn(build.id, { trigger: { ...build.trigger!, model: 'ok' } })
  db.updateColumn(review.id, { trigger: { ...review.trigger!, model: 'ok' } })
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 0, binPaths: {} })

  const wired = wire(db)

  const setChecks = (checks: VerificationCheck[]) =>
    db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: checks })

  /** A task with a real linked worktree and one commit, without running an agent. */
  async function makeTask(title: string, o: { files?: Record<string, string> } = {}) {
    const id = db.createTask(boardId, backlog.id, title)
    const branch = `baton/${id}-${title}`
    const wt = join(worktreeRoot, String(boardId), String(id))
    await git.ensureWorktree(repo, 'main', branch, wt)
    for (const [name, content] of Object.entries(o.files ?? { 'work.txt': `${title}\n` })) writeFileSync(join(wt, name), content)
    await git.commitAll(wt, title)
    db.setTaskState(id, { branch, worktree_path: wt })
    for (const status of ['queued', 'running', 'succeeded'] as const) db.setStatus(id, status)
    return { id, branch, wt }
  }

  const moveToDone = (id: number) => wired.api.moveTask(id, done.id, 0)
  const finishFailed = async (id: number) => {
    await until(() => !wired.finisher.isFinishing(id) && db.getTask(id).finish_error !== null)
    return db.getTask(id).finish_error!
  }

  return {
    root, repo, origin, dbFile, worktreeRoot, db, boardId, backlog, build, review, done, git, notes,
    ...wired, makeTask, setChecks, moveToDone, finishFailed,
    rewire: (database: Db) => wire(database)
  }
}

const finishedNotifications = (notes: string[]) => notes.filter((n) => n.startsWith('finished|Finished:'))

test('a [DONE] build and an approved read-only review are not verification evidence: auto-finish is blocked', async () => {
  const s = setup()
  s.setChecks([check()])

  const id = s.api.createTask(s.boardId, s.backlog.id, 'feat')
  s.api.moveTask(id, s.build.id, 0)
  await until(() => s.db.getTask(id).status === 'succeeded' && !s.finisher.isFinishing(id))
  expect(s.db.getTask(id).branch).toBeTruthy()
  expect(s.db.getTask(id).worktree_path).toBeTruthy()

  s.api.moveTask(id, s.review.id, 0)
  await until(() => s.db.getTask(id).status === 'succeeded' && !s.finisher.isFinishing(id))

  // A successful agent session and a static (read-only) review approval leave no trusted evidence.
  expect(s.db.listVerificationRuns(s.boardId)).toEqual([])
  const status = await s.api.getTaskVerification(id)
  expect(status.checks).toHaveLength(1)
  expect(status.checks[0].outcome).toBe('not_run')

  const mainHead = sh(s.repo, 'rev-parse', 'HEAD')
  s.moveToDone(id)
  expect(await s.finishFailed(id)).toMatch(/Required verification/)
  const t = s.db.getTask(id)
  expect(t.finished_at).toBeNull()
  expect(t.attention).toBe('failed')
  expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(mainHead)
  expect(finishedNotifications(s.notes)).toEqual([])
}, 30_000)

test('unexecuted and failing required checks each block auto-finish without any finish side effect', async () => {
  const s = setup()
  s.setChecks([check({ id: 'unit', name: 'Unit tests', args: ['-e', 'process.exit(1)'] })])

  // Unexecuted: configured but never run.
  const never = await s.makeTask('never')
  const neverHead = sh(s.repo, 'rev-parse', 'HEAD')
  s.moveToDone(never.id)
  expect(await s.finishFailed(never.id)).toMatch(/not_run/)
  expect(s.db.getTask(never.id).finished_at).toBeNull()
  expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(neverHead)
  expect(existsSync(never.wt)).toBe(true)

  // Failing: a real command exits non-zero and records `failed`.
  const failing = await s.makeTask('failing')
  const [run] = await s.api.runTaskVerification(failing.id)
  expect(run).toMatchObject({ outcome: 'failed', exit_code: 1 })
  const failingHead = sh(s.repo, 'rev-parse', 'HEAD')
  s.moveToDone(failing.id)
  expect(await s.finishFailed(failing.id)).toMatch(/failed/)
  expect(s.db.getTask(failing.id).finished_at).toBeNull()
  expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(failingHead)
  expect(existsSync(failing.wt)).toBe(true)
  expect(finishedNotifications(s.notes)).toEqual([])
}, 30_000)

test('a Done card whose finish failed keeps its epic open and its dependents waiting until it finishes', async () => {
  const s = setup()
  s.setChecks([check({ id: 'unit', name: 'Unit tests', args: ['-e', 'process.exit(1)'] })])
  const epic = s.db.createEpic(s.boardId, 'E', '', '#000')
  const blocker = await s.makeTask('blocker')
  s.db.updateTask(blocker.id, { epic_id: epic })
  await s.api.runTaskVerification(blocker.id)
  const next = s.db.createTask(s.boardId, s.backlog.id, 'next')
  s.db.setBlockers(next, [blocker.id])
  const epicStatus = () => { const b = s.db.getBoard(s.boardId); return deriveEpicStatus(epic, b.columns, b.tasks) }

  s.moveToDone(blocker.id)
  expect(await s.finishFailed(blocker.id)).toMatch(/Required verification/)
  s.runner.pump()
  expect(s.db.getTask(next)).toMatchObject({ column_id: s.backlog.id, status: 'idle', blocked: true, auto_start: 1 })
  expect(epicStatus()).toBe('in_progress')

  await s.api.overrideTaskVerification(blocker.id, 'reviewed by hand')
  await s.api.finishTask(blocker.id)
  expect(epicStatus()).toBe('done')
  await until(() => s.db.getTask(next).column_id !== s.backlog.id) // started by the finish itself
  s.runner.stop(next)
  await until(() => !s.runner.isActive(next))
}, 30_000)

test('new commits and dirty worktrees make evidence stale and block auto-finish', async () => {
  const s = setup()
  s.setChecks([check()])

  // New commit after a passing run at SHA A.
  const committed = await s.makeTask('committed')
  const [first] = await s.api.runTaskVerification(committed.id)
  expect(first).toMatchObject({ outcome: 'passed', commit_sha: sh(committed.wt, 'rev-parse', 'HEAD') })
  const shaA = first.commit_sha
  writeFileSync(join(committed.wt, 'later.txt'), 'later\n')
  await s.git.commitAll(committed.wt, 'later')
  const shaB = sh(committed.wt, 'rev-parse', 'HEAD')

  const afterCommit = await s.api.getTaskVerification(committed.id)
  expect(afterCommit.currentSha).toBe(shaB)
  expect(afterCommit.checks[0]).toMatchObject({ outcome: 'passed', stale: true })
  expect(afterCommit.checks[0].run?.commit_sha).toBe(shaA)
  expect(staleExplanation(afterCommit.checks[0].run, afterCommit.currentSha, afterCommit.isDirty))
    .toContain(`HEAD changed from ${shaA} to ${shaB}`)

  const headBefore = sh(s.repo, 'rev-parse', 'HEAD')
  s.moveToDone(committed.id)
  expect(await s.finishFailed(committed.id)).toMatch(/stale/)
  expect(s.db.getTask(committed.id).finished_at).toBeNull()
  expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(headBefore)

  // Uncommitted change after a passing run at the current HEAD.
  const dirty = await s.makeTask('dirty')
  await s.api.runTaskVerification(dirty.id)
  writeFileSync(join(dirty.wt, 'uncommitted.txt'), 'dirty\n')
  const afterDirty = await s.api.getTaskVerification(dirty.id)
  expect(afterDirty.isDirty).toBe(true)
  expect(afterDirty.checks[0].stale).toBe(true)
  expect(staleExplanation(afterDirty.checks[0].run, afterDirty.currentSha, afterDirty.isDirty))
    .toContain('The task worktree has uncommitted changes')

  const dirtyHead = sh(s.repo, 'rev-parse', 'HEAD')
  s.moveToDone(dirty.id)
  expect(await s.finishFailed(dirty.id)).toMatch(/uncommitted changes/)
  expect(s.db.getTask(dirty.id).finished_at).toBeNull()
  expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(dirtyHead)
}, 30_000)

test('checks run in the task worktree with the configured environment, never in board.repo_path', async () => {
  const s = setup()
  s.setChecks([check({
    id: 'env', name: 'Environment', args: ['-e', 'console.log(process.cwd()); console.log(process.env.BATON_VERIFY_ENV)'],
    env: { BATON_VERIFY_ENV: 'task-environment-value' }
  })])
  const task = await s.makeTask('environment')

  const [run] = await s.api.runTaskVerification(task.id)
  expect(run.outcome).toBe('passed')
  expect(run.cwd).toBe(realpathSync(task.wt))
  expect(run.cwd).not.toBe(realpathSync(s.repo))

  const output = s.api.getVerificationOutput(run.output_ref!)
  expect(output).toBeTruthy()
  expect(output!.content).toContain(`cwd: ${realpathSync(task.wt)}`)
  expect(output!.content).toContain('task-environment-value')
  expect(output!.content).not.toContain(`cwd: ${realpathSync(s.repo)}`)

  // The task worktree is really a linked worktree of the board repo, not the main checkout.
  expect(sh(task.wt, 'rev-parse', '--show-toplevel')).toBe(realpathSync(task.wt))
  expect(sh(task.wt, 'rev-parse', '--git-common-dir')).not.toBe(sh(task.wt, 'rev-parse', '--git-dir'))
}, 30_000)

test('checks, outputs, stale state and overrides stay inspectable after an app restart', async () => {
  const s = setup()
  s.setChecks([check({ id: 'unit', name: 'Unit tests' }), check({ id: 'lint', name: 'Lint', args: ['-e', 'process.exit(2)'], required: false })])

  const verified = await s.makeTask('verified')
  const [passed] = await s.api.runTaskVerification(verified.id)
  expect(passed.outcome).toBe('passed')
  const passedOutputRef = passed.output_ref!

  const stale = await s.makeTask('stale')
  await s.api.runTaskVerification(stale.id)
  writeFileSync(join(stale.wt, 'later.txt'), 'later\n')
  await s.git.commitAll(stale.wt, 'later')
  const staleSha = sh(stale.wt, 'rev-parse', 'HEAD')

  const overridden = await s.makeTask('overridden')
  // Make the required check fail so the gate needs a human override.
  s.setChecks([check({ id: 'unit', name: 'Unit tests', args: ['-e', 'process.exit(3)'] }), check({ id: 'lint', name: 'Lint', required: false })])
  const runs = await s.api.runTaskVerification(overridden.id)
  const failed = runs.find((r) => r.check_id === 'unit')!
  expect(failed).toMatchObject({ check_id: 'unit', outcome: 'failed', exit_code: 3 })
  const failedOutputRef = failed.output_ref!
  const override = await s.api.overrideTaskVerification(overridden.id, 'Reviewed the failure by hand')
  const overrideSha = override.commit_sha

  s.db.close()

  // Simulated app restart: reopen the same database, recover, and rebuild every dependency.
  const reopened = createDb(s.dbFile)
  reopened.recover()
  try {
    expect(reopened.getVerificationConfig(s.boardId).verification_checks.map((c) => c.id)).toEqual(['unit', 'lint'])
    const restarted = s.rewire(reopened)

    const verifiedStatus = await restarted.api.getTaskVerification(verified.id)
    expect(verifiedStatus.checks.find((e) => e.check.id === 'unit')).toMatchObject({
      outcome: 'passed', stale: false
    })
    expect(verifiedStatus.checks[0].run?.output_ref).toBe(passedOutputRef)
    expect(restarted.api.getVerificationOutput(passedOutputRef)?.content).toContain('--- stdout ---')

    const overrideStatus = await restarted.api.getTaskVerification(overridden.id)
    const failedEvidence = overrideStatus.checks.find((e) => e.check.id === 'unit')!
    expect(failedEvidence).toMatchObject({ outcome: 'failed', stale: false })
    expect(failedEvidence.run?.output_ref).toBe(failedOutputRef)
    expect(restarted.api.getVerificationOutput(failedOutputRef)?.content).toContain('outcome: failed')
    expect(overrideStatus.override).toMatchObject({
      actor: override.actor, reason: 'Reviewed the failure by hand', commit_sha: overrideSha, invalidated_at: null
    })
    expect(overrideStatus.override_applies).toBe(true)

    const staleStatus = await restarted.api.getTaskVerification(stale.id)
    expect(staleStatus.currentSha).toBe(staleSha)
    expect(staleStatus.checks[0]).toMatchObject({ outcome: 'passed', stale: true })
    expect(staleExplanation(staleStatus.checks[0].run, staleStatus.currentSha, staleStatus.isDirty)).toContain('HEAD changed')

    // A commit after the restart invalidates the override but keeps the original check evidence intact.
    writeFileSync(join(overridden.wt, 'after-restart.txt'), 'later\n')
    await s.git.commitAll(overridden.wt, 'after restart')
    const invalidated = await restarted.api.getTaskVerification(overridden.id)
    expect(invalidated.override_applies).toBe(false)
    expect(invalidated.override?.id).toBe(override.id)
    expect(invalidated.override?.invalidated_at).not.toBeNull()
    const stillFailed = invalidated.checks.find((e) => e.check.id === 'unit')!
    expect(stillFailed).toMatchObject({ outcome: 'failed', stale: true })
    expect(stillFailed.run?.output_ref).toBe(failedOutputRef)
    expect(restarted.api.getVerificationOutput(failedOutputRef)?.content).toContain('outcome: failed')

    // Auto-finish remains blocked after the restart and after the override went stale.
    const headBefore = sh(s.repo, 'rev-parse', 'HEAD')
    restarted.api.moveTask(overridden.id, s.done.id, 0)
    await until(() => reopened.getTask(overridden.id).finish_error !== null)
    expect(reopened.getTask(overridden.id).finish_error).toMatch(/Required verification/)
    expect(reopened.getTask(overridden.id).finished_at).toBeNull()
    expect(sh(s.repo, 'rev-parse', 'HEAD')).toBe(headBefore)
  } finally {
    reopened.close()
  }
}, 30_000)

test('a failed npm test bounces to Build with the failing test output in the next prompt', async () => {
  const s = setup()
  // Insert Verify between Build and Review; a failure routes back to Build, one bounce only.
  const verify = s.db.addColumn(s.boardId, 'Verify')
  s.db.moveColumn(verify, 3) // Backlog, Plan, Build, Verify, Review, Done, Ad-hoc
  s.db.updateColumn(verify, { verify: { onSuccess: s.review.id, onFailure: s.build.id } })
  s.db.updateColumn(s.build.id, { trigger: { ...s.build.trigger!, model: 'ok', onSuccess: verify } })
  s.db.saveSettings({ ...s.db.getSettings(), maxFailureBounces: 1 })
  s.setChecks([check({ id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '' })])

  const script = "node -e \"console.error('FAIL: expected 1 to be 2'); process.exit(1)\""
  const task = await s.makeTask('npm-failure', {
    files: { 'package.json': JSON.stringify({ name: 'fixture', private: true, scripts: { test: script } }) }
  })
  s.api.moveTask(task.id, s.build.id, 0)

  await until(() => {
    const buildRuns = s.db.listRuns(task.id).filter((r) => r.column_id === s.build.id)
    return buildRuns.length >= 2 && s.db.runEvents(buildRuns[0].id).some((e) => e.kind === 'user')
  }, 30_000)

  const [secondBuild] = s.db.listRuns(task.id).filter((r) => r.column_id === s.build.id)
  const prompt = s.db.runEvents(secondBuild.id).filter((e) => e.kind === 'user')
    .map((e) => (e as { text: string }).text).join('\n')
  expect(prompt).toContain('Latest non-passing scripts')
  expect(prompt).toContain('Check: Unit tests (unit)')
  expect(prompt).toContain('Command: npm test')
  expect(prompt).toContain('Outcome: failed')
  expect(prompt).toContain('FAIL: expected 1 to be 2')

  // The evidence is the real failed npm test run for this card.
  const evidence = s.db.listTaskVerificationRuns(task.id)[0]
  expect(evidence).toMatchObject({ task_id: task.id, check_id: 'unit', outcome: 'failed' })
  expect(evidence.exit_code).not.toBe(0)
  expect(s.api.getVerificationOutput(evidence.output_ref!)?.content).toContain('FAIL: expected 1 to be 2')
}, 60_000)

test('a stopped-service preflight blocks a write step before the fake harness is invoked', async () => {
  const s = setup()
  s.setChecks([check({
    id: 'service', name: 'Service reachable', preflight: true,
    args: ['-e', 'console.error("connection refused: service is stopped"); process.exit(7)']
  })])

  const id = s.api.createTask(s.boardId, s.backlog.id, 'preflight-blocked')
  s.api.moveTask(id, s.build.id, 0)
  await until(() => s.db.getTask(id).status === 'blocked')

  const task = s.db.getTask(id)
  expect(task).toMatchObject({ column_id: s.build.id, status: 'blocked', failure_bounces: 0, attention: 'blocked' })
  expect(task.blocker).toMatchObject({ check_id: 'service', check_name: 'Service reachable', outcome: 'environment_blocked', exit_code: 7 })
  expect(task.blocker?.evidence).toContain('connection refused: service is stopped')
  expect(task.blocker?.suggested_action).toBe('Resolve the environment issue, then Resume.')
  expect(s.db.listRuns(id)).toEqual([]) // the fake harness never ran: no tokens were spent

  const [run] = s.db.listVerificationRuns(s.boardId).filter((r) => r.task_id === id)
  expect(run).toMatchObject({ check_id: 'service', outcome: 'environment_blocked', exit_code: 7 })
  const output = s.api.getVerificationOutput(run.output_ref!)!.content
  expect(output).toContain(process.execPath)
  expect(output).toContain('outcome: environment_blocked (exit 7)')
  expect(output).toContain('connection refused: service is stopped')
  expect(output).toContain(`cwd: ${realpathSync(task.worktree_path!)}`)
}, 30_000)

test('a genuine assertion failure stays failed and an agent claim never reclassifies it', async () => {
  const s = setup()
  s.setChecks([
    check({ id: 'service', name: 'Service reachable', preflight: true }),
    check({ id: 'assert', name: 'Assertion', args: ['-e', 'console.error("expected 1, got 2"); process.exit(1)'] })
  ])
  const task = await s.makeTask('assertion')

  const runs = await s.api.runTaskVerification(task.id)
  const assertion = runs.find((r) => r.check_id === 'assert')!
  expect(assertion).toMatchObject({ outcome: 'failed', exit_code: 1 })
  expect(s.api.getVerificationOutput(assertion.output_ref!)!.content).toContain('expected 1, got 2')

  // An agent later claims failure in its transcript. That claim is not verification evidence and must not rewrite
  // the deterministic assertion result into an environment block (or anything else).
  s.db.updateColumn(s.build.id, { trigger: { ...s.db.getColumn(s.build.id)!.trigger!, model: 'fail' } })
  s.api.moveTask(task.id, s.build.id, 0)
  await until(() => s.db.getTask(task.id).status === 'failed')
  expect(s.db.listRuns(task.id).length).toBeGreaterThan(0)
  expect(s.db.listRuns(task.id)[0].summary).toContain('boom')

  const after = await s.api.getTaskVerification(task.id)
  const evaluated = after.checks.find((e) => e.check.id === 'assert')!
  expect(evaluated).toMatchObject({ outcome: 'failed' })
  expect(evaluated.run?.id).toBe(assertion.id)
  expect(evaluated.run?.outcome).toBe('failed')
}, 30_000)
