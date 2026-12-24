import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { buildTicketChatAttribution } from '../../../shared/usage/observations'
import { createDb } from '../../app/db'
import { LEGACY_STOCK_BUILD_PROMPT } from './migrations'
import { STOCK_BUILD_PROMPT } from '../../../shared/board/workflowTemplates'
import { usageTokens, observedAt, usageObservation, verificationCheck, fileDb } from '../../../../test/db-helpers'

test('a new database reaches user_version 32 with the full schema', () => {
  const file = fileDb()
  createDb(file).close()
  const raw = new DatabaseSync(file)
  expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 32 })
  raw.close()
})

test('migrating from PRAGMA user_version = 25 adds queued_correction with default 0', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  const db1 = createDb(file)
  const boardId = db1.createBoard('b', '/repo', 'main', 'h')
  const task = db1.createTask(boardId, db1.getBoard(boardId).columns[1].id, 't')
  db1.close()

  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE tasks DROP COLUMN queued_correction; PRAGMA user_version = 25;')
  raw.close()

  const db2 = createDb(file)
  db2.enqueue(task, false)
  expect(db2.queued()[0].correction).toBeUndefined()
  db2.enqueue(task, false, null, [], true)
  expect(db2.queued()[0].correction).toBe(true)
  db2.close()
})

test('upgrade backfills auto_start for tasks that already have blockers', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'x.db')
  let db = createDb(file)
  const id = db.createBoard('b', '/r', 'main', 'h')
  const [backlog] = db.getBoard(id).columns
  const a = db.createTask(id, backlog.id, 'a'), b = db.createTask(id, backlog.id, 'b')
  db.setBlockers(b, [a])
  db.close()
  const raw = new DatabaseSync(file) // simulate a DB from before the column existed (and before versioning)
  raw.exec('ALTER TABLE tasks DROP COLUMN auto_start; PRAGMA user_version = 0')
  raw.close()
  db = createDb(file)
  expect([db.getTask(a).auto_start, db.getTask(b).auto_start]).toEqual([0, 1])
})

test('upgrade moves session events from the old text blob into run_events', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'x.db')
  let db = createDb(file)
  const id = db.createBoard('b', '/r', 'main', 'h')
  const col = db.getBoard(id).columns[1]
  const run = db.createRun({ task_id: db.createTask(id, col.id, 't'), column_id: col.id, harness: 'h', model: '' })
  db.close()
  const raw = new DatabaseSync(file) // a pre-versioning DB: events stored as JSONL text on runs
  raw.exec(`DROP TABLE run_events; ALTER TABLE runs ADD COLUMN events TEXT NOT NULL DEFAULT ''; PRAGMA user_version = 0`)
  raw.prepare('UPDATE runs SET events = ? WHERE id = ?').run('{"kind":"user","text":"a\\nb"}\n{"kind":"info","text":"x"}\n', run)
  raw.close()
  db = createDb(file)
  expect(db.runEvents(run)).toEqual([{ kind: 'user', text: 'a\nb' }, { kind: 'info', text: 'x' }])
  db.appendEvent(run, { kind: 'info', text: 'y' })
  expect(db.runEvents(run).at(-1)).toEqual({ kind: 'info', text: 'y' })
})

test('upgrade adds published_at/finished_at and keeps existing boards\' finish modes', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'x.db')
  let db = createDb(file)
  const merged = db.createBoard('merged', '/r', 'main', 'h', 'merge')
  const pr = db.createBoard('pr', '/r', 'main', 'h', 'pr')
  const col = db.getBoard(merged).columns[1]
  const task = db.createTask(merged, col.id, 't')
  db.close()
  const raw = new DatabaseSync(file) // simulate a DB from before step 6 ran
  raw.exec('ALTER TABLE tasks DROP COLUMN published_at; ALTER TABLE tasks DROP COLUMN finished_at; PRAGMA user_version = 5')
  raw.close()
  db = createDb(file)
  expect([db.getBoard(merged).board.finish_mode, db.getBoard(pr).board.finish_mode]).toEqual(['merge', 'pr'])
  const t = db.getTask(task)
  expect([t.published_at, t.finished_at]).toEqual([null, null])
  db.setTaskState(task, { published_at: 'now', finished_at: 'later' })
  expect(db.getTask(task)).toMatchObject({ published_at: 'now', finished_at: 'later' })
})

