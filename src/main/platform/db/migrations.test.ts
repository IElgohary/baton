import { setup } from '../../../../test/db-helpers'
import { workflowTemplate } from '../../../shared/board/workflowTemplates'
import { LEGACY_STOCK_REVIEW_PROMPT, PREVIOUS_STOCK_REVIEW_PROMPT } from './migrations'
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

test('a new database reaches user_version 52 with the full schema', () => {
  const file = fileDb()
  createDb(file).close()
  const raw = new DatabaseSync(file)
  expect(raw.prepare('PRAGMA user_version').get()).toEqual({ user_version: 52 })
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
    ALTER TABLE tasks DROP COLUMN uses_epic_context;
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
  expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(52)
  raw.close()

  db = createDb(file) // reopening is idempotent: the data and appended migrations stay put
  expect(db.getTask(task)).toMatchObject({ title: 'existing card' })
  expect(db.getTask(task).uses_epic_context).toBeUndefined()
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
  const boardId = db.createBoard('legacy', '/repo', 'main', 'h')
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
  expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(52)
  upgraded.close()
})

test('upgrade rewrites unedited Review PR prompts and leaves edited ones, and ones with a failure route, alone', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'x.db')
  let db = createDb(file)
  const board = db.createBoard('b', '/r', 'main', 'h')
  const fixed = workflowTemplate('pr-review')!.stages[0].agent!.runners.map((r) => r.prompt)
  const old = fixed.map((p) => p.replace('Defects you find are the result of this review, not a failure: report them and end with [DONE].',
    'Reserve [FAILED] for an actionable defect Build can fix; the task then follows this stage\'s failure route.'))
  const runners = [...old.slice(0, 3), `${old[3]} In French.`].map((prompt) => ({ harness: 'h', model: '', prompt }))
  const stage = (onFailure: number | null) => {
    const id = db.addColumn(board, 'PR')
    db.updateColumn(id, { review_role: 'pr-review', trigger: { ...runners[0], permission: 'read', onSuccess: null, onFailure, runners } })
    return id
  }
  const plain = stage(null), routed = stage(db.getBoard(board).columns[2].id)
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA user_version = 43')
  raw.close()
  db = createDb(file)
  const prompts = (id: number) => db.getColumn(id)!.trigger!.runners!.map((r) => r.prompt)
  expect(prompts(plain)).toEqual([...fixed.slice(0, 3), `${old[3]} In French.`])
  expect(db.getColumn(plain)!.trigger!.prompt).toBe(fixed[0])
  expect(prompts(routed)).toEqual(runners.map((r) => r.prompt))
  db.close()
})

test('upgrade to notify only: old deliveries count as finished, verification failures still wait for the user', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'x.db')
  let db = createDb(file)
  const board = db.createBoard('b', '/r', 'main', 'h')
  const { columns } = db.getBoard(board)
  const done = columns.find((c) => c.is_done)!.id, backlog = columns[0].id
  const card = (column: number) => { const id = db.createTask(board, column, 't'); db.setTaskState(id, { branch: `b-${id}` }); return id }
  const merged = card(done), published = card(done), pr = card(done), reopenedPr = card(backlog), reviewPr = card(done)
  const failed = card(done), unverified = card(done), uncombined = card(done), untouched = card(backlog)
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec(`UPDATE boards SET finish_mode = 'merge';
    UPDATE tasks SET merged_at = '2026-01-01' WHERE id = ${merged};
    UPDATE tasks SET published_at = '2026-01-02' WHERE id = ${published};
    UPDATE tasks SET pr_url = 'u' WHERE id IN (${pr}, ${reopenedPr});
    UPDATE tasks SET pr_url = 'u', pr_number = 3 WHERE id = ${reviewPr};
    UPDATE tasks SET finish_error = 'git push failed' WHERE id IN (${failed}, ${uncombined});
    UPDATE tasks SET uses_epic_context = 1 WHERE id = ${uncombined};
    UPDATE tasks SET finish_error = 'Required verification has not passed for this revision: x' WHERE id = ${unverified};
    PRAGMA user_version = 42`)
  raw.close()
  db = createDb(file)
  const state = (id: number) => { const t = db.getTask(id); return [t.finished_at, t.finish_error] }
  expect(state(merged)).toEqual(['2026-01-01', null])
  expect(state(published)).toEqual(['2026-01-02', null])
  expect(state(pr)).toEqual([expect.any(String), null])
  expect(state(failed)).toEqual([expect.any(String), null])
  for (const id of [reopenedPr, reviewPr, untouched]) expect(state(id)).toEqual([null, null])
  expect(state(unverified)).toEqual([null, expect.stringMatching(/^Required verification/)])
  expect(state(uncombined)).toEqual([null, 'git push failed'])
  db.close()
  const after = new DatabaseSync(file)
  expect(after.prepare('SELECT DISTINCT finish_mode FROM boards').all()).toEqual([{ finish_mode: 'notify' }])
  after.close()
})

