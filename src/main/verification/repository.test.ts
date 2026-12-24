import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { createDb } from '../app/db'
import { verificationCheck, fileDb } from '../../../test/db-helpers'

test('verification config round-trips across reopening the database', () => {
  const file = fileDb()
  const checks = [
    verificationCheck('unit', { name: 'Unit tests', args: ['test', '--run'], env: { CI: '1', NODE_ENV: 'test' }, timeoutSeconds: 120 }),
    verificationCheck('types', { name: 'Type check', cmd: 'npm', args: ['run', 'typecheck'], required: false, timeoutSeconds: 30 })
  ]
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: checks })
  expect(db.getBoard(boardId).board).toMatchObject({ verification_required: 1, verification_checks: checks })
  db.close()

  db = createDb(file)
  expect(db.getVerificationConfig(boardId)).toEqual({ verification_required: 1, verification_checks: checks })
  expect(db.listBoards()[0]).toMatchObject({ verification_required: 1, verification_checks: checks })
  expect(db.getBoard(boardId).board).not.toHaveProperty('verification_checks_json')
  db.close()
})

test('legacy board JSON checks without preflight load as regular checks and round-trip without a migration', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('legacy', '/repo', 'main', 'h')
  db.close()

  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE boards SET verification_checks_json = ? WHERE id = ?').run(JSON.stringify([{
    id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '', env: {}, required: true, timeoutSeconds: 60
  }]), boardId)
  raw.close()

  db = createDb(file)
  expect(db.getVerificationConfig(boardId).verification_checks[0]).toMatchObject({ id: 'unit', preflight: false })
  expect(db.getBoard(boardId).board.verification_checks[0]).toMatchObject({ id: 'unit', preflight: false })
  db.setVerificationConfig(boardId, db.getVerificationConfig(boardId))
  db.close()

  db = createDb(file)
  expect(db.getVerificationConfig(boardId).verification_checks[0]).toMatchObject({ id: 'unit', preflight: false })
  db.close()
})

test('verification runs and outputs persist across reopening; output is looked up by output_ref', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'task')
  db.saveVerificationOutput({ output_ref: 'run-1-output', board_id: boardId, content: '2 tests failed\n' })
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'a1b2c3d', cmd: 'npm', args: ['test'], cwd: '/repo/wt',
    worktree_dirty: 1, outcome: 'failed', exit_code: 1, started_at: '2024-01-01 10:00:00',
    ended_at: '2024-01-01 10:00:02', output_ref: 'run-1-output'
  })
  db.close()

  db = createDb(file)
  expect(db.listVerificationRuns(boardId)).toEqual([{
    id: runId, board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'a1b2c3d', cmd: 'npm', args: ['test'], cwd: '/repo/wt',
    worktree_dirty: 1, outcome: 'failed', exit_code: 1, started_at: '2024-01-01 10:00:00',
    ended_at: '2024-01-01 10:00:02', output_ref: 'run-1-output'
  }])
  expect(db.getVerificationOutput('run-1-output')).toMatchObject({ board_id: boardId, content: '2 tests failed\n' })
  expect(db.getVerificationOutput('missing')).toBeUndefined()
  expect(db.listVerificationOutputs(boardId)).toMatchObject([{ output_ref: 'run-1-output', content: '2 tests failed\n' }])
  db.close()
})

test('verification overrides save, read and clear without deleting run evidence', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'task')
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'abc123', cmd: 'npm', args: ['test'], cwd: '/repo',
    worktree_dirty: 0, outcome: 'failed', exit_code: 1, ended_at: '2024-01-01 10:00:00'
  })
  const overrideId = db.saveVerificationOverride({
    board_id: boardId, check_id: 'unit', actor: 'Islam', reason: 'Staging credentials unavailable', commit_sha: 'abc123'
  })
  expect(db.listVerificationOverrides(boardId)).toMatchObject([{
    id: overrideId, board_id: boardId, check_id: 'unit', actor: 'Islam', reason: 'Staging credentials unavailable', commit_sha: 'abc123'
  }])
  // Re-recording the same board/check/revision replaces the reason rather than duplicating it.
  db.saveVerificationOverride({ board_id: boardId, check_id: 'unit', actor: 'Islam', reason: 'Updated reason', commit_sha: 'abc123' })
  expect(db.listVerificationOverrides(boardId)).toMatchObject([{ actor: 'Islam', reason: 'Updated reason' }])
  db.clearVerificationOverride(boardId, 'unit')
  expect(db.listVerificationOverrides(boardId)).toEqual([])
  expect(db.listVerificationRuns(boardId).map((r) => r.id)).toEqual([runId])
  db.close()
})