test('migrating from PRAGMA user_version = 6 adds failure_bounces with default 0', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  const db1 = createDb(file)
  const boardId = db1.createBoard('b', '/repo', 'main', 'antigravity')
  const task = db1.createTask(boardId, db1.getBoard(boardId).columns[0].id, 't')
  db1.close()

  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE tasks DROP COLUMN failure_bounces; PRAGMA user_version = 6;')
  raw.close()

  const db2 = createDb(file)
  expect(db2.getTask(task).failure_bounces).toBe(0)
  db2.setTaskState(task, { failure_bounces: 1 })
  expect(db2.getTask(task).failure_bounces).toBe(1)
  db2.close()
})

test('migrating from PRAGMA user_version = 24 adds nullable checkout identity to runs', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  const db1 = createDb(file)
  const boardId = db1.createBoard('b', '/repo', 'main', 'antigravity')
  const col = db1.getBoard(boardId).columns[1]
  const task = db1.createTask(boardId, col.id, 't')
  const run = db1.createRun({ task_id: task, column_id: col.id, harness: 'h', model: '' })
  db1.finishRun(run, true, 'done')
  db1.close()

  const raw = new DatabaseSync(file) // simulate a DB from before step 25 ran
  raw.exec('ALTER TABLE runs DROP COLUMN worktree; ALTER TABLE runs DROP COLUMN branch; ALTER TABLE runs DROP COLUMN head_sha; PRAGMA user_version = 24;')
  raw.close()

  const db2 = createDb(file)
  const raw2 = new DatabaseSync(file)
  const columns = (raw2.prepare('PRAGMA table_info(runs)').all() as { name: string; type: string; notnull: number }[])
    .filter((c) => ['worktree', 'branch', 'head_sha'].includes(c.name))
  raw2.close()
  expect(columns.map((c) => [c.name, c.type, c.notnull])).toEqual([
    ['worktree', 'TEXT', 0],
    ['branch', 'TEXT', 0],
    ['head_sha', 'TEXT', 0]
  ])
  // Existing runs still load, with no identity recorded.
  expect(db2.listRuns(task)[0]).toMatchObject({ id: run, ok: 1, ended_at: expect.any(String), worktree: null, branch: null, head_sha: null })
  db2.finishRun(run, true, 'done again', { worktree: '/w', branch: 'baton/t', head_sha: 'abc123' })
  expect(db2.listRuns(task)[0]).toMatchObject({ worktree: '/w', branch: 'baton/t', head_sha: 'abc123' })
  db2.close()
})

