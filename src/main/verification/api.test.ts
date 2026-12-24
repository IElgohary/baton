import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { VerificationCheck, VerificationRun } from '../../shared/verification/types'
import { setup, verificationCheck } from '../../../test/api-setup'

const verificationConfig = (checks: unknown[], required: unknown = 1) =>
  ({ verification_required: required, verification_checks: checks })

test('updateBoardVerification round-trips a valid trusted config and is the only verification mutation API', () => {
  const { api, db, boardId } = setup()
  const config = verificationConfig([
    verificationCheck(),
    verificationCheck({ id: 'types', name: 'Type check', cmd: 'npm', args: ['run', 'typecheck'], cwd: '', env: {}, required: false, timeoutSeconds: 30 })
  ])
  const saved = api.updateBoardVerification(boardId, config as never)
  expect(saved).toEqual(config)
  expect(db.getVerificationConfig(boardId)).toEqual(config)
  expect(db.getBoard(boardId).board).toMatchObject(config)

  expect(Object.keys(api).filter((name) => /verification/i.test(name))).toEqual([
    'updateBoardVerification', 'runTaskVerification', 'getTaskVerification', 'getVerificationOutput',
    'overrideTaskVerification', 'clearTaskVerificationOverride'
  ])
})

test('updateBoardVerification accepts preflight flags, defaults an omitted flag to false, and rejects non-booleans', () => {
  const { api, db, boardId } = setup()
  const withFlags = verificationConfig([
    verificationCheck({ id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], preflight: true }),
    verificationCheck({ id: 'unit', name: 'Unit tests', preflight: false })
  ])
  expect(api.updateBoardVerification(boardId, withFlags as never)).toEqual(withFlags)

  const omitted = verificationCheck({ id: 'legacy' }) as Partial<VerificationCheck>
  delete omitted.preflight
  const saved = api.updateBoardVerification(boardId, verificationConfig([omitted]) as never)
  expect(saved.verification_checks[0].preflight).toBe(false)
  expect(db.getVerificationConfig(boardId).verification_checks[0].preflight).toBe(false)

  for (const preflight of ['yes', 1, null]) {
    expect(() => api.updateBoardVerification(boardId, verificationConfig([verificationCheck({ preflight: preflight as never })]) as never))
      .toThrow(/preflight must be a boolean/)
  }
  expect(db.getVerificationConfig(boardId).verification_checks[0].id).toBe('legacy')
})

test('updateBoardVerification rejects malformed configs without changing the stored config', () => {
  const { api, db, boardId } = setup()
  const valid = verificationConfig([verificationCheck()])
  api.updateBoardVerification(boardId, valid as never)

  const noField = (field: keyof VerificationCheck) => {
    const check = verificationCheck()
    delete (check as Partial<VerificationCheck>)[field]
    return verificationConfig([check])
  }
  const bad: [string, unknown][] = [
    ['null config', null],
    ['not an object', 'nope'],
    ['missing required flag', { verification_checks: [] }],
    ['boolean required flag', verificationConfig([], true)],
    ['checks not an array', { verification_required: 1, verification_checks: {} }],
    ['unknown top-level field', { ...valid, extra: true }],
    ['empty id', verificationConfig([verificationCheck({ id: '  ' })])],
    ['empty name', verificationConfig([verificationCheck({ name: '  ' })])],
    ['empty command', verificationConfig([verificationCheck({ cmd: '  ' })])],
    ['shell command line in cmd', verificationConfig([verificationCheck({ cmd: 'npm test' })])],
    ['duplicate ids', verificationConfig([verificationCheck(), verificationCheck({ name: 'Again' })])],
    ['args as a string', verificationConfig([verificationCheck({ args: 'test --run' as never })])],
    ['non-string args', verificationConfig([verificationCheck({ args: ['test', 2] as never })])],
    ['absolute cwd', verificationConfig([verificationCheck({ cwd: '/tmp' })])],
    ['windows absolute cwd', verificationConfig([verificationCheck({ cwd: 'C:\\tmp' })])],
    ['parent cwd', verificationConfig([verificationCheck({ cwd: '../outside' })])],
    ['parent cwd segment', verificationConfig([verificationCheck({ cwd: 'src/../../outside' })])],
    ['null byte cwd', verificationConfig([verificationCheck({ cwd: 'src\u0000x' })])],
    ['invalid env name', verificationConfig([verificationCheck({ env: { 'BAD-NAME': '1' } })])],
    ['non-string env value', verificationConfig([verificationCheck({ env: { CI: 1 } as never })])],
    ['GIT_DIR', verificationConfig([verificationCheck({ env: { GIT_DIR: '/tmp/git' } })])],
    ['GIT_WORK_TREE', verificationConfig([verificationCheck({ env: { GIT_WORK_TREE: '/tmp/wt' } })])],
    ['GIT_COMMON_DIR', verificationConfig([verificationCheck({ env: { GIT_COMMON_DIR: '/tmp/common' } })])],
    ['GIT_INDEX_FILE', verificationConfig([verificationCheck({ env: { GIT_INDEX_FILE: '/tmp/index' } })])],
    ['git env lowercase', verificationConfig([verificationCheck({ env: { git_dir: '/tmp/git' } })])],
    ['non-boolean required', verificationConfig([verificationCheck({ required: 'yes' as never })])],
    ['missing timeout', noField('timeoutSeconds')],
    ['fractional timeout', verificationConfig([verificationCheck({ timeoutSeconds: 1.5 })])],
    ['zero timeout', verificationConfig([verificationCheck({ timeoutSeconds: 0 })])],
    ['negative timeout', verificationConfig([verificationCheck({ timeoutSeconds: -1 })])],
    ['unbounded timeout', verificationConfig([verificationCheck({ timeoutSeconds: 3601 })])],
    ['string timeout', verificationConfig([verificationCheck({ timeoutSeconds: '60' as never })])],
    ['unknown check field', verificationConfig([{ ...verificationCheck(), extra: true }])],
    ['missing check field', noField('name')],
    ['unknown board', valid]
  ]
  for (const [label, config] of bad) {
    if (label === 'unknown board') {
      expect(() => api.updateBoardVerification(9999, config as never), label).toThrow(/Board 9999 not found/)
    } else {
      expect(() => api.updateBoardVerification(boardId, config as never), label).toThrow()
    }
    expect(db.getVerificationConfig(boardId), label).toEqual(valid)
  }
})

const apiVerificationCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '', env: {}, required: true, timeoutSeconds: 30, ...patch
})
const apiVerificationRun = (patch: Partial<VerificationRun> = {}): VerificationRun => ({
  id: 1, board_id: 1, task_id: 1, check_id: 'unit', commit_sha: 'sha-1', cmd: 'npm', args: ['test'], cwd: '/repo',
  worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '2024-01-01 10:00:00',
  ended_at: '2024-01-01 10:00:01', output_ref: null, ...patch
})

test('runTaskVerification delegates to the verifier without changing the card stage or status', async () => {
  const calls: number[] = []
  const runs = [apiVerificationRun()]
  const { api, db, col, boardId } = setup({
    verifier: { run: async (taskId: number) => { calls.push(taskId); return runs } }
  })
  const id = db.createTask(boardId, col.id, 'verify me')
  db.setTaskState(id, { branch: 'baton/1-verify-me' })
  const before = db.getTask(id)

  await expect(api.runTaskVerification(id)).resolves.toEqual(runs)
  expect(calls).toEqual([id])
  expect(db.getTask(id)).toMatchObject({ column_id: before.column_id, status: before.status, failure_bounces: before.failure_bounces })
})

test('getTaskVerification evaluates persisted runs and overrides against the live worktree, then detects staleness', async () => {
  const worktree = mkdtempSync(join(tmpdir(), 'baton-api-verify-'))
  let head = 'sha-1'
  let dirty = false
  const { api, db, col, boardId } = setup({
    git: {
      assertBranch: async (_r: string, n: string) => { if (n !== 'main') throw new Error('bad') },
      headSha: async () => head,
      isDirty: async () => dirty,
      branchSha: async () => 'branch-sha'
    } as never
  })
  const check = apiVerificationCheck()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [check] })
  const id = db.createTask(boardId, col.id, 'status')
  db.setTaskState(id, { branch: 'baton/1-status', worktree_path: worktree })
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: id, check_id: 'unit', commit_sha: 'sha-1', cmd: 'npm', args: ['test'], cwd: worktree,
    worktree_dirty: 0, outcome: 'passed', exit_code: 0, ended_at: '2024-01-01 10:00:01', output_ref: 'out'
  })
  db.saveVerificationOverride({ board_id: boardId, check_id: 'unit', actor: 'Islam', reason: 'reviewed', commit_sha: 'sha-1' })

  const current = await api.getTaskVerification(id)
  expect(current).toMatchObject({ taskId: id, boardId, currentSha: 'sha-1', isDirty: false })
  expect(current.checks[0]).toMatchObject({ run: { id: runId }, outcome: 'passed', stale: false, override_applies: true })

  head = 'sha-2' // a new commit makes the old passing run stale
  const newCommit = await api.getTaskVerification(id)
  expect(newCommit).toMatchObject({ currentSha: 'sha-2', isDirty: false })
  expect(newCommit.checks[0]).toMatchObject({ outcome: 'passed', stale: true, override_applies: false })

  head = 'sha-1'
  dirty = true // an uncommitted edit invalidates the same run too
  const dirtyWorktree = await api.getTaskVerification(id)
  expect(dirtyWorktree).toMatchObject({ currentSha: 'sha-1', isDirty: true })
  expect(dirtyWorktree.checks[0]).toMatchObject({ stale: true, override_applies: false })
})

