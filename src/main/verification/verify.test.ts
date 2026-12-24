import { spawn, execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import type { VerificationCheck } from '../../shared/verification/types'
import { createDb } from '../platform/db'
import { createGit } from '../platform/git'
import { exec } from '../platform/proc'
import { createVerifier, evaluateTaskVerification } from './verify'

const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd }).toString().trim()

const check = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit', cmd: process.execPath, args: ['-e', 'process.exit(0)'],
  cwd: '', env: {}, required: true, timeoutSeconds: 30, ...patch
})

/** A check running a Node one-liner: portable on every platform, no shell. */
const node = (script: string, patch: Partial<VerificationCheck> = {}) =>
  check({ cmd: process.execPath, args: ['-e', script], ...patch })

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'baton-verify-'))
  const repo = join(root, 'repo')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'a.txt'), 'base\n')
  sh(repo, 'add', '.')
  sh(repo, 'commit', '-qm', 'init')

  const db = createDb(':memory:')
  const boardId = db.createBoard('b', repo, 'main', 'h')
  const base = db.getBoard(boardId).columns[0]
  const git = createGit(exec)
  const worktreeRoot = join(root, 'worktrees')
  const verifier = createVerifier({ db, git, spawn, worktreeRoot, maxOutputBytes: 64 * 1024, killGraceMs: 500 })

  const setChecks = (checks: VerificationCheck[]) =>
    db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: checks })

  /** A task with its own linked worktree (unless the test points it elsewhere) and one committed file. */
  async function makeTask(o: { branch?: string; worktree?: string; commit?: boolean; files?: Record<string, string> } = {}) {
    const id = db.createTask(boardId, base.id, 'task')
    const branch = o.branch ?? `baton/${id}-task`
    const wt = o.worktree ?? join(worktreeRoot, String(boardId), String(id))
    if (!o.worktree) await git.ensureWorktree(repo, 'main', branch, wt)
    for (const [name, content] of Object.entries(o.files ?? {})) {
      mkdirSync(dirname(join(wt, name)), { recursive: true })
      writeFileSync(join(wt, name), content)
    }
    if (o.commit !== false) {
      writeFileSync(join(wt, 'work.txt'), 'work\n')
      await git.commitAll(wt, 'work')
    }
    db.setTaskState(id, { branch, worktree_path: wt })
    return { id, branch, wt }
  }

  return { root, repo, db, boardId, base, git, verifier, worktreeRoot, setChecks, makeTask }
}

test('a clean checkout exiting 0 is passed, with commit-bound metadata and persisted output', async () => {
  const { db, boardId, verifier, setChecks, makeTask } = setup()
  const { id, wt } = await makeTask()
  setChecks([node('console.log("all green")')])
  const sha = sh(wt, 'rev-parse', 'HEAD')

  const [run] = await verifier.run(id)

  expect(run).toMatchObject({
    board_id: boardId, check_id: 'unit', commit_sha: sha, cmd: process.execPath,
    args: ['-e', 'console.log("all green")'], outcome: 'passed', exit_code: 0, worktree_dirty: 0
  })
  expect(run.cwd).toBe(realpathSync(wt))
  expect(run.started_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  expect(run.ended_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  expect(new Date(run.ended_at!).getTime()).toBeGreaterThanOrEqual(new Date(run.started_at).getTime())

  const output = db.getVerificationOutput(run.output_ref!)
  expect(output?.board_id).toBe(boardId)
  expect(output?.content).toContain('--- stdout ---')
  expect(output?.content).toContain('all green')
  expect(output?.content).toContain(`commit: ${sha}`)
})

test('run executes every configured check in order and records each', async () => {
  const { verifier, setChecks, makeTask, root } = setup()
  const { id } = await makeTask()
  const log = join(root, 'order.txt')
  setChecks([
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'first\\n')`, { id: 'first' }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'second\\n')`, { id: 'second' })
  ])
  const runs = await verifier.run(id)
  expect(runs.map((r) => [r.check_id, r.outcome])).toEqual([['first', 'passed'], ['second', 'passed']])
  expect(readFileSync(log, 'utf8')).toBe('first\nsecond\n')
})

test('an ordinary non-zero exit is failed with the original exit code', async () => {
  const { verifier, setChecks, makeTask } = setup()
  const { id } = await makeTask()
  setChecks([node('process.exit(3)')])
  const [run] = await verifier.run(id)
  expect(run).toMatchObject({ outcome: 'failed', exit_code: 3, worktree_dirty: 0 })
})