test('setTaskState sets and clears finished_at', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[0].id, 't')
  expect(db.getTask(task)).toMatchObject({ finished_at: null })
  db.setTaskState(task, { finished_at: '2024-01-02' })
  expect(db.getTask(task)).toMatchObject({ finished_at: '2024-01-02' })
  db.setTaskState(task, { finished_at: null })
  expect(db.getTask(task)).toMatchObject({ finished_at: null })
})

test('an inconclusive outcome survives closing and reopening the database', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  const first = createDb(file)
  const board = first.createBoard('b', '/repo', 'main', 'h')
  const column = first.getBoard(board).columns[1]
  const task = first.createTask(board, column.id, 't')
  const run = first.createRun({ task_id: task, column_id: column.id, harness: 'h', model: '' })
  first.finishRun(run, false, 'No staging logs; without them production behavior cannot be verified.', undefined, 'inconclusive')
  first.close()
  const second = createDb(file)
  expect(second.getRun(run)).toMatchObject({ ok: 0, outcome: 'inconclusive', summary: 'No staging logs; without them production behavior cannot be verified.' })
  second.close()
})

test('verification migration keeps existing boards, columns and tasks untouched', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('legacy', '/repo', 'main', 'h')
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
  expect(after.board).toMatchObject({ verification_required: 0, verification_checks: [] })
  expect(after.columns).toEqual(before.columns)
  expect(after.tasks).toEqual(before.tasks)
  expect(db.listBoards()[0]).toMatchObject({ verification_required: 0, verification_checks: [] })
  expect(db.getVerificationConfig(boardId)).toEqual({ verification_required: 0, verification_checks: [] })
  db.close()
})

test('Review stage purpose survives workflow creation, renaming and copying', () => {
  const { db, id } = setup()
  const workflow = db.createWorkflowWithStages(id, 'PR review', [{
    name: 'Initial name', role: 'pr-review', trigger: null, onSuccess: null, onFailure: null
  }])
  const stageId = workflow.entry_column_id
  expect(db.getColumn(stageId)?.review_role).toBe('pr-review')
  db.updateColumn(stageId, { name: 'Renamed reviewer' })
  expect(db.getColumn(stageId)?.review_role).toBe('pr-review')
  const copy = db.duplicateColumn(stageId)
  expect(db.getColumn(copy)?.review_role).toBe('pr-review')
})

test('the Review role migration marks customized stock Review prompts without changing their saved prompt', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-review-role-')), 'db.sqlite')
  const db = createDb(file)
  const id = db.createBoard('b', '/repo', 'main', 'antigravity')
  const cols = db.getBoard(id).columns
  const stage = cols.find((column) => column.review_role === 'review')!
  const customPrompt = `${stage.trigger!.prompt}\n\nTeam-specific checklist: verify backward compatibility.`
  db.updateColumn(stage.id, { trigger: { ...stage.trigger!, prompt: customPrompt }, review_role: null })
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA user_version = 35')
  raw.close()
  const reopened = createDb(file)
  expect(reopened.getColumn(stage.id)?.review_role).toBe('review')
  expect(reopened.getColumn(stage.id)?.trigger?.prompt).toBe(customPrompt)
  reopened.close()
})