test('upgrade from a pre-usage database appends the usage tables/indexes and keeps existing data', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('legacy', '/repo', 'main', 'h')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 'existing card')
  db.saveSettings({ maxConcurrency: 7 })
  db.close()

  let raw = new DatabaseSync(file) // simulate a database written before the usage migrations
  raw.exec(`PRAGMA foreign_keys = OFF;
    DROP TABLE usage_charges;
    DROP TABLE usage_token_counts;
    DROP TABLE usage_cumulative_checkpoints;
    DROP TABLE usage_collection_state;
    DROP TABLE usage_observations;
    PRAGMA user_version = 12;`)
  raw.close()

  db = createDb(file)
  expect(db.getUsageCollectionState()).toEqual({ status: 'not_started', startedAt: null })
  expect(db.listUsageObservations()).toEqual([])
  expect(db.listUsageCheckpoints()).toEqual([])
  expect(db.getBoard(board).tasks.map((t) => t.title)).toEqual(['existing card'])
  expect(db.getSettings().maxConcurrency).toBe(7)
  db.close()

  raw = new DatabaseSync(file)
  const names = new Set((raw.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'index')").all() as { name: string }[])
    .map((r) => r.name))
  for (const name of [
    'usage_observations', 'usage_token_counts', 'usage_charges', 'usage_collection_state', 'usage_cumulative_checkpoints', 'verified_usage_charges',
    'usage_observations_event', 'usage_observations_ticket', 'usage_observations_epic', 'usage_observations_pr',
    'usage_observations_board', 'usage_observations_session', 'usage_observations_observed',
    'usage_token_counts_category', 'usage_cumulative_checkpoints_session', 'usage_cumulative_checkpoints_observed'
  ]) expect(names.has(name)).toBe(true)
  expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(32)
  raw.close()

  db = createDb(file) // reopening is idempotent: the data and appended migrations stay put
  expect(db.getTask(task).title).toBe('existing card')
  expect(db.getUsageCollectionState().status).toBe('not_started')
  expect(db.usageObservationsForBoard(board)).toEqual([])
  db.close()
})

test('migrating a version-15 checkpoint adds the model key and rewrites it so the baseline is still found', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  let db = createDb(file)
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  db.recordUsageObservation(usageObservation({
    identity: { eventId: 'old-1', sessionId: 'old-session', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 100, output: 50 }),
    timestamps: observedAt('2026-01-01T10:01:00.000Z')
  }))
  db.close()

  const raw = new DatabaseSync(file) // simulate a database written before step 16
  raw.exec(`ALTER TABLE usage_cumulative_checkpoints DROP COLUMN model_key;
    UPDATE usage_cumulative_checkpoints SET scope_key = 'session:old-session';
    DROP TABLE usage_session_attempts;
    ALTER TABLE tasks DROP COLUMN queued_trigger;
    PRAGMA user_version = 28;`)
  raw.close()

  db = createDb(file)
  const checkpoint = db.getUsageCheckpointForSession('old-session')
  expect(checkpoint).toMatchObject({ modelKey: 'claude-opus-4-5', tokens: { input: 100, output: 50 } })
  expect(checkpoint?.scopeKey).toContain('#model:claude-opus-4-5')
  expect(db.allocateUsageAttempt('old-session')).toBe(1)
  db.close()
})

test('verification migration keeps existing boards, columns, tasks and finish modes untouched', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('legacy', '/repo', 'main', 'h', 'pr')
  const backlog = db.getBoard(boardId).columns[0]
  db.createTask(boardId, backlog.id, 'existing card')
  const before = db.getBoard(boardId)
  db.close()

  const raw = new DatabaseSync(file) // simulate a version-14 database from before verification existed
  raw.exec(`DROP TABLE verification_runs;
    DROP TABLE verification_outputs;
    DROP TABLE verification_overrides;
    ALTER TABLE boards DROP COLUMN verification_required;
    ALTER TABLE boards DROP COLUMN verification_checks_json;
    PRAGMA user_version = 14;`)
  raw.close()

  db = createDb(file)
  const after = db.getBoard(boardId)
  expect(after.board).toMatchObject({ verification_required: 0, verification_checks: [], finish_mode: 'pr' })
  expect(after.columns).toEqual(before.columns)
  expect(after.tasks).toEqual(before.tasks)
  expect(db.listBoards()[0]).toMatchObject({ verification_required: 0, verification_checks: [] })
  expect(db.getVerificationConfig(boardId)).toEqual({ verification_required: 0, verification_checks: [] })
  db.close()
})

test('verification step migration adds verify_json and keeps legacy columns at null', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const build = db.getBoard(boardId).columns.find((c) => c.name === 'Build')!
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE columns DROP COLUMN verify_json; PRAGMA user_version = 15;')
  raw.close()

  db = createDb(file)
  expect(db.getBoard(boardId).columns.every((c) => c.verify === null)).toBe(true)
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  db.updateColumn(build.id, { trigger: null, verify: { onSuccess: done.id, onFailure: null } })
  expect(db.getColumn(build.id)).toMatchObject({ trigger: null, verify: { onSuccess: done.id, onFailure: null } })
  db.close()
})