test('a missing or non-executable binary, and exit 126/127, are environment_blocked', async () => {
  const s = setup()
  const { id, wt } = await s.makeTask()
  const notExecutable = join(wt, 'not-executable.sh')
  writeFileSync(notExecutable, '#!/bin/sh\nexit 0\n')
  chmodSync(notExecutable, 0o644)

  s.setChecks([check({ id: 'missing', cmd: 'baton-definitely-not-installed-bin', args: [] })])
  expect((await s.verifier.runCheck(id, 'missing')).outcome).toBe('environment_blocked')

  s.setChecks([check({ id: 'eacces', cmd: notExecutable, args: [] })])
  expect((await s.verifier.runCheck(id, 'eacces')).outcome).toBe('environment_blocked')

  for (const code of [126, 127]) {
    s.setChecks([node(`process.exit(${code})`, { id: `exit-${code}` })])
    expect((await s.verifier.runCheck(id, `exit-${code}`)).outcome).toBe('environment_blocked')
  }
})

test('a missing, absolute, traversing, or symlink-escaping cwd is environment_blocked', async () => {
  const s = setup()
  const { id: taskId, wt, branch } = await s.makeTask()
  const outside = join(s.root, 'outside')
  mkdirSync(outside, { recursive: true })
  symlinkSync(s.repo, join(wt, 'escape'))

  const cases: [string, string][] = [
    ['missing', 'does/not/exist'],
    ['absolute', outside],
    ['traversal', '..'],
    ['symlink', 'escape']
  ]
  s.setChecks(cases.map(([checkId, cwd]) => node('process.exit(0)', { id: checkId, cwd })))
  for (const [checkId] of cases) {
    const run = await s.verifier.runCheck(taskId, checkId)
    expect(run, checkId).toMatchObject({ outcome: 'environment_blocked', commit_sha: sh(wt, 'rev-parse', 'HEAD') })
    expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/must be relative|does not exist|outside the task worktree|not a directory/)
  }
  expect(sh(wt, 'symbolic-ref', '--short', 'HEAD')).toBe(branch)
})

test('a task pointed at the board repository is environment_blocked and never runs there', async () => {
  const s = setup()
  const id = s.db.createTask(s.boardId, s.base.id, 'task')
  s.db.setTaskState(id, { branch: 'main', worktree_path: s.repo })
  const proof = join(s.root, 'proof.txt')
  s.setChecks([node(`require('node:fs').writeFileSync(${JSON.stringify(proof)}, 'ran')`, { cwd: '' })])

  const run = await s.verifier.runCheck(id, 'unit')
  expect(run.outcome).toBe('environment_blocked')
  expect(run.commit_sha).toBe('')
  expect(existsSync(proof)).toBe(false)
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/main checkout/)
})

test('a worktree on the wrong branch, or belonging to another repository, is environment_blocked', async () => {
  const s = setup()
  const { id: taskId, branch } = await s.makeTask()

  // Same repository, but checked out on another branch.
  const wrong = join(s.root, 'wrong-branch')
  await s.git.ensureWorktree(s.repo, 'main', 'other-branch', wrong)
  s.db.setTaskState(taskId, { worktree_path: wrong })
  s.setChecks([node('process.exit(0)')])
  const wrongBranch = await s.verifier.runCheck(taskId, 'unit')
  expect(wrongBranch.outcome).toBe('environment_blocked')
  expect(s.db.getVerificationOutput(wrongBranch.output_ref!)?.content).toMatch(/not the task branch/)

  // A worktree of a different repository, on the right branch name.
  const otherRepo = join(s.root, 'other-repo')
  execFileSync('git', ['init', '-q', '-b', 'main', otherRepo])
  writeFileSync(join(otherRepo, 'b.txt'), 'other\n')
  sh(otherRepo, 'add', '.')
  sh(otherRepo, 'commit', '-qm', 'other')
  const otherWt = join(s.root, 'other-worktree')
  await s.git.ensureWorktree(otherRepo, 'main', branch, otherWt)
  s.db.setTaskState(taskId, { worktree_path: otherWt })
  const other = await s.verifier.runCheck(taskId, 'unit')
  expect(other.outcome).toBe('environment_blocked')
  expect(s.db.getVerificationOutput(other.output_ref!)?.content).toMatch(/different git repository/)
})

test('checkout setup failures are environment_blocked', async () => {
  const s = setup()
  const id = s.db.createTask(s.boardId, s.base.id, 'task')
  s.db.setTaskState(id, { branch: 'bad branch name', worktree_path: join(s.worktreeRoot, 'missing') })
  s.setChecks([node('process.exit(0)')])
  const run = await s.verifier.runCheck(id, 'unit')
  expect(run.outcome).toBe('environment_blocked')
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/Could not create the task checkout/)
})