test('review role migrations recognize both historical stock prompts and PR fan-out without changing custom prompts', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-review-history-')), 'db.sqlite')
  let db = createDb(file)
  const id = db.createBoard('b', '/repo', 'main', 'antigravity')
  const cols = db.getBoard(id).columns
  const stock = cols.find((c) => c.review_role === 'review')!
  const build = cols.find((c) => c.name === 'Build')!
  const custom = cols.find((c) => c.name === 'Plan')!
  const prStage = db.addColumn(id, 'Old PR review')
  const legacy = { ...stock.trigger!, prompt: LEGACY_STOCK_REVIEW_PROMPT }
  const previous = { ...stock.trigger!, prompt: PREVIOUS_STOCK_REVIEW_PROMPT }
  const fanout = { ...stock.trigger!, prompt: 'The card names a pull request.', runners: [
    { harness: 'antigravity', model: '', prompt: 'The card names a pull request. correctness' },
    { harness: 'antigravity', model: '', prompt: 'The card names a pull request. conventions' }
  ] }
  const customText = 'Custom reviewer checklist stays verbatim.'
  const customTrigger = { ...custom.trigger!, prompt: customText }
  db.updateColumn(custom.id, { trigger: customTrigger })
  db.close()

  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE columns SET trigger_json = ?, review_role = NULL WHERE id = ?').run(JSON.stringify(legacy), stock.id)
  raw.prepare('UPDATE columns SET trigger_json = ?, review_role = NULL WHERE id = ?').run(JSON.stringify(previous), build.id)
  raw.prepare('UPDATE columns SET trigger_json = ?, review_role = NULL WHERE id = ?').run(JSON.stringify(fanout), prStage)
  raw.exec('PRAGMA user_version = 33')
  raw.close()

  db = createDb(file)
  expect(db.getColumn(stock.id)?.review_role).toBe('review')
  expect(db.getColumn(stock.id)?.trigger?.prompt).toBe(LEGACY_STOCK_REVIEW_PROMPT)
  expect(db.getColumn(build.id)?.review_role).toBe('review')
  expect(db.getColumn(build.id)?.trigger?.prompt).toBe(PREVIOUS_STOCK_REVIEW_PROMPT)
  expect(db.getColumn(prStage)?.review_role).toBe('pr-review')
  expect(db.getColumn(custom.id)?.review_role).toBeNull()
  expect(db.getColumn(custom.id)?.trigger?.prompt).toBe(customText)
  db.close()

  db = createDb(file)
  expect(db.getColumn(stock.id)?.review_role).toBe('review')
  expect(db.getColumn(build.id)?.review_role).toBe('review')
  expect(db.getColumn(prStage)?.review_role).toBe('pr-review')
  expect(db.getColumn(custom.id)?.trigger?.prompt).toBe(customText)
  db.close()
})

test('work already done by a custom full-auto step becomes Build evidence on upgrade, a Plan run does not', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-build-runs-')), 'db.sqlite')
  let db = createDb(file)
  const id = db.createBoard('b', '/repo', 'main', 'antigravity')
  const [, plan, build] = db.getBoard(id).columns
  const custom = db.addColumn(id, 'Write it')
  db.updateColumn(custom, { trigger: { ...build.trigger!, prompt: 'Mine', onSuccess: null, onFailure: null } })
  const task = db.createTask(id, custom, 'existing work')
  const runs = [custom, plan.id].map((column_id) => db.createRun({ task_id: task, column_id, model: '', harness: 'antigravity' }))
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA user_version = 41')
  raw.close()
  db = createDb(file)
  expect(runs.map((run) => db.getRun(run)?.build_role)).toEqual(['build', null])
  expect(db.getColumn(custom)?.trigger?.prompt).toBe('Mine')
  db.close()
})