test('the stock Build prompt migration upgrades exactly the previous prompt and preserves custom prompts', () => {
  const file = fileDb()
  let db = createDb(file)
  const stockBoard = db.createBoard('stock', '/repo', 'main', 'h')
  const customBoard = db.createBoard('custom', '/repo2', 'main', 'h')
  const stockBuild = db.getBoard(stockBoard).columns.find((c) => c.name === 'Build')!
  const customBuild = db.getBoard(customBoard).columns.find((c) => c.name === 'Build')!
  const stockTrigger = stockBuild.trigger!
  const customTrigger = customBuild.trigger!
  db.close()

  const raw = new DatabaseSync(file) // simulate a version-18 database with the previous stock prompt
  raw.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...stockTrigger, prompt: LEGACY_STOCK_BUILD_PROMPT }), stockBuild.id)
  raw.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...customTrigger, prompt: 'My custom build prompt' }), customBuild.id)
  raw.exec('PRAGMA user_version = 18;')
  raw.close()

  db = createDb(file)
  const upgraded = db.getColumn(stockBuild.id)!.trigger!
  expect(upgraded).toEqual({ ...stockTrigger, prompt: STOCK_BUILD_PROMPT })
  expect(upgraded.prompt).toContain('{{script.output}}')
  expect(upgraded.prompt).toContain('{{prev.summary}}')
  // Harness, model, permissions and routes are preserved.
  expect(upgraded).toMatchObject({ harness: stockTrigger.harness, model: stockTrigger.model, permission: stockTrigger.permission, onSuccess: stockTrigger.onSuccess, onFailure: stockTrigger.onFailure })
  expect(db.getColumn(customBuild.id)!.trigger).toEqual({ ...customTrigger, prompt: 'My custom build prompt' })
  db.close()
})

test('migration from version 20 adds one Default workflow without changing columns, routes, tasks or positions', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('legacy', '/repo', 'main', 'h', 'pr')
  const cols = db.getBoard(boardId).columns
  db.createTask(boardId, cols[0].id, 'first')
  db.createTask(boardId, cols[0].id, 'second')
  const before = db.getBoard(boardId)
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec(`DROP TABLE workflows;
    ALTER TABLE columns DROP COLUMN workflow_id;
    ALTER TABLE columns DROP COLUMN shared_role;
    ALTER TABLE tasks DROP COLUMN workflow_id;
    PRAGMA user_version = 20;`)
  raw.close()

  db = createDb(file)
  const after = db.getBoard(boardId)
  expect(after.workflows).toHaveLength(1)
  const [workflow] = after.workflows!
  expect(workflow).toMatchObject({ name: 'Default', entry_column_id: before.columns[1].id })
  expect(after.columns.map((c) => ({ id: c.id, name: c.name, position: c.position, trigger: c.trigger, verify: c.verify })))
    .toEqual(before.columns.map((c) => ({ id: c.id, name: c.name, position: c.position, trigger: c.trigger, verify: c.verify })))
  expect(after.tasks.map((t) => ({ id: t.id, column_id: t.column_id, position: t.position, status: t.status, workflow_id: t.workflow_id })))
    .toEqual(before.tasks.map((t) => ({ id: t.id, column_id: t.column_id, position: t.position, status: t.status, workflow_id: workflow.id })))
  expect(after.columns[0]).toMatchObject({ shared_role: 'backlog' })
  expect(after.columns.find((c) => c.is_done)).toMatchObject({ shared_role: 'done' })
  db.close()
})