test('a missing task worktree is recreated from task.branch and then verified', async () => {
  const s = setup()
  const { id, wt, branch } = await s.makeTask()
  await s.git.removeWorktree(s.repo, wt) // the checkout is gone, but task.branch and the recorded path remain
  s.db.setTaskState(id, { worktree_path: wt })
  s.setChecks([node('console.log(process.cwd())')])

  const run = await s.verifier.runCheck(id, 'unit')
  expect(run.outcome).toBe('passed')
  expect(existsSync(wt)).toBe(true)
  expect(sh(wt, 'symbolic-ref', '--short', 'HEAD')).toBe(branch)
  expect(s.db.getTask(id).worktree_path).toBe(wt)
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toContain(realpathSync(wt))
})

test('ambient GIT_DIR is stripped from the check environment and cannot redirect the verifier', async () => {
  const s = setup()
  const { id, wt } = await s.makeTask()
  const other = join(s.root, 'other-repo')
  execFileSync('git', ['init', '-q', '-b', 'main', other])
  writeFileSync(join(other, 'x.txt'), 'x\n')
  sh(other, 'add', '.')
  sh(other, 'commit', '-qm', 'x')

  s.setChecks([node('console.log(`GIT_DIR=${process.env.GIT_DIR ?? "unset"} cwd=${process.cwd()}`)')])
  const expectedSha = sh(wt, 'rev-parse', 'HEAD') // before ambient variables are set: our own git would follow them too
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE, GIT_INDEX_FILE: process.env.GIT_INDEX_FILE }
  process.env.GIT_DIR = join(other, '.git')
  process.env.GIT_WORK_TREE = other
  process.env.GIT_INDEX_FILE = join(s.root, 'index')
  try {
    const run = await s.verifier.runCheck(id, 'unit')
    expect(run.outcome).toBe('passed')
    expect(run.commit_sha).toBe(expectedSha)
    const content = s.db.getVerificationOutput(run.output_ref!)!.content
    expect(content).toContain('GIT_DIR=unset')
    expect(content).toContain(`cwd=${realpathSync(wt)}`)
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('a modified tracked file before execution passes on exit 0 but is recorded dirty and stale', async () => {
  const s = setup()
  const { id, wt } = await s.makeTask()
  writeFileSync(join(wt, 'work.txt'), 'changed but not committed\n')
  s.setChecks([node('process.exit(0)')])
  const run = await s.verifier.runCheck(id, 'unit')
  expect(run).toMatchObject({ outcome: 'passed', exit_code: 0, worktree_dirty: 1 })
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/dirty before/)
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/evidence is stale/)
})

test('an untracked file before execution passes on exit 0 but is recorded dirty', async () => {
  const s = setup()
  const { id, wt } = await s.makeTask()
  writeFileSync(join(wt, 'new-file.txt'), 'untracked\n')
  s.setChecks([node('process.exit(0)')])
  const run = await s.verifier.runCheck(id, 'unit')
  expect(run).toMatchObject({ outcome: 'passed', exit_code: 0, worktree_dirty: 1 })
})

test('a worktree that becomes dirty during execution still passes on exit 0, recorded as a stale side effect', async () => {
  const s = setup()
  const { id } = await s.makeTask({ files: { 'tracked.txt': 'clean\n' } })
  s.setChecks([
    node(`require('node:fs').writeFileSync('tracked.txt', 'dirty now\\n')`, { id: 'modified' }),
    node(`require('node:fs').writeFileSync('untracked.txt', 'new\\n')`, { id: 'untracked' })
  ])
  for (const id2 of ['modified', 'untracked']) {
    const run = await s.verifier.runCheck(id, id2)
    expect(run, id2).toMatchObject({ outcome: 'passed', exit_code: 0, worktree_dirty: 1 })
    expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/became dirty/)
  }
})

test('a commit created during execution keeps the original commit_sha and marks the evidence stale', async () => {
  const s = setup()
  const { id, wt } = await s.makeTask()
  const before = sh(wt, 'rev-parse', 'HEAD')
  s.setChecks([node(
    "require('node:child_process').execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-m', 'agent commit'], { cwd: process.cwd() })"
  )])
  const run = await s.verifier.runCheck(id, 'unit')
  expect(run.outcome).toBe('passed')
  expect(run.worktree_dirty).toBe(1)
  expect(run.commit_sha).toBe(before)
  expect(sh(wt, 'rev-parse', 'HEAD')).not.toBe(before)
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/HEAD changed from/)
})