test('a customized legacy Build stage gains provenance without rewriting saved prompts', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-build-role-')), 'db.sqlite')
  let db = createDb(file)
  const id = db.createBoard('b', '/repo', 'main', 'antigravity')
  const [, plan, build, review] = db.getBoard(id).columns
  db.updateColumn(build.id, { name: 'Implement', trigger: { ...build.trigger!, prompt: 'Custom implementation instructions' }, build_role: null })
  db.updateColumn(review.id, { trigger: { ...review.trigger!, prompt: 'Custom review instructions' }, review_role: null })
  const task = db.createTask(id, build.id, 'existing work')
  const runs = [plan, build, review].map((column) => db.createRun({ task_id: task, column_id: column.id, model: '', harness: 'antigravity' }))
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec('PRAGMA user_version = 40')
  raw.close()

  db = createDb(file)
  expect(db.getColumn(build.id)).toMatchObject({ build_role: 'build', trigger: { prompt: 'Custom implementation instructions' } })
  expect(db.getColumn(review.id)).toMatchObject({ review_role: 'review', trigger: { prompt: 'Custom review instructions' } })
  expect(runs.map((run) => db.getRun(run)?.build_role)).toEqual([null, 'build', null])
  db.close()
})

test('deleting an empty final stage preserves cards and history outside the workflow', () => {
  const { db, id, cols } = setup()
  const [backlog, plan, , , done] = cols
  const quick = db.createWorkflow(id, 'Quick Task', 'Quick Task')
  const finished = db.createTask(id, quick.entry_column_id, 'Finished quick ticket')
  const run = db.createRun({ task_id: finished, column_id: quick.entry_column_id, harness: 'h', model: '' })
  db.finishRun(run, true, 'Done')
  db.moveTask(finished, done.id, 0)
  db.archiveDone(done.id)

  const parked = db.createTask(id, backlog.id, 'Parked quick ticket', '', quick.id)
  const other = db.createTask(id, backlog.id, 'Default ticket')
  db.setBlockers(parked, [other])

  db.deleteColumn(quick.entry_column_id)

  expect(db.getColumn(quick.entry_column_id)).toBeUndefined()
  expect(db.getWorkflow(quick.id)).toBeUndefined()
  expect(db.getTask(finished)).toMatchObject({
    column_id: done.id, archived_at: expect.any(String), workflow_id: null
  })
  expect(db.lastSummary(finished)).toBe('Done')
  expect(db.getTask(parked)).toMatchObject({ column_id: backlog.id, workflow_id: null, blocked_by: [other], auto_start: 0 })
  expect(db.getTask(other).workflow_id).toBe(plan.workflow_id)
})

test('effort on columns (one and several runners), cards and runs survives reopening a file database', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-effort-')), 'db.sqlite')
  const db1 = createDb(file)
  const boardId = db1.createBoard('b', '/repo', 'main', 'fake')
  const single = db1.addColumn(boardId, 'Single')
  const fanout = db1.addColumn(boardId, 'Fanout')
  const base = { permission: 'read' as const, onSuccess: null, onFailure: null }
  db1.updateColumn(single, { trigger: { ...base, harness: 'fake', model: 'opus', prompt: 'p', effort: 'high' } })
  db1.updateColumn(fanout, { trigger: { ...base, harness: 'fake', model: '', prompt: 'p', effort: 'max', runners: [
    { harness: 'fake', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'fake', model: 'b', prompt: 'two' }] } })
  const task = db1.createTask(boardId, db1.getBoard(boardId).columns[0].id, 'card')
  db1.updateTask(task, { effort: 'xhigh' })
  const run = db1.createRun({ task_id: task, column_id: single, harness: 'fake', model: 'opus', effort: 'high' })
  db1.close()

  const db2 = createDb(file)
  const cols = db2.getBoard(boardId).columns
  expect(cols.find((c) => c.id === single)?.trigger).toMatchObject({ harness: 'fake', effort: 'high' })
  expect(cols.find((c) => c.id === fanout)?.trigger).toMatchObject({ harness: 'fake', effort: 'low', runners: [
    { harness: 'fake', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'fake', model: 'b', prompt: 'two' }] })
  expect(db2.getTask(task).effort).toBe('xhigh')
  expect(db2.listRuns(task)[0]).toMatchObject({ id: run, effort: 'high' })
  db2.close()
})