test('script migration copies checks and verify columns without scriptIds, preserving routes and flags', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('legacy scripts', '/repo', 'main', 'h')
  const cols = db.getBoard(boardId).columns
  const build = cols.find((c) => c.name === 'Build')!
  const done = cols.find((c) => c.is_done)!
  const checks = [
    verificationCheck('docker', { name: 'Docker', cmd: 'docker', args: ['info'], preflight: true }),
    verificationCheck('unit', { name: 'Unit', required: true }),
    verificationCheck('lint', { name: 'Lint', required: false })
  ]
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: checks })
  db.updateColumn(build.id, { trigger: null, verify: { onSuccess: done.id, onFailure: null } })
  db.close()

  const raw = new DatabaseSync(file) // simulate the database from before scripts existed
  raw.exec(`ALTER TABLE boards DROP COLUMN scripts_required;
    ALTER TABLE boards DROP COLUMN scripts_json;
    ALTER TABLE columns DROP COLUMN script_json;
    PRAGMA user_version = 22;`)
  raw.close()

  db = createDb(file)
  const board = db.getBoard(boardId).board
  expect(board).toMatchObject({ verification_required: 1, scripts_required: 1 })
  expect(board.scripts).toEqual(checks)
  expect(board.verification_checks).toEqual(checks)
  const migrated = db.getColumn(build.id)!
  expect(migrated.script).toEqual({ onSuccess: done.id, onFailure: null })
  expect(migrated.script).not.toHaveProperty('scriptIds')
  expect(migrated.verify).toEqual({ onSuccess: done.id, onFailure: null })
  db.close()
})

test('upgrade backfills board-local numbers in id order, keeps branches, and sets each counter past its highest number', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'x.db')
  let db = createDb(file)
  const alpha = db.createBoard('alpha', '/r', 'main', 'h'), beta = db.createBoard('beta', '/r', 'main', 'h')
  const a = db.getBoard(alpha).columns[0], b = db.getBoard(beta).columns[0]
  const a1 = db.createTask(alpha, a.id, 'a1'), a2 = db.createTask(alpha, a.id, 'a2'), a3 = db.createTask(alpha, a.id, 'a3')
  const b1 = db.createTask(beta, b.id, 'b1'), b2 = db.createTask(beta, b.id, 'b2')
  db.setTaskState(a2, { branch: 'baton/2-old-name' })
  db.close()

  const raw = new DatabaseSync(file) // a DB from before step 24
  raw.exec('DROP INDEX tasks_board_number; ALTER TABLE tasks DROP COLUMN number; ALTER TABLE boards DROP COLUMN next_task_number; PRAGMA user_version = 23')
  raw.close()

  db = createDb(file)
  expect([a1, a2, a3].map((id) => db.getTask(id).number)).toEqual([1, 2, 3])
  expect([b1, b2].map((id) => db.getTask(id).number)).toEqual([1, 2])
  expect(db.getTask(a2).branch).toBe('baton/2-old-name') // existing branches are untouched
  const next = db.createTask(alpha, a.id, 'a4')
  expect(db.getTask(next).number).toBe(4)
  db.close()

  db = createDb(file) // running the migration again changes nothing
  expect([a1, a2, a3, next].map((id) => db.getTask(id).number)).toEqual([1, 2, 3, 4])
  expect(db.getTask(db.createTask(alpha, a.id, 'a5')).number).toBe(5)
  db.close()
})

test('upgrades an analytics preview database with overlapping migration versions', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-preview-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('preview', '/repo', 'main', 'h')
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  db.recordUsageObservation(usageObservation({ attribution: buildTicketChatAttribution({ boardId: board, taskId: 1, trigger: 'column_trigger' }) }))
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec('DROP TABLE attachments; PRAGMA user_version = 17')
  raw.close()
  db = createDb(file)
  expect(db.usageObservationsForTicket(1)).toHaveLength(1)
  expect(db.getBoard(board).columns.length).toBeGreaterThan(0)
  db.close()
  const upgraded = new DatabaseSync(file)
  expect(upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'attachments'").get()).toBeDefined()
  expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(32)
  upgraded.close()
})