test('large stdout and stderr are persisted through output_ref with bounded content and truncation markers', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  s.setChecks([node('process.stdout.write("A".repeat(200000)); process.stderr.write("B".repeat(200000))')])
  const run = await s.verifier.runCheck(id, 'unit')
  expect(run.outcome).toBe('passed')
  const content = s.db.getVerificationOutput(run.output_ref!)!.content
  expect(content).toContain('A'.repeat(1024))
  expect(content).toContain('B'.repeat(1024))
  expect(content.match(/… \(output truncated\)/g)).toHaveLength(2)
  expect(content.length).toBeLessThan(200_000)
})

test('a timeout terminates the child process group, including a grandchild, and records a failure', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const marker = join(s.root, 'grandchild-ran.txt')
  const grandchild = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 1500)`
  const script = `
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' })
    setTimeout(() => {}, 60000)
  `
  s.setChecks([node(script, { timeoutSeconds: 1 })])

  const started = Date.now()
  const run = await s.verifier.runCheck(id, 'unit')
  expect(Date.now() - started).toBeLessThan(10_000)
  expect(run.outcome).toBe('failed')
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/Timed out after 1s/)
  await new Promise((r) => setTimeout(r, 2000))
  expect(existsSync(marker)).toBe(false)
})

test('cancellation terminates the active process group and records a non-passing outcome', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const started = join(s.root, 'started.txt')
  const marker = join(s.root, 'cancelled-grandchild.txt')
  const grandchild = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 1500)`
  const script = `
    require('node:fs').writeFileSync(${JSON.stringify(started)}, 'started')
    const { spawn } = require('node:child_process')
    spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' })
    setTimeout(() => {}, 60000)
  `
  s.setChecks([node(script, { timeoutSeconds: 30 })])

  const pending = s.verifier.runCheck(id, 'unit')
  await until(() => existsSync(started))
  expect(s.verifier.activeCount()).toBe(1)
  expect(s.verifier.cancel(id)).toBe(true)
  const run = await pending
  expect(run.outcome).toBe('failed')
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/cancelled/i)
  await new Promise((r) => setTimeout(r, 2000))
  expect(existsSync(marker)).toBe(false)
  expect(s.verifier.activeCount()).toBe(0)
})

test('a second verification of the same task is rejected while one is active', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  s.setChecks([node('setTimeout(() => {}, 60000)', { timeoutSeconds: 30 })])
  const pending = s.verifier.runCheck(id, 'unit')
  await until(() => s.verifier.isActive(id))
  await expect(s.verifier.runCheck(id, 'unit')).rejects.toThrow(/already running/)
  s.verifier.killAll({ force: true })
  expect((await pending).outcome).toBe('failed')
})

test('killAll and forceKillAll stop active checks (app quit)', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  s.setChecks([node('setTimeout(() => {}, 60000)', { timeoutSeconds: 30 })])
  const pending = s.verifier.runCheck(id, 'unit')
  await until(() => s.verifier.activeCount() === 1)
  s.verifier.killAll()
  const run = await pending
  expect(run.outcome).toBe('failed')
  expect(s.db.getVerificationOutput(run.output_ref!)?.content).toMatch(/Interrupted \(app closed\)/)
  expect(s.verifier.activeCount()).toBe(0)
})

test('preflight and regular checks are separate subsets with deterministic classification', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const log = join(s.root, 'subset-order.txt')
  s.setChecks([
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'regular-first\\n')`, { id: 'regular-first' }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'preflight-pass\\n')`, { id: 'preflight-pass', preflight: true }),
    node('process.exit(9)', { id: 'regular-fails' }),
    node('process.exit(7)', { id: 'preflight-fails', preflight: true })
  ])

  const preflight = await s.verifier.runPreflight(id)
  expect(preflight.map((run) => [run.check_id, run.outcome, run.exit_code])).toEqual([
    ['preflight-pass', 'passed', 0],
    ['preflight-fails', 'environment_blocked', 7]
  ])
  expect(readFileSync(log, 'utf8')).toBe('preflight-pass\n')

  const regular = await s.verifier.runRegular(id)
  expect(regular.map((run) => [run.check_id, run.outcome, run.exit_code])).toEqual([
    ['regular-first', 'passed', 0],
    ['regular-fails', 'failed', 9]
  ])
  expect(readFileSync(log, 'utf8')).toBe('preflight-pass\nregular-first\n')
})