test('card effort stores an empty string as null, runs default to empty, and setRunEffort updates a run', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[0].id, 't')
  expect(db.getTask(task).effort).toBeNull()
  db.updateTask(task, { effort: 'low' })
  expect(db.getTask(task).effort).toBe('low')
  db.updateTask(task, { effort: '' })
  expect(db.getTask(task).effort).toBeNull()
  db.updateTask(task, { effort: 'high' })
  db.updateTask(task, { title: 'renamed' })
  expect(db.getTask(task).effort).toBe('high') // a patch without effort leaves it alone

  const run = db.createRun({ task_id: task, column_id: cols[0].id, harness: 'fake', model: '' })
  expect(db.listRuns(task)[0].effort).toBe('')
  db.setRunEffort(run, 'low')
  expect(db.listRuns(task)[0].effort).toBe('low')
})

test('migrating from PRAGMA user_version = 32 adds nullable card effort and run effort defaulting to empty', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-effort-mig-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('legacy', '/repo', 'main', 'fake')
  const [backlog, build] = db.getBoard(board).columns
  const plain = { harness: 'fake', model: 'opus', prompt: 'p', permission: 'read' as const, onSuccess: null, onFailure: null }
  db.updateColumn(build.id, { trigger: plain })
  const task = db.createTask(board, backlog.id, 'existing card')
  const run = db.createRun({ task_id: task, column_id: backlog.id, harness: 'fake', model: 'opus' })
  const triggerBefore = db.getColumn(build.id)?.trigger
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE tasks DROP COLUMN effort; ALTER TABLE runs DROP COLUMN effort; PRAGMA user_version = 32;')
  raw.close()

  db = createDb(file)
  expect(db.getTask(task)).toMatchObject({ title: 'existing card', effort: null })
  expect(db.listRuns(task)[0]).toMatchObject({ id: run, model: 'opus', effort: '' })
  expect(db.getColumn(build.id)?.trigger).toEqual(triggerBefore)
  db.updateTask(task, { effort: 'low' })
  expect(db.getTask(task).effort).toBe('low')
  db.close()

  const upgraded = new DatabaseSync(file)
  expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(52)
  upgraded.close()
})

test('epic sessions retain ordered events and recover interrupted sessions', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'epic-history-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('b', '/repo', 'main', 'fake')
  const epic = db.createEpic(board, 'Epic', 'description', '#000')
  const otherEpic = db.createEpic(board, 'Other epic', '', '#000')
  const resumedEpic = db.createEpic(board, 'Resumed epic', '', '#000')
  const first = db.createEpicSession(epic, 'brainstorm', 'fake', 'model')
  db.addEpicSessionEvent(first, { kind: 'text', text: 'first' })
  db.addEpicSessionEvent(first, { kind: 'user', text: 'answer' })
  db.addEpicSessionArtifact(first, 'epic.md', 'one')
  db.addEpicSessionArtifact(first, 'epic.md', 'two')
  db.setEpicSessionStatus(first, 'done')
  const completed = db.getEpicSession(first)
  const second = db.createEpicSession(epic, 'breakdown', 'fake', 'model')
  db.setEpicSessionStatus(second, 'question')
  db.setEpicState(epic, { attention: 'question' })
  db.setEpicState(otherEpic, { attention: 'failed' })
  const third = db.createEpicSession(epic, 'breakdown', 'fake', 'model')
  const resumed = db.createEpicSession(resumedEpic, 'brainstorm', 'fake', 'model')
  db.setEpicState(resumedEpic, { attention: 'question' }) // Interrupted after marking the answer's turn running.
  expect(db.listEpicSessions(epic).map(s => [s.id, s.status, s.event_count])).toEqual([
    [third, 'running', 0], [second, 'question', 0], [first, 'done', 2]
  ])
  db.close()
  db = createDb(file)
  expect(db.getEpicSession(second)).toMatchObject({ status: 'stopped', ended_at: expect.any(String) })
  expect(db.getEpicSession(third)).toMatchObject({ status: 'stopped', ended_at: expect.any(String) })
  expect(db.getEpic(epic)?.attention).toBeNull()
  expect(db.getEpicSession(resumed)).toMatchObject({ status: 'stopped', ended_at: expect.any(String) })
  expect(db.getEpic(resumedEpic)?.attention).toBeNull()
  expect(db.getEpic(otherEpic)?.attention).toBe('failed')
  expect(db.getEpicSession(first)).toEqual(completed)
  expect(db.epicSessionEvents(first)).toEqual([{ kind: 'text', text: 'first' }, { kind: 'user', text: 'answer' }])
  db.close()
  const raw = new DatabaseSync(file)
  expect(raw.prepare('SELECT name, content FROM epic_session_artifacts WHERE session_id = ? ORDER BY id').all(first)).toEqual([
    { name: 'epic.md', content: 'one' }, { name: 'epic.md', content: 'two' }
  ])
  raw.close()
})