test('getTaskVerification falls back to the task branch SHA when there is no worktree', async () => {
  const { api, db, col, boardId } = setup({
    git: {
      assertBranch: async (_r: string, n: string) => { if (n !== 'main') throw new Error('bad') },
      branchSha: async () => 'branch-sha',
      headSha: async () => { throw new Error('no worktree') },
      isDirty: async () => { throw new Error('no worktree') }
    } as never
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [apiVerificationCheck()] })
  const id = db.createTask(boardId, col.id, 'branch only')
  db.setTaskState(id, { branch: 'baton/1-branch-only' })
  expect(await api.getTaskVerification(id)).toMatchObject({ currentSha: 'branch-sha', isDirty: false })
})

test('getVerificationOutput returns persisted output and undefined for a missing reference', () => {
  const { api, db, boardId } = setup()
  db.saveVerificationOutput({ output_ref: 'out-1', board_id: boardId, content: 'logs\n' })
  expect(api.getVerificationOutput('out-1')).toMatchObject({ output_ref: 'out-1', board_id: boardId, content: 'logs\n' })
  expect(api.getVerificationOutput('missing')).toBeUndefined()
})

test('overrideTaskVerification records a trusted actor, timestamp and revision; clearing removes it without rewriting evidence', async () => {
  const worktree = mkdtempSync(join(tmpdir(), 'baton-api-override-'))
  let dirty = false
  const { api, db, col, boardId } = setup({
    git: {
      assertBranch: async (_r: string, n: string) => { if (n !== 'main') throw new Error('bad') },
      headSha: async () => 'sha-1',
      isDirty: async () => dirty,
      branchSha: async () => 'branch-sha'
    } as never
  })
  const check = apiVerificationCheck()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [check] })
  const id = db.createTask(boardId, col.id, 'override')
  db.setTaskState(id, { branch: 'baton/1-override', worktree_path: worktree })
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: id, check_id: 'unit', commit_sha: 'sha-1', cmd: 'npm', args: ['test'], cwd: worktree,
    worktree_dirty: 0, outcome: 'failed', exit_code: 1, ended_at: '2024-01-01 10:00:01'
  })

  await expect(api.overrideTaskVerification(id, '   ')).rejects.toThrow(/reason/i)
  await expect(api.overrideTaskVerification(id, 'x'.repeat(10_001))).rejects.toThrow(/too long/)
  const noBranch = db.createTask(boardId, col.id, 'no branch')
  await expect(api.overrideTaskVerification(noBranch, 'reviewed')).rejects.toThrow(/no branch/)

  dirty = true
  await expect(api.overrideTaskVerification(id, 'reviewed')).rejects.toThrow(/uncommitted changes/)
  dirty = false
  const before = Date.now()
  const override = await api.overrideTaskVerification(id, '  Reviewed manually  ')
  expect(override).toMatchObject({ task_id: id, reason: 'Reviewed manually', commit_sha: 'sha-1', invalidated_at: null })
  expect(override.actor.trim()).not.toBe('')
  expect(new Date(override.created_at).getTime()).toBeGreaterThanOrEqual(before)
  expect(db.getVerificationRun(runId)?.outcome).toBe('failed') // the override is separate metadata

  const status = await api.getTaskVerification(id)
  expect(status.override).toMatchObject({ id: override.id, reason: 'Reviewed manually', commit_sha: 'sha-1' })
  expect(status.override_applies).toBe(true)
  expect(status.checks[0]).toMatchObject({ outcome: 'failed', stale: false }) // never turned into passed

  expect(api.clearTaskVerificationOverride(id)).toEqual({ ok: true })
  expect(db.getLatestTaskVerificationOverride(id)).toBeUndefined()
  expect((await api.getTaskVerification(id)).override).toBeNull()
  expect(db.getVerificationRun(runId)?.outcome).toBe('failed')
})

test('updateBoardVerification preserves a bounded suggestedAction and rejects malformed values', () => {
  const { api, db, boardId } = setup()
  const config = verificationConfig([verificationCheck({ suggestedAction: '  Start Docker, then Resume.  ' })])
  const saved = api.updateBoardVerification(boardId, config as never)
  expect(saved.verification_checks[0].suggestedAction).toBe('Start Docker, then Resume.')
  expect(db.getVerificationConfig(boardId).verification_checks[0].suggestedAction).toBe('Start Docker, then Resume.')

  for (const suggestedAction of [1, null, 'x'.repeat(2_001), 'bad\u0000action']) {
    expect(() => api.updateBoardVerification(boardId, verificationConfig([verificationCheck({ suggestedAction: suggestedAction as never })]) as never))
      .toThrow(/suggestedAction is invalid/)
  }
  // The stored config is unchanged after each rejected write.
  expect(db.getVerificationConfig(boardId).verification_checks[0].suggestedAction).toBe('Start Docker, then Resume.')
})

test('updateBoardScripts accepts legacy field names but stores one canonical script list', () => {
  const { api, db, boardId } = setup()
  const scripts = [verificationCheck({ id: 'unit' })]
  const saved = api.updateBoardScripts(boardId, { verification_required: 1, scripts } as never)
  expect(saved).toEqual({ scripts_required: 1, scripts })
  expect(db.getVerificationConfig(boardId)).toEqual({ verification_required: 1, verification_checks: scripts })
  expect(db.getBoard(boardId).board).toMatchObject({ scripts_required: 1, scripts })
})