test('a manual run executes preflights before regular checks and records evidence for each', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const log = join(s.root, 'manual-order.txt')
  s.setChecks([
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'regular\\n')`, { id: 'regular' }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'preflight\\n')`, { id: 'preflight', preflight: true })
  ])

  const runs = await s.verifier.run(id)
  expect(runs.map((run) => run.check_id)).toEqual(['preflight', 'regular'])
  expect(readFileSync(log, 'utf8')).toBe('preflight\nregular\n')
  for (const run of runs) expect(s.db.getVerificationOutput(run.output_ref!)).toBeTruthy()
})

test('a failing preflight persists its command, exit code and output as environment evidence', async () => {
  const s = setup()
  const { id, wt } = await s.makeTask()
  s.setChecks([node('console.error("service is not running"); process.exit(12)', { id: 'docker', name: 'Docker', preflight: true })])

  const [run] = await s.verifier.runPreflight(id)
  expect(run).toMatchObject({ check_id: 'docker', outcome: 'environment_blocked', exit_code: 12, worktree_dirty: 0 })
  const output = s.db.getVerificationOutput(run.output_ref!)!.content
  expect(output).toContain(`${process.execPath} -e`)
  expect(output).toContain(`cwd: ${realpathSync(wt)}`)
  expect(output).toContain('outcome: environment_blocked (exit 12)')
  expect(output).toContain('service is not running')
})

test('a board without preflight checks runs no preflight command and keeps regular failures failed', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const proof = join(s.root, 'preflight-ran.txt')
  s.setChecks([node(`require('node:fs').writeFileSync(${JSON.stringify(proof)}, 'ran'); process.exit(2)`, { id: 'unit' })])

  expect(await s.verifier.runPreflight(id)).toEqual([])
  expect(existsSync(proof)).toBe(false)
  const [run] = await s.verifier.runRegular(id)
  expect(run).toMatchObject({ outcome: 'failed', exit_code: 2 })
})

test('runScripts defaults to every non-preflight script in board order', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const log = join(s.root, 'scripts-all.txt')
  s.setChecks([
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'unit\\n')`, { id: 'unit' }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'gate\\n')`, { id: 'gate', preflight: true }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'lint\\n')`, { id: 'lint' })
  ])
  const runs = await s.verifier.runScripts(id)
  expect(runs.map((run) => run.check_id)).toEqual(['gate', 'unit', 'lint'])
  expect(readFileSync(log, 'utf8')).toBe('gate\nunit\nlint\n')
})

test('runScripts runs only the selected subset in board order', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const log = join(s.root, 'scripts-subset.txt')
  s.setChecks([
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'lint\\n')`, { id: 'lint' }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'unit\\n')`, { id: 'unit' }),
    node(`require('node:fs').appendFileSync(${JSON.stringify(log)}, 'e2e\\n')`, { id: 'e2e' })
  ])
  const runs = await s.verifier.runScripts(id, ['e2e', 'lint'])
  expect(runs.map((run) => run.check_id)).toEqual(['lint', 'e2e'])
  expect(readFileSync(log, 'utf8')).toBe('lint\ne2e\n')
})

test('a blocked preflight stops before any selected script runs', async () => {
  const s = setup()
  const { id } = await s.makeTask()
  const proof = join(s.root, 'selected-ran.txt')
  s.setChecks([
    node('process.exit(7)', { id: 'gate', preflight: true }),
    node(`require('node:fs').writeFileSync(${JSON.stringify(proof)}, 'ran')`, { id: 'unit' })
  ])
  const runs = await s.verifier.runScripts(id, ['unit'])
  expect(runs.map((run) => [run.check_id, run.outcome])).toEqual([['gate', 'environment_blocked']])
  expect(existsSync(proof)).toBe(false)
})

test('a zero-exit script with a dirty side effect passes and records stale evidence', async () => {
  const s = setup()
  const { id } = await s.makeTask({ files: { 'generated.txt': 'old\n' } })
  s.setChecks([node("require('node:fs').writeFileSync('generated.txt', 'new\\n')", { id: 'codegen' })])
  const [run] = await s.verifier.runScripts(id, ['codegen'])
  expect(run).toMatchObject({ check_id: 'codegen', outcome: 'passed', exit_code: 0, worktree_dirty: 1 })
  const status = await evaluateTaskVerification({ db: s.db, git: s.git }, id)
  expect(status.checks.find((e) => e.check.id === 'codegen')).toMatchObject({ outcome: 'passed', stale: true })
})