test('epic session migration preserves existing epics and is idempotent', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'epic-migrate-')), 'db.sqlite')
  let db = createDb(file)
  const epic = db.createEpic(db.createBoard('b', '/repo', 'main', 'fake'), 'Epic', 'original', '#000')
  db.setEpicDraft(epic, [{ title: 'Task', description: '', blockedBy: [] }])
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec('DROP TABLE epic_session_artifact_checkpoints; DROP TABLE epic_session_artifacts; DROP TABLE epic_session_events; DROP TABLE epic_sessions; PRAGMA user_version = 44')
  raw.close()
  for (const replay of [false, true]) {
    if (replay) {
      const raw = new DatabaseSync(file)
      raw.exec('PRAGMA user_version = 44')
      raw.close()
    }
    db = createDb(file)
    expect(db.getEpic(epic)).toMatchObject({ description: 'original', draft: [{ title: 'Task', description: '', blockedBy: [] }] })
    db.close()
    const upgraded = new DatabaseSync(file)
    expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 52 })
    expect(upgraded.prepare('SELECT * FROM epic_sessions').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM epic_session_events').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM epic_session_artifacts').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM epic_session_artifact_checkpoints').all()).toEqual([])
    upgraded.close()
  }
})

test('migrating from PRAGMA user_version = 34 keeps existing epics with null latest design', () => {
  const path = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'baton.db')
  const first = createDb(path)
  const boardId = first.createBoard('repo', '/tmp/repo', 'main', 'fake')
  const epicId = first.createEpic(boardId, 'Existing epic', 'Short summary', '#6366f1')
  first.close()

  const raw = new DatabaseSync(path)
  raw.exec('DROP TABLE epic_design_versions; PRAGMA user_version = 34')
  raw.close()

  const upgraded = createDb(path)
  try {
    expect(upgraded.getEpic(epicId)).toMatchObject({ id: epicId, title: 'Existing epic', description: 'Short summary' })
    expect(upgraded.getEpicDesign(epicId)).toBeNull()
    expect(upgraded.listEpicDesignVersions(epicId)).toEqual([])
  } finally {
    upgraded.close()
  }
})

test('epic design versions are append-only, numbered independently per epic, and reject empty content', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'fake')
  const epicA = db.createEpic(boardId, 'Epic A', '', '#6366f1')
  const epicB = db.createEpic(boardId, 'Epic B', '', '#6366f1')

  expect(db.getEpicDesign(epicA)).toBeNull()
  expect(db.getEpicDesignVersion(epicA, 1)).toBeNull()
  expect(() => db.saveEpicDesign(epicA, { content: '', author: 'user' })).toThrow(/empty/i)
  expect(() => db.saveEpicDesign(epicA, { content: '   \n\t  ', author: 'agent' })).toThrow(/empty/i)

  const sessionId = db.createEpicSession(epicA, 'brainstorm', 'claude', 'sonnet')
  const a1 = db.saveEpicDesign(epicA, { content: '# A v1', author: 'user', changeNote: 'initial draft' })
  const a2 = db.saveEpicDesign(epicA, { content: '# A v2', author: 'agent', changeNote: 'added diagrams', sessionId })
  const a3 = db.saveEpicDesign(epicA, { content: '# A v3', author: 'user' })
  const b1 = db.saveEpicDesign(epicB, { content: '# B v1', author: 'user', changeNote: 'epic B' })

  expect(a1.version).toBe(1)
  expect(a1.author).toBe('user')
  expect(a1.change_note).toBe('initial draft')
  expect(a1.session_id).toBeNull()

  expect(a2.version).toBe(2)
  expect(a2.author).toBe('agent')
  expect(a2.change_note).toBe('added diagrams')
  expect(a2.session_id).toBe(sessionId)

  expect(a3.version).toBe(3)
  expect(a3.change_note).toBe('')
  expect(b1.version).toBe(1)

  // Past versions stay unchanged
  expect(db.getEpicDesignVersion(epicA, 1)?.content).toBe('# A v1')
  expect(db.getEpicDesignVersion(epicA, 2)?.content).toBe('# A v2')
  expect(db.getEpicDesign(epicA)?.version).toBe(3)
  expect(db.getEpicDesign(epicA)?.content).toBe('# A v3')

  // Metadata listing is newest first and omits content
  const listA = db.listEpicDesignVersions(epicA)
  expect(listA.map((v) => v.version)).toEqual([3, 2, 1])
  expect(listA[1]).toMatchObject({ version: 2, author: 'agent', change_note: 'added diagrams', session_id: sessionId })
  expect('content' in listA[0]).toBe(false)

  // Deleting an epic cascades to its design versions, leaving other epics intact
  db.deleteEpic(epicA)
  expect(db.getEpicDesign(epicA)).toBeNull()
  expect(db.listEpicDesignVersions(epicA)).toEqual([])
  expect(db.getEpicDesign(epicB)?.content).toBe('# B v1')
  db.close()
})

test('version 32 upgrades with browser tabs and cascades them when a task is deleted', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-browser-migration-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('existing board', '/repo', 'main', 'fake')
  const task = db.createTask(board, db.getBoard(board).columns[0].id, 'existing task')
  db.close()
  const raw = new DatabaseSync(file)
  raw.exec('DROP TABLE browser_tabs; PRAGMA user_version = 32')
  raw.close()
  db = createDb(file)
  try {
    expect(db.getTask(task).title).toBe('existing task')
    const id = db.insertBrowserTab(task, 0)
    expect(db.listBrowserTabs(task)).toMatchObject([{ id, url: 'about:blank' }])
    db.deleteTask(task)
    expect(db.listBrowserTabs(task)).toEqual([])
  } finally {
    db.close()
  }
})

test('epic artifacts are saved per epic and name, and go away with the epic', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const epic = db.createEpic(boardId, 'E', '', '#000')
  const other = db.createEpic(boardId, 'F', '', '#000')
  db.saveEpicArtifact(epic, 'ux-audit.md', 'v1')
  db.saveEpicArtifact(epic, 'ux-audit.md', 'v2')
  db.saveEpicArtifact(other, 'ux-audit.md', 'other')
  expect(db.listEpicArtifacts(epic).map((a) => [a.name, a.content])).toEqual([['ux-audit.md', 'v2']])
  db.deleteEpicArtifact(db.listEpicArtifacts(other)[0].id)
  expect(db.listEpicArtifacts(other)).toEqual([])
  db.deleteEpic(epic)
  expect(db.listEpicArtifacts(epic)).toEqual([])
})

test('a database the effort branch already opened (effort at version 33) still gets every later migration', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-effort-branch-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('preview', '/repo', 'main', 'fake')
  const task = db.createTask(board, db.getBoard(board).columns[0].id, 'card')
  db.updateTask(task, { effort: 'high' })
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE tasks DROP COLUMN uses_epic_context; ALTER TABLE tasks DROP COLUMN epic_base_sha; PRAGMA user_version = 33;')
  raw.close()

  db = createDb(file)
  expect(db.getTask(task).effort).toBe('high')
  db.close()
  const upgraded = new DatabaseSync(file)
  expect(upgraded.prepare('SELECT effort, uses_epic_context, epic_base_sha FROM tasks').get()).toEqual({ effort: 'high', uses_epic_context: 0, epic_base_sha: null })
  expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 52 })
  upgraded.close()
})

test('migrating from PRAGMA user_version = 51 adds nullable card and run temperature and keeps existing data', () => {
  const file = fileDb()
  let db = createDb(file)
  const board = db.createBoard('legacy', '/repo', 'main', 'fake')
  const [backlog, build] = db.getBoard(board).columns
  const trigger = { harness: 'fake', model: 'opus', prompt: 'p', permission: 'read' as const, onSuccess: null, onFailure: null, effort: 'high' }
  db.updateColumn(build.id, { trigger })
  const task = db.createTask(board, backlog.id, 'existing card')
  const run = db.createRun({ task_id: task, column_id: backlog.id, harness: 'fake', model: 'opus', effort: 'low' })
  const triggerBefore = db.getColumn(build.id)?.trigger
  db.close()

  const raw = new DatabaseSync(file)
  raw.exec('ALTER TABLE tasks DROP COLUMN temperature; ALTER TABLE runs DROP COLUMN temperature; PRAGMA user_version = 51;')
  raw.close()

  db = createDb(file)
  expect(db.getTask(task)).toMatchObject({ title: 'existing card', temperature: null })
  expect(db.listRuns(task)[0]).toMatchObject({ id: run, model: 'opus', effort: 'low', temperature: null })
  expect(db.getColumn(build.id)?.trigger).toEqual(triggerBefore)
  db.updateTask(task, { temperature: 0 })
  expect(db.getTask(task).temperature).toBe(0)
  db.close()

  const upgraded = new DatabaseSync(file)
  expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 52 })
  upgraded.close()
})

test('temperature round-trips through a file database: columns, cards, and runs keep 0, 0.1, 0.7 and null', () => {
  const file = fileDb()
  let db = createDb(file)
  const board = db.createBoard('b', '/repo', 'main', 'fake')
  const [backlog, build, review] = db.getBoard(board).columns
  const base = { harness: 'fake', model: '', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null }
  db.updateColumn(build.id, { trigger: { ...base, temperature: 0 } })
  db.updateColumn(review.id, { trigger: { ...base, runners: [
    { harness: 'fake', model: 'a', prompt: 'one', temperature: 0.1 },
    { harness: 'fake', model: 'b', prompt: 'two' },
  ] } })
  const card = db.createTask(board, backlog.id, 'card')
  const other = db.createTask(board, backlog.id, 'other')
  db.updateTask(card, { temperature: 0 })
  db.updateTask(other, { temperature: 0.7 })
  const runZero = db.createRun({ task_id: card, column_id: build.id, harness: 'fake', model: '', temperature: 0 })
  const runPointOne = db.createRun({ task_id: card, column_id: review.id, harness: 'fake', model: '', temperature: 0.1 })
  const runOmitted = db.createRun({ task_id: card, column_id: build.id, harness: 'fake', model: '' })
  db.close()

  db = createDb(file)
  expect(db.getColumn(build.id)?.trigger).toMatchObject({ temperature: 0 })
  expect(db.getColumn(review.id)?.trigger).toMatchObject({ temperature: 0.1, runners: [{ temperature: 0.1 }, {}] })
  expect(db.getColumn(review.id)?.trigger?.runners?.[1]).not.toHaveProperty('temperature')
  expect(db.getTask(card).temperature).toBe(0)
  expect(db.getTask(other).temperature).toBe(0.7)

  // A patch without temperature leaves the stored value alone.
  db.updateTask(card, { title: 'renamed' })
  expect(db.getTask(card)).toMatchObject({ title: 'renamed', temperature: 0 })

  // Clearing back to null means inherit.
  db.updateTask(card, { temperature: null })
  expect(db.getTask(card).temperature).toBeNull()

  const runs = db.listRuns(card)
  expect(runs.find((r) => r.id === runZero)?.temperature).toBe(0)
  expect(runs.find((r) => r.id === runPointOne)?.temperature).toBe(0.1)
  expect(runs.find((r) => r.id === runOmitted)?.temperature).toBeNull()
  db.close()
})
