import { workflowTemplate } from '../shared/workflowTemplates'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import {
  buildEpicSessionAttribution,
  buildPrReviewAttribution,
  buildTicketChatAttribution,
  emptyTokenCounts,
  type AnalyticsRollup,
  type TokenCounts,
  type UsageObservation
} from '../shared/analytics'
import type { VerificationCheck } from '../shared/types'
import { createDb, LEGACY_STOCK_BUILD_PROMPT, LEGACY_STOCK_REVIEW_PROMPT, PREVIOUS_STOCK_REVIEW_PROMPT, STOCK_BUILD_PROMPT } from './db'
import { deriveEpicStatus } from '../shared/epicStatus'
import type { Attention, Breakdown } from '../shared/types'

const setup = () => {
  const db = createDb(':memory:')
  const id = db.createBoard('b', '/repo', 'main', 'antigravity')
  return { db, id, cols: db.getBoard(id).columns }
}
const order = (db: ReturnType<typeof createDb>, boardId: number, columnId: number) =>
  db.getBoard(boardId).tasks.filter((t) => t.column_id === columnId).sort((a, b) => a.position - b.position)
    .map((t) => [t.title, t.position])

const usageTokens = (overrides: Partial<TokenCounts> = {}): TokenCounts => ({ ...emptyTokenCounts(), ...overrides })
const observedAt = (at: string, sessionStartedAt: string | null = '2026-01-01T10:00:00.000Z'): UsageObservation['timestamps'] => ({
  observedAt: at, sessionStartedAt, collectedAt: at, durationMs: null
})
const usageObservation = (overrides: Partial<UsageObservation> = {}): UsageObservation => ({
  schemaVersion: 1,
  event: 'usage_observation',
  identity: { eventId: 'evt-1', sessionId: 'sess-1', runId: null, attempt: 1 },
  attribution: buildTicketChatAttribution({ boardId: 1, taskId: 1, trigger: 'column_trigger' }),
  model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
  tokens: usageTokens({ input: 100, output: 50 }),
  semantics: 'cumulative',
  charge: { amount: 0.02, currency: 'USD', source: 'harness' },
  billingBasis: 'metered',
  timestamps: observedAt('2026-01-01T10:01:00.000Z'),
  collection: { status: 'active', coverage: 'collected' },
  harness: { id: 'claude', version: '2.0.0' },
  ...overrides
})

test('new board gets the default columns', () => {
  const { cols } = setup()
  expect(cols.map((c) => c.name)).toEqual(['Backlog', 'Plan', 'Build', 'Review', 'Done', 'Ad-hoc'])
  expect(cols.map((c) => c.is_done)).toEqual([0, 0, 0, 0, 1, 0])
  expect(cols[1].trigger).toMatchObject({ harness: 'antigravity', permission: 'read' })
  // pipeline is chained on success: Plan → Build → Review → Done; a failed Review goes back to Build
  expect(cols.slice(1, 4).map((c) => [c.trigger?.onSuccess, c.trigger?.onFailure])).toEqual([[cols[2].id, null], [cols[3].id, null], [cols[4].id, cols[2].id]])
  expect(cols[2].trigger?.permission).toBe('full')
  // The stock Build prompt shows the latest non-passing script output next to the last summary.
  expect(cols[2].trigger?.prompt).toContain('{{prev.summary}}')
  expect(cols[2].trigger?.prompt).toContain('{{script.output}}')
  expect(cols[0].trigger).toBeNull()
  // Ad-hoc (where verify cards wait) is a full-auto ⚡ column at the end, going nowhere on its own
  expect(cols[5].trigger).toMatchObject({ harness: 'antigravity', permission: 'full', prompt: '{{task.title}}\n\n{{task.description}}', onSuccess: null, onFailure: null })
})

test('the default Ad-hoc column sits at the end, so auto-start from Backlog still goes to Plan', () => {
  const { db, id, cols } = setup()
  expect(db.nextTriggerColumn(id, cols[0].position)?.name).toBe('Plan')
})

test('moveTask renumbers source and target without gaps', () => {
  const { db, id, cols } = setup()
  const [a, b, c] = ['a', 'b', 'c'].map((t) => db.createTask(id, cols[0].id, t))
  db.createTask(id, cols[1].id, 'x')
  expect(db.moveTask(b, cols[1].id, 0)).toBe(cols[0].id)
  expect(order(db, id, cols[0].id)).toEqual([['a', 0], ['c', 1]])
  expect(order(db, id, cols[1].id)).toEqual([['b', 0], ['x', 1]])
  db.moveTask(a, cols[0].id, 5) // same column, index past the end
  expect(order(db, id, cols[0].id)).toEqual([['c', 0], ['a', 1]])
  void c
})

test('moveTask refuses a column on another board', () => {
  const { db, id, cols } = setup()
  const other = db.createBoard('o', '/r2', 'main', 'antigravity')
  const t = db.createTask(id, cols[0].id, 't')
  expect(() => db.moveTask(t, db.getBoard(other).columns[0].id, 0)).toThrow()
})

test('deleting a non-empty column is refused; columns renumber', () => {
  const { db, id, cols } = setup()
  db.createTask(id, cols[0].id, 't')
  expect(() => db.deleteColumn(cols[0].id)).toThrow(/tasks/)
  db.deleteColumn(cols[1].id)
  expect(db.getBoard(id).columns.map((c) => [c.name, c.position]))
    .toEqual([['Backlog', 0], ['Build', 1], ['Review', 2], ['Done', 3], ['Ad-hoc', 4]])
})

test('recover closes cut-off runs; the queue survives, first in first out', () => {
  const { db, id, cols } = setup()
  const t1 = db.createTask(id, cols[1].id, 'running')
  const t2 = db.createTask(id, cols[1].id, 'queued')
  const t3 = db.createTask(id, cols[1].id, 'answered')
  db.enqueue(t1, false)
  db.setStatus(t1, 'running')
  db.enqueue(t3, true, 'blue')
  db.enqueue(t2, false)
  const r = db.createRun({ task_id: t1, column_id: cols[1].id, harness: 'h', model: '' })
  db.recover()
  expect(db.getTask(t1).status).toBe('failed')
  expect(db.listRuns(t1)[0]).toMatchObject({ id: r, ok: 0 })
  expect(db.queued()).toEqual([
    { taskId: t3, resume: true, message: 'blue' },
    { taskId: t2, resume: false, message: undefined }
  ])
  db.enqueue(t3, false) // re-queued: goes to the back, old answer dropped
  expect(db.queued()).toEqual([
    { taskId: t2, resume: false, message: undefined },
    { taskId: t3, resume: false, message: undefined }
  ])
})

test('queued correction mode is returned by the queue and cleared by the next enqueue', () => {
  const { db, id, cols } = setup()
  const t = db.createTask(id, cols[1].id, 't')
  db.enqueue(t, false, null, [], true)
  expect(db.queued()).toEqual([{ taskId: t, resume: false, message: undefined, correction: true }])
  db.enqueue(t, false)
  expect(db.queued()).toEqual([{ taskId: t, resume: false, message: undefined }])
  db.close()
})

test('queued correction mode survives closing and reopening a file-backed database', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  const db1 = createDb(file)
  const boardId = db1.createBoard('b', '/repo', 'main', 'h')
  const task = db1.createTask(boardId, db1.getBoard(boardId).columns[1].id, 't')
  db1.enqueue(task, false, null, [], true)
  db1.close()

  const db2 = createDb(file)
  expect(db2.queued()).toEqual([{ taskId: task, resume: false, message: undefined, correction: true }])
  db2.enqueue(task, false)
  expect(db2.queued()).toEqual([{ taskId: task, resume: false, message: undefined }])
  db2.close()
})

test('recover keeps a queued correction queued while closing the interrupted run', () => {
  const { db, id, cols } = setup()
  const correction = db.createTask(id, cols[1].id, 'correction')
  db.enqueue(correction, false, null, [], true)
  const running = db.createTask(id, cols[1].id, 'running')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  const run = db.createRun({ task_id: running, column_id: cols[1].id, harness: 'h', model: '' })

  db.recover()

  expect(db.getTask(correction).status).toBe('queued')
  expect(db.queued()).toEqual([{ taskId: correction, resume: false, message: undefined, correction: true }])
  expect(db.getTask(running).status).toBe('failed')
  expect(db.listRuns(running)[0]).toMatchObject({ id: run, ok: 0, ended_at: expect.any(String) })
})

test('recover closes an interrupted run but keeps its session id for a later resume', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[1].id, 't')
  db.enqueue(task, false)
  db.setStatus(task, 'running')
  const run = db.createRun({ task_id: task, column_id: cols[1].id, harness: 'h', model: '' })
  db.setRunSession(run, 'builder-session-1')

  db.recover()

  const recovered = db.listRuns(task)[0]
  expect(recovered).toMatchObject({ id: run, ok: 0, session_id: 'builder-session-1' })
  expect(recovered.ended_at).toEqual(expect.any(String))
})

test('cancelling queued work clears its intent so it cannot run or leak into a later enqueue', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[1].id, 't')
  db.enqueue(task, true, 'old answer', [], true)

  db.cancelQueued(task)

  expect(db.getTask(task).status).toBe('idle')
  expect(db.queued()).toEqual([])
  db.enqueue(task, false)
  expect(db.queued()).toEqual([{ taskId: task, resume: false, message: undefined }])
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

test('task status only changes along the allowed transitions', () => {
  const { db, id, cols } = setup()
  const t = db.createTask(id, cols[1].id, 't')
  expect(() => db.setStatus(t, 'running')).toThrow(/idle → running/) // must be queued first
  db.enqueue(t, false)
  db.setStatus(t, 'running')
  db.setStatus(t, 'waiting')
  expect(() => db.setStatus(t, 'succeeded')).toThrow(/waiting → succeeded/) // only an answer (queued) resumes it
  db.setStatus(t, 'failed')
  expect(() => db.setStatus(t, 'idle')).toThrow()
  db.enqueue(t, true) // "Run again"
  expect(db.getTask(t).status).toBe('queued')
})

test('ids of deleted tasks are not reused (worktree paths are derived from them)', () => {
  const { db, id, cols } = setup()
  const a = db.createTask(id, cols[0].id, 'a')
  db.deleteTask(a)
  expect(db.createTask(id, cols[0].id, 'b')).not.toBe(a)
})

test('session events round-trip; reopen clears the result', () => {
  const { db, id, cols } = setup()
  const t = db.createTask(id, cols[1].id, 't')
  const r = db.createRun({ task_id: t, column_id: cols[1].id, harness: 'h', model: 'm' })
  db.setRunSession(r, 'abc')
  db.appendEvent(r, { kind: 'user', text: 'hi\nthere' })
  db.appendEvent(r, { kind: 'tool', id: '1', name: 'read_file', input: { Path: '/x' }, done: true })
  db.finishRun(r, true, 'ok')
  expect(db.lastRun(t, cols[1].id)).toMatchObject({ session_id: 'abc', ok: 1 })
  expect(db.runEvents(r)).toMatchObject([{ kind: 'user', text: 'hi\nthere' }, { kind: 'tool', name: 'read_file' }])
  db.reopenRun(r)
  expect(db.listRuns(t)[0]).toMatchObject({ ended_at: null, ok: null, summary: null })
})

test('appendEvent on a deleted run is dropped, not thrown', () => {
  const { db, id, cols } = setup()
  const t = db.createTask(id, cols[1].id, 't')
  const r = db.createRun({ task_id: t, column_id: cols[1].id, harness: 'h', model: 'm' })
  expect(db.appendEvent(r, { kind: 'info', text: 'kept' })).toBe(true)
  expect(db.runEvents(r)).toEqual([{ kind: 'info', text: 'kept' }])
  db.deleteTask(t) // cascades runs + run_events
  expect(db.listRuns(t)).toHaveLength(0)

  expect(() => db.appendEvent(r, { kind: 'info', text: 'after delete' })).not.toThrow()
  expect(db.appendEvent(r, { kind: 'info', text: 'again' })).toBe(false)
  expect(db.runEvents(r)).toEqual([]) // nothing persisted for the missing run
})

test('epics: tasks join an epic; deleting the epic keeps its tasks', () => {
  const { db, id, cols } = setup()
  const e = db.createEpic(id, 'Auth', 'Login & signup', '#ff0000')
  const t = db.createTask(id, cols[0].id, 't')
  db.updateTask(t, { epic_id: e })
  expect(db.getBoard(id).epics).toMatchObject([{ id: e, title: 'Auth', draft: null }])
  expect(db.getTask(t).epic_id).toBe(e)
  const other = db.createBoard('o', '/r2', 'main', 'h')
  expect(() => db.updateTask(t, { epic_id: db.createEpic(other, 'x', '', '#000') })).toThrow(/board/)
  db.deleteEpic(e)
  expect(db.getTask(t).epic_id).toBeNull()
})

test('blockers: self, other board and cycles are refused; isBlocked follows done columns', () => {
  const { db, id, cols } = setup()
  const [a, b, c] = ['a', 'b', 'c'].map((x) => db.createTask(id, cols[0].id, x))
  db.setBlockers(b, [a])
  db.setBlockers(c, [b])
  expect(() => db.setBlockers(a, [c])).toThrow(/depends on this task/) // a ← b ← c ← a
  expect(() => db.setBlockers(a, [a])).toThrow(/itself/)
  const other = db.createBoard('o', '/r2', 'main', 'h')
  expect(() => db.setBlockers(a, [db.createTask(other, db.getBoard(other).columns[0].id, 'x')])).toThrow(/another board/)
  expect(db.getTask(c).blocked_by).toEqual([b])
  expect(db.isBlocked(b)).toBe(true)
  expect(db.getTask(b)).toMatchObject({ blocked: true, resolved: false })
  expect(db.getTask(a)).toMatchObject({ blocked: false, resolved: false })
  db.moveTask(a, cols[4].id, 0) // Done
  expect(db.isBlocked(b)).toBe(false)
  expect(db.getTask(a).resolved).toBe(true)
  expect(db.getBoard(id).tasks.find((t) => t.id === b)?.blocked).toBe(false)
  db.enqueue(c, false); db.setStatus(c, 'running'); db.setStatus(c, 'succeeded')
  expect(db.getTask(c).resolved).toBe(true) // a succeeded session resolves it outside a done column too
  db.deleteTask(b)
  expect(db.getTask(c).blocked_by).toEqual([]) // deps cascade
})

test('createTasksFromDraft: first column, in order, only backward dependencies, clears the draft', () => {
  const { db, id, cols } = setup()
  const e = db.createEpic(id, 'E', 'd', '#000')
  db.setEpicDraft(e, [{ title: 'x', description: '', blockedBy: [] }])
  const ids = db.createTasksFromDraft(e, [
    { title: 'one', description: 'd1', blockedBy: [] },
    { title: 'two', description: '', blockedBy: [0, 1, 7] }, // self and out-of-range ignored
    { title: 'three', description: '', blockedBy: [0, 1] }
  ])
  const tasks = ids.map((t) => db.getTask(t))
  expect(tasks.map((t) => [t.title, t.column_id, t.epic_id, t.position])).toEqual([
    ['one', cols[0].id, e, 0], ['two', cols[0].id, e, 1], ['three', cols[0].id, e, 2]])
  expect(tasks.map((t) => t.number)).toEqual([1, 2, 3])
  expect(tasks.map((t) => t.blocked_by.sort())).toEqual([[], [ids[0]], [ids[0], ids[1]].sort()])
  expect(db.getEpic(e)?.draft).toBeNull()
})

test('deleting a column resets routes that pointed at it to "stay"', () => {
  const { db, id, cols } = setup()
  const [, plan, build, review, done] = cols
  db.updateColumn(build.id, { trigger: { ...build.trigger!, onSuccess: review.id, onFailure: done.id } })
  db.deleteColumn(review.id)
  const after = db.getColumn(build.id)!.trigger!
  expect([after.onSuccess, after.onFailure]).toEqual([null, done.id])
  expect(db.getColumn(plan.id)!.trigger!.onSuccess).toBe(build.id)
})

test('fan-out groups persist child metadata and a failed combined summary reaches lastSummary', () => {
  const { db, id, cols } = setup()
  const t = db.createTask(id, cols[1].id, 't')
  const old = db.createRun({ task_id: t, column_id: cols[1].id, harness: 'h', model: '' })
  db.finishRun(old, true, 'old ordinary summary')
  const group = db.createFanoutGroup({ task_id: t, column_id: cols[1].id, expected_count: 2 })
  const a = db.createRun({ task_id: t, column_id: cols[1].id, harness: 'h', model: 'a', fanout_group_id: group, runner_index: 0, runner_label: 'Runner 1' })
  const b = db.createRun({ task_id: t, column_id: cols[1].id, harness: 'h', model: 'b', fanout_group_id: group, runner_index: 1, runner_label: 'Runner 2' })
  db.finishRun(a, true, 'logic ok')
  db.finishRun(b, false, 'security failed')
  expect(db.listFanoutRuns(group).map((r) => [r.runner_index, r.runner_label, r.ok])).toEqual([[0, 'Runner 1', 1], [1, 'Runner 2', 0]])

  const combined = '## Runner 1 — h · a\nlogic ok\n\n## Runner 2 — h · b\nsecurity failed'
  expect(db.finalizeFanoutGroup(group, { status: 'failed', outcome: 'failed', combined_summary: combined })).toBe(true)
  expect(db.finalizeFanoutGroup(group, { status: 'failed', outcome: 'failed', combined_summary: 'again' })).toBe(false)
  expect(db.getFanoutGroup(group)).toMatchObject({ status: 'failed', outcome: 'failed', combined_summary: combined, routed_at: expect.any(String) })
  expect(db.lastSummary(t)).toBe(combined)

  const later = db.createRun({ task_id: t, column_id: cols[1].id, harness: 'h', model: '' })
  db.finishRun(later, false, 'ordinary failure is still ignored')
  expect(db.lastSummary(t)).toBe(combined)
})

test('an interrupted fan-out group cannot claim a route from a late child', () => {
  const { db, id, cols } = setup()
  const t = db.createTask(id, cols[1].id, 't')
  const group = db.createFanoutGroup({ task_id: t, column_id: cols[1].id, expected_count: 2 })
  db.recover()
  expect(db.getFanoutGroup(group)).toMatchObject({ status: 'interrupted', outcome: 'failed' })
  expect(db.finalizeFanoutGroup(group, { status: 'succeeded', outcome: 'done', combined_summary: 'late' })).toBe(false)
  expect(db.getFanoutGroup(group)).toMatchObject({ status: 'interrupted', outcome: 'failed', combined_summary: null })
})

test('a persisted one-runner group loads in the canonical old shape', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'canonical.db')
  let db = createDb(file)
  const boardId = db.createBoard('b', '/r', 'main', 'h')
  const col = db.getBoard(boardId).columns[1]
  db.close()
  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?').run(JSON.stringify({
    harness: 'stale', model: '', prompt: 'stale prompt', permission: 'read', onSuccess: null, onFailure: null,
    runners: [{ harness: 'h', model: 'only', prompt: 'canonical prompt' }]
  }), col.id)
  raw.close()
  db = createDb(file)
  const trigger = db.getColumn(col.id)!.trigger!
  expect(trigger).toMatchObject({ harness: 'h', model: 'only', prompt: 'canonical prompt' })
  expect(trigger).not.toHaveProperty('runners')
})

test('an invalid full-auto fan-out persisted in the DB is rejected on load', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'fanout.db')
  let db = createDb(file)
  const boardId = db.createBoard('b', '/r', 'main', 'h')
  const col = db.getBoard(boardId).columns[1]
  db.close()
  const raw = new DatabaseSync(file)
  raw.prepare('UPDATE columns SET trigger_json = ? WHERE id = ?').run(JSON.stringify({
    harness: 'h', model: '', prompt: 'go', permission: 'full', onSuccess: null, onFailure: null,
    runners: [{ harness: 'h', model: '', prompt: 'one' }, { harness: 'h', model: '', prompt: 'two' }]
  }), col.id)
  raw.close()
  db = createDb(file)
  expect(() => db.getColumn(col.id)).toThrow(/full-auto.*one agent/i)
  expect(() => db.getBoard(boardId)).toThrow(/full-auto.*one agent/i)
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

test('settings saved before notification switches existed get them all on', () => {
  const db = createDb(':memory:')
  expect(db.getSettings().browserEnabled).toBe(true)
  db.saveSettings({ maxConcurrency: 2, idleTimeoutMin: 5, maxTurns: 4, binPaths: {} })
  expect(db.getSettings().browserEnabled).toBe(true)
  expect(db.getSettings().notifications).toEqual({ question: true, done: true, failed: true, finished: true, epic: true, blocked: true })
  db.saveSettings({ notifications: { done: false } as never })
  expect(db.getSettings().notifications).toEqual({ question: true, done: false, failed: true, finished: true, epic: true, blocked: true })
})

test('archiveDone hides a done column\'s cards from its ordering; they still resolve dependents; moving restores', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const done = cols.find((c) => c.is_done)!
  const [a, b, live, later] = ['a', 'b', 'live', 'later'].map((t) => db.createTask(board, done.id, t))
  db.setStatus(live, 'queued') // a card with a session queued stays
  const dependent = db.createTask(board, cols[0].id, 'dependent')
  db.setBlockers(dependent, [a])

  expect(() => db.archiveDone(cols[0].id)).toThrow(/done column/)
  expect(db.archiveDone(done.id)).toBe(3)
  const get = (id: number) => db.getBoard(board).tasks.find((t) => t.id === id)!
  expect([a, b, later].every((id) => get(id).archived_at)).toBe(true)
  expect([get(live).archived_at, get(live).position]).toEqual([null, 0]) // renumbered without the archived ones
  expect(get(dependent).blocked).toBe(false) // an archived card in a done column still counts as finished
  expect(db.createTask(board, done.id, 'new')).toBeGreaterThan(0)
  expect(db.getBoard(board).tasks.filter((t) => t.column_id === done.id && !t.archived_at).map((t) => [t.title, t.position]))
    .toEqual([['live', 0], ['new', 1]])
  expect(() => db.deleteColumn(done.id)).toThrow(/archived/)

  db.moveTask(b, done.id, 1) // restore in place
  expect([get(b).archived_at, get(b).position]).toEqual([null, 1])
})

test('listBoards counts the cards and epics wanting attention (not archived cards); archiving clears the mark', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const done = cols.find((c) => c.is_done)!
  const ask = db.createTask(board, cols[0].id, 'ask')
  const fin = db.createTask(board, done.id, 'fin')
  db.createTask(board, cols[0].id, 'quiet')
  const epicAsk = db.createEpic(board, 'epic-ask', '', '#000000')
  const epicDone = db.createEpic(board, 'epic-done', '', '#000000')
  expect(db.getEpic(epicAsk)?.attention).toBeNull()
  db.setTaskState(ask, { attention: 'question' })
  db.setTaskState(fin, { attention: 'done' })
  db.setEpicState(epicAsk, { attention: 'question' })
  db.setEpicState(epicDone, { attention: 'done' })
  expect(db.listBoards()[0]).toMatchObject({ attention: 4, questions: 2 })
  db.archiveDone(done.id)
  expect(db.listBoards()[0]).toMatchObject({ attention: 3, questions: 2 })
  expect(db.getTask(fin).attention).toBeNull()
  db.setEpicState(epicAsk, { attention: null })
  expect(db.listBoards()[0]).toMatchObject({ attention: 2, questions: 1 })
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

test('getSettings defaults maxFailureBounces to 3 on fresh and legacy databases', () => {
  const { db } = setup()
  expect(db.getSettings().maxFailureBounces).toBe(3)
  db.saveSettings({ maxConcurrency: 2, idleTimeoutMin: 5, maxTurns: 4, binPaths: {}, notifications: { question: true, done: true, failed: true, finished: true } } as never)
  expect(db.getSettings().maxFailureBounces).toBe(3)
})

test('failure_bounces defaults to 0 and can be updated and reset via setTaskState', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[0].id, 't')
  expect(db.getTask(task).failure_bounces).toBe(0)
  db.setTaskState(task, { failure_bounces: 2 })
  expect(db.getTask(task).failure_bounces).toBe(2)
  db.setTaskState(task, { failure_bounces: 0 })
  expect(db.getTask(task).failure_bounces).toBe(0)
})

test('failure_bounces persists across closing and reopening a file-backed database', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  const db1 = createDb(file)
  const boardId = db1.createBoard('b', '/repo', 'main', 'antigravity')
  const task = db1.createTask(boardId, db1.getBoard(boardId).columns[0].id, 't')
  db1.setTaskState(task, { failure_bounces: 3 })
  db1.close()

  const db2 = createDb(file)
  expect(db2.getTask(task).failure_bounces).toBe(3)
  db2.close()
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

test('a task stores its own harness/model; null means use the column', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const [backlog] = db.getBoard(boardId).columns
  const id = db.createTask(boardId, backlog.id, 't')
  expect(db.getTask(id)).toMatchObject({ harness: null, model: null })
  db.updateTask(id, { harness: 'claude', model: 'opus' })
  expect(db.getTask(id)).toMatchObject({ harness: 'claude', model: 'opus' })
  db.updateTask(id, { harness: null, model: null })
  expect(db.getTask(id)).toMatchObject({ harness: null, model: null })
})

test('createTasksFromDraft skips leading ⚡ columns (e.g. an Ad-hoc column first): tasks must not start on approval', () => {
  const { db, id, cols } = setup()
  const [backlog, plan] = cols
  db.updateColumn(backlog.id, { trigger: plan.trigger })
  db.updateColumn(plan.id, { trigger: null })
  const [t] = db.createTasksFromDraft(db.createEpic(id, 'E', '', '#000'), [{ title: 'one', description: '', blockedBy: [] }])
  expect(db.getTask(t).column_id).toBe(plan.id)
})

test('inbox lists cards and epics wanting attention across boards: questions, failures, the rest; then by board', () => {
  const db = createDb(':memory:')
  const a = db.createBoard('alpha', '/a', 'main', 'h'), b = db.createBoard('beta', '/b', 'main', 'h')
  const [colA] = db.getBoard(a).columns, [colB] = db.getBoard(b).columns
  const done = db.createTask(a, colA.id, 'done card')
  const ask = db.createTask(b, colB.id, 'asking card')
  const fail = db.createTask(a, colA.id, 'failed card')
  const blocked = db.createTask(a, colA.id, 'blocked card')
  db.createTask(a, colA.id, 'quiet card')
  const epic = db.createEpic(b, 'epic', '', '#000000')
  db.setTaskState(done, { attention: 'done' })
  db.setTaskState(fail, { attention: 'failed' })
  db.finishRun(db.createRun({ task_id: fail, column_id: colA.id, harness: 'h', model: '' }), false, 'tests failed')
  db.setRunQuestion(db.createRun({ task_id: ask, column_id: colB.id, harness: 'h', model: '' }), 'Which color?')
  db.setTaskState(ask, { attention: 'question' })
  db.setTaskState(blocked, {
    attention: 'blocked',
    blocker: {
      check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked', commit_sha: 'rev-1', exit_code: 7,
      verification_run_id: null, output_ref: null, evidence: 'connection refused', suggested_action: 'Start Docker, then Resume.',
      detected_at: '2024-01-01T00:00:00Z', occurrence_count: 1, notified: true
    }
  })
  db.setEpicState(epic, { attention: 'done' })

  expect(db.inbox().map((i) => [i.kind, i.title, i.attention, i.board_name, i.number, i.column_name, i.detail])).toEqual([
    ['task', 'asking card', 'question', 'beta', 1, 'Backlog', 'Which color?'],
    ['task', 'blocked card', 'blocked', 'alpha', 3, 'Backlog', 'Docker: environment_blocked (exit 7) at rev-1\nconnection refused\nStart Docker, then Resume.'],
    ['task', 'failed card', 'failed', 'alpha', 2, 'Backlog', 'tests failed'],
    ['task', 'done card', 'done', 'alpha', 1, 'Backlog', null],
    ['epic', 'epic', 'done', 'beta', null, null, null]
  ])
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
  expect((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(51)
  raw.close()

  db = createDb(file) // reopening is idempotent: the data and appended migrations stay put
  expect(db.getTask(task)).toMatchObject({ title: 'existing card' })
  expect(db.getTask(task).uses_epic_context).toBeUndefined()
  expect(db.getUsageCollectionState().status).toBe('not_started')
  expect(db.usageObservationsForBoard(board)).toEqual([])
  db.close()
})

test('usage attribution round-trips for ticket chat, epic sessions and PR reviews without a run', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('usage', '/repo', 'main', 'h')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 't')
  const epic = db.createEpic(board, 'Epic', '', '#000000')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')

  const ticket = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'ticket-1', sessionId: 'ticket-session', runId: null, attempt: 1 },
    attribution: buildTicketChatAttribution({ boardId: board, taskId: task, epicId: epic, trigger: 'run_again' }),
    timestamps: observedAt('2026-01-01T10:01:00.000Z')
  }))
  const epicSession = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'epic-1', sessionId: null, runId: null, attempt: 1 },
    attribution: buildEpicSessionAttribution({ boardId: board, epicId: epic, mode: 'breakdown' }),
    semantics: 'incremental',
    tokens: usageTokens({ input: 5 }),
    charge: null,
    timestamps: observedAt('2026-01-01T10:02:00.000Z', null)
  }))
  const review = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'review-1', sessionId: 'review-session', runId: null, attempt: 1 },
    attribution: buildPrReviewAttribution({
      boardId: board, taskId: task, prNumber: 42, prUrl: 'https://github.com/example/repo/pull/42'
    }),
    timestamps: observedAt('2026-01-01T10:03:00.000Z')
  }))

  expect(ticket.observation.attribution).toEqual({
    kind: 'ticket_chat', boardId: board, taskId: task, epicId: epic, trigger: 'run_again'
  })
  expect(epicSession.observation.identity).toMatchObject({ runId: null, sessionId: null })
  expect(epicSession.observation.attribution).toEqual({
    kind: 'epic_session', boardId: board, epicId: epic, mode: 'breakdown'
  })
  expect(review.observation.attribution).toEqual({
    kind: 'pr_review', boardId: board, taskId: task, prNumber: 42,
    prUrl: 'https://github.com/example/repo/pull/42'
  })
  expect(db.usageObservationsForTicket(task).map((o) => o.attribution.kind)).toEqual(['ticket_chat', 'pr_review'])
  expect(db.usageObservationsForEpic(epic).map((o) => o.attribution.kind)).toEqual(['ticket_chat', 'epic_session'])
  expect(db.usageObservationsForPr(board, 42).map((o) => o.identity.eventId)).toEqual(['review-1'])
  expect(db.usageObservationsForSession('review-session').map((o) => o.identity.eventId)).toEqual(['review-1'])
})

test('duplicate writes are no-ops and a resumed cumulative session counts only the increment', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  const firstObservation = usageObservation({
    identity: { eventId: 'evt-1', sessionId: 's1', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 100, output: 50 }),
    charge: { amount: 0.02, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T10:01:00.000Z')
  })
  const first = db.recordUsageObservation(firstObservation)
  expect(first.inserted).toBe(true)
  expect(first.countedTokens).toEqual(usageTokens({ input: 100, output: 50 }))
  expect(first.countedCharge).toEqual({ amount: 0.02, currency: 'USD', source: 'harness' })

  const replay = db.recordUsageObservation({
    ...firstObservation,
    timestamps: observedAt('2026-01-01T10:05:00.000Z') // exact replay: the timestamp does not matter
  })
  expect(replay.inserted).toBe(false)
  expect(replay.duplicate).toBe(true)
  expect(replay.observation.id).toBe(first.observation.id)
  expect(db.usageObservationsForSession('s1')).toHaveLength(1)
  expect(db.getUsageCheckpointForSession('s1')?.lastObservedAt).toBe('2026-01-01T10:01:00.000Z')

  const resumed = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'evt-2', sessionId: 's1', runId: null, attempt: 2 },
    tokens: usageTokens({ input: 180, output: 70 }),
    charge: { amount: 0.05, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T10:06:00.000Z')
  }))
  expect(resumed.countedTokens).toEqual(usageTokens({ input: 80, output: 20 }))
  expect(resumed.countedCharge?.amount).toBeCloseTo(0.03)
  expect(db.getUsageCheckpointForSession('s1')).toMatchObject({
    lastEventId: 'evt-2', lastAttempt: 2, lastObservedAt: '2026-01-01T10:06:00.000Z',
    tokens: { input: 180, output: 70 }, charge: { amount: 0.05, currency: 'USD', source: 'harness' }
  })

  const repeated = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'evt-3', sessionId: 's1', runId: null, attempt: 2 },
    tokens: usageTokens({ input: 180, output: 70 }),
    charge: { amount: 0.05, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T10:07:00.000Z')
  }))
  expect(repeated.inserted).toBe(true) // retained for its timestamp
  expect(repeated.duplicate).toBe(true)
  expect(repeated.countedTokens).toEqual(usageTokens({ input: 0, output: 0 }))
  expect(repeated.countedCharge?.amount).toBe(0) // the same charge is not counted twice
  expect(db.usageObservationsForSession('s1')).toHaveLength(3)
  expect(db.getUsageCheckpointForSession('s1')).toMatchObject({ lastEventId: 'evt-3', lastObservedAt: '2026-01-01T10:07:00.000Z' })
})

test('usage keeps unreported categories absent, reported zeros present and coverage snapshots accurate', () => {
  const db = createDb(':memory:')
  expect(db.getUsageCollectionState()).toEqual({ status: 'not_started', startedAt: null })
  expect(db.startUsageCollection('2026-01-01T10:00:00.000Z')).toEqual({
    status: 'active', startedAt: '2026-01-01T10:00:00.000Z'
  })
  expect(db.startUsageCollection('2027-01-01T00:00:00.000Z').startedAt).toBe('2026-01-01T10:00:00.000Z')

  const before = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'before', sessionId: 's-before', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 0 }),
    charge: { amount: 0, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T09:59:00.000Z', null)
  }))
  expect(before.observation.collection).toEqual({ status: 'active', coverage: 'pre_collection' })
  expect(before.observation.tokens).toEqual(usageTokens({ input: 0 }))
  expect(before.countedTokens).toEqual(usageTokens({ input: 0 }))
  expect(before.observation.charge).toEqual({ amount: 0, currency: 'USD', source: 'harness' })
  expect(before.countedCharge?.amount).toBe(0)

  const noCharge = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'no-charge', sessionId: 's-no-charge', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 10, output: 0 }),
    charge: null,
    timestamps: observedAt('2026-01-01T10:02:00.000Z')
  }))
  expect(noCharge.observation.tokens).toEqual(usageTokens({ input: 10, output: 0 }))
  expect(noCharge.observation.charge).toBeNull()
  expect(noCharge.countedCharge).toBeNull()

  const partial = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'partial', sessionId: 's-mid', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 40, output: 10 }),
    timestamps: observedAt('2026-01-01T10:05:00.000Z', '2026-01-01T09:30:00.000Z')
  }))
  expect(partial.observation.collection.coverage).toBe('partial')
  expect(partial.countedTokens).toEqual(usageTokens({ input: 0, output: 0 })) // seeds the baseline only

  const next = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'next', sessionId: 's-mid', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 70, output: 20 }),
    timestamps: observedAt('2026-01-01T10:06:00.000Z', '2026-01-01T09:30:00.000Z')
  }))
  expect(next.observation.collection.coverage).toBe('collected')
  expect(next.countedTokens).toEqual(usageTokens({ input: 30, output: 10 }))
  expect(next.countedCharge?.amount).toBe(0) // the cumulative charge total did not increase

  const reset = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'reset', sessionId: 's-mid', runId: null, attempt: 1 },
    tokens: usageTokens({ input: 10, output: 30 }),
    charge: { amount: 0.01, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T10:07:00.000Z', '2026-01-01T09:30:00.000Z')
  }))
  expect(reset.observation.collection.coverage).toBe('partial')
  expect(reset.countedTokens).toEqual(usageTokens({ input: 0, output: 10 })) // only the increase is usable
  expect(reset.countedCharge?.amount).toBe(0)
  expect(db.getUsageCheckpointForSession('s-mid')).toMatchObject({
    tokens: { input: 10, output: 30 }, charge: { amount: 0.01, currency: 'USD', source: 'harness' }
  })
})

test('usage history remains available after a ticket is archived or deleted', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('usage', '/repo', 'main', 'h')
  const done = db.getBoard(board).columns.find((c) => c.is_done)!
  const task = db.createTask(board, done.id, 'done card')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  const recorded = db.recordUsageObservation(usageObservation({
    attribution: buildTicketChatAttribution({ boardId: board, taskId: task, trigger: 'column_trigger' }),
    timestamps: observedAt('2026-01-01T10:01:00.000Z')
  }))

  expect(db.archiveDone(done.id)).toBe(1)
  expect(db.getTask(task).archived_at).not.toBeNull()
  const archived = db.usageObservationsForTicket(task)
  expect(archived).toHaveLength(1)
  expect(archived[0]).toEqual(recorded.observation)
  expect(db.usageObservationsForBoard(board)).toHaveLength(1)

  db.deleteTask(task)
  const afterDelete = db.usageObservationsForTicket(task)
  expect(afterDelete).toHaveLength(1)
  expect(afterDelete[0].attribution).toEqual({
    kind: 'ticket_chat', boardId: board, taskId: task, epicId: null, trigger: 'column_trigger'
  })
})

test('usage observations, details, collection state and checkpoints persist across a restart', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('usage', '/repo', 'main', 'h')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 't')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  const observation = usageObservation({
    identity: { eventId: 'restart-1', sessionId: 'restart-session', runId: null, attempt: 1 },
    attribution: buildTicketChatAttribution({ boardId: board, taskId: task, trigger: 'column_trigger' }),
    tokens: usageTokens({ input: 100, output: 0 }),
    charge: { amount: 0.01, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T10:01:00.000Z')
  })
  const first = db.recordUsageObservation(observation)
  db.close()

  db = createDb(file)
  expect(db.getUsageCollectionState()).toEqual({
    status: 'active', startedAt: '2026-01-01T10:00:00.000Z'
  })
  const [loaded] = db.usageObservationsForSession('restart-session')
  expect(loaded).toEqual(first.observation)
  expect(loaded.tokens).toEqual(usageTokens({ input: 100, output: 0 }))
  expect(loaded.charge).toEqual({ amount: 0.01, currency: 'USD', source: 'harness' })
  expect(loaded.countedCharge).toEqual({ amount: 0.01, currency: 'USD', source: 'harness' })
  expect(db.getUsageCheckpointForSession('restart-session')).toMatchObject({
    lastEventId: 'restart-1', lastAttempt: 1, lastObservedAt: '2026-01-01T10:01:00.000Z',
    tokens: { input: 100, output: 0 }, charge: { amount: 0.01, currency: 'USD', source: 'harness' }
  })

  expect(db.recordUsageObservation(observation).inserted).toBe(false) // replay after restart is a no-op
  expect(db.usageObservationsForSession('restart-session')).toHaveLength(1)

  const resumed = db.recordUsageObservation(usageObservation({
    identity: { eventId: 'restart-2', sessionId: 'restart-session', runId: null, attempt: 2 },
    attribution: buildTicketChatAttribution({ boardId: board, taskId: task, trigger: 'column_trigger' }),
    tokens: usageTokens({ input: 160, output: 10 }),
    charge: { amount: 0.04, currency: 'USD', source: 'harness' },
    timestamps: observedAt('2026-01-01T10:06:00.000Z')
  }))
  expect(resumed.countedTokens).toEqual(usageTokens({ input: 60, output: 10 })) // against the pre-restart baseline
  expect(resumed.countedCharge?.amount).toBeCloseTo(0.03)
  db.close()
})

test('a model change gets its own cumulative baseline and returning to a model keeps its earlier delta', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  const at = (n: number) => observedAt(`2026-01-01T10:0${n}:00.000Z`)
  const record = (eventId: string, model: string, input: number, output: number, n: number, charge = 0) =>
    db.recordUsageObservation(usageObservation({
      identity: { eventId, sessionId: 'model-session', runId: null, attempt: 1 },
      model: { provider: 'anthropic', requestedModel: null, resolvedModel: model },
      tokens: usageTokens({ input, output }),
      charge: charge ? { amount: charge, currency: 'USD', source: 'harness' } : null,
      timestamps: at(n)
    }))

  const a1 = record('a-1', 'model-a', 100, 50, 1, 0.01)
  expect(a1.countedTokens).toEqual(usageTokens({ input: 100, output: 50 }))
  const a2 = record('a-2', 'model-a', 160, 70, 2, 0.02)
  expect(a2.countedTokens).toEqual(usageTokens({ input: 60, output: 20 }))
  expect(a2.countedCharge?.amount).toBeCloseTo(0.01)

  // The first observation under the new model counts in full: the old model's baseline must not swallow it.
  const b1 = record('b-1', 'model-b', 40, 20, 3, 0.005)
  expect(b1.observation.collection.coverage).toBe('collected')
  expect(b1.countedTokens).toEqual(usageTokens({ input: 40, output: 20 }))
  expect(b1.countedCharge?.amount).toBeCloseTo(0.005)
  const b2 = record('b-2', 'model-b', 55, 25, 4, 0.008)
  expect(b2.countedTokens).toEqual(usageTokens({ input: 15, output: 5 }))
  expect(b2.countedCharge?.amount).toBeCloseTo(0.003)

  // Back to the first model: its own counter continued, so use its baseline rather than the newer model's.
  const a3 = record('a-3', 'model-a', 200, 90, 5, 0.03)
  expect(a3.countedTokens).toEqual(usageTokens({ input: 40, output: 20 }))
  expect(a3.countedCharge?.amount).toBeCloseTo(0.01)

  expect(db.listUsageCheckpoints().map((c) => [c.sessionId, c.modelKey, c.tokens.input]).sort())
    .toEqual([['model-session', 'model-a', 200], ['model-session', 'model-b', 55]])
  expect(db.getUsageCheckpointForSessionModel('model-session', 'model-b')?.modelKey).toBe('model-b')
})

test('attempt allocation is durable: resumes increment, new sessions restart at 1, restarts continue', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  let db = createDb(file)
  expect(db.allocateUsageAttempt('sess-a')).toBe(1)
  expect(db.allocateUsageAttempt('sess-a')).toBe(2)
  expect(db.allocateUsageAttempt('sess-b')).toBe(1)
  expect(db.allocateUsageAttempt(null)).toBe(1) // no session id: no durable sequence is consumed
  db.close()

  db = createDb(file)
  expect(db.allocateUsageAttempt('sess-a')).toBe(3) // an app restart still resumes the same sequence
  expect(db.allocateUsageAttempt('sess-b')).toBe(2)
  expect(db.allocateUsageAttempt('sess-a')).toBe(4)
  db.close()
})

test('the originating ticket trigger is persisted with queued work and survives a restart', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-db-')), 'db.sqlite')
  let db = createDb(file)
  const board = db.createBoard('b', '/repo', 'main', 'h')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 't')
  db.enqueue(task, true, 'blue', [], false, 'answer')
  expect(db.queued()).toEqual([{ taskId: task, resume: true, message: 'blue', trigger: 'answer' }])
  db.close()

  db = createDb(file)
  db.recover() // queued work stays queued; the trigger it was queued with must stay too
  expect(db.queued()).toEqual([{ taskId: task, resume: true, message: 'blue', trigger: 'answer' }])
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

const ALL_TOKEN_CATEGORIES = (input: number, output = 0, cache_read = 0, cache_write = 0, reasoning = 0): TokenCounts =>
  usageTokens({ input, output, cache_read, cache_write, reasoning })

/** Test helper: sum rollups the same way the database does, with per-currency money totals. */
const sumRollups = (rollups: AnalyticsRollup[]): AnalyticsRollup => {
  const token = { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 }
  const report = new Map<string, number>()
  const estimate = new Map<string, number>()
  const piCosts = new Map<string, number>()
  const verified = new Map<string, number>()
  const google = new Map<string, number>()
  const result: AnalyticsRollup = {
    observations: 0,
    collectedObservations: 0,
    partialObservations: 0,
    preCollectionObservations: 0,
    tokens: token,
    tokenCoverage: {
      input: { observations: 0, reportedZeros: 0, absent: 0 },
      output: { observations: 0, reportedZeros: 0, absent: 0 },
      cache_read: { observations: 0, reportedZeros: 0, absent: 0 },
      cache_write: { observations: 0, reportedZeros: 0, absent: 0 },
      reasoning: { observations: 0, reportedZeros: 0, absent: 0 }
    },
    reportedCharges: [],
    piReportedCosts: [],
    verifiedCharges: [],
    verifiedChargeCount: 0,
    estimates: [],
    googleApiEstimates: [],
    billingCounts: { subscription: 0, metered: 0, unknown: 0 },
    chargeCoverage: { reported: 0, absent: 0, reportedZeros: 0 },
    costCoverage: { priced: 0, partial: 0, unpriced: 0 }
  }
  for (const rollup of rollups) {
    result.observations += rollup.observations
    result.collectedObservations += rollup.collectedObservations
    result.partialObservations += rollup.partialObservations
    result.preCollectionObservations += rollup.preCollectionObservations
    for (const category of Object.keys(token) as (keyof typeof token)[]) {
      result.tokens[category] += rollup.tokens[category]
      const target = result.tokenCoverage[category]
      const source = rollup.tokenCoverage[category]
      target.observations += source.observations
      target.reportedZeros += source.reportedZeros
      target.absent += source.absent
    }
    for (const money of rollup.reportedCharges) report.set(money.currency, (report.get(money.currency) ?? 0) + Math.round(money.amount * 1_000_000_000))
    for (const money of rollup.estimates) estimate.set(money.currency, (estimate.get(money.currency) ?? 0) + Math.round(money.amount * 1_000_000_000))
    for (const basis of ['subscription', 'metered', 'unknown'] as const) result.billingCounts[basis] += rollup.billingCounts[basis]
    for (const entry of rollup.piReportedCosts) piCosts.set(entry.currency, (piCosts.get(entry.currency) ?? 0) + Math.round(entry.amount * 1_000_000_000))
    for (const entry of rollup.verifiedCharges) verified.set(entry.currency, (verified.get(entry.currency) ?? 0) + Math.round(entry.amount * 1_000_000_000))
    result.verifiedChargeCount += rollup.verifiedChargeCount
    for (const entry of rollup.googleApiEstimates) google.set(entry.currency, (google.get(entry.currency) ?? 0) + Math.round(entry.amount * 1_000_000_000))
    result.chargeCoverage.reported += rollup.chargeCoverage.reported
    result.chargeCoverage.absent += rollup.chargeCoverage.absent
    result.chargeCoverage.reportedZeros += rollup.chargeCoverage.reportedZeros
    result.costCoverage.priced += rollup.costCoverage.priced
    result.costCoverage.partial += rollup.costCoverage.partial
    result.costCoverage.unpriced += rollup.costCoverage.unpriced
  }
  result.reportedCharges = [...report.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.piReportedCosts = [...piCosts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.verifiedCharges = [...verified.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.googleApiEstimates = [...google.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.estimates = [...estimate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  return result
}

test('analytics rollups reconcile across global, board, ticket and chat scopes', () => {
  const db = createDb(':memory:')
  const boardA = db.createBoard('alpha', '/a', 'main', 'claude')
  const boardB = db.createBoard('beta', '/b', 'main', 'pi')
  const [backlogA, , , , doneA] = db.getBoard(boardA).columns
  const [backlogB] = db.getBoard(boardB).columns
  const taskA = db.createTask(boardA, backlogA.id, 'ticket A')
  const taskB = db.createTask(boardB, backlogB.id, 'ticket B')
  const archivedTask = db.createTask(boardA, doneA.id, 'archived card')
  const deletedTask = db.createTask(boardA, backlogA.id, 'deleted card')
  const epicA = db.createEpic(boardA, 'Epic A', '', '#000000')
  db.startUsageCollection('2026-01-02T00:00:00.000Z')

  const record = (overrides: Partial<UsageObservation>) => db.recordUsageObservation(usageObservation(overrides))
  const ticket = (eventId: string, taskId: number, boardId: number, at: string, overrides: Partial<UsageObservation> = {}) =>
    record({
      identity: { eventId, sessionId: `session-${eventId}`, runId: null, attempt: 1 },
      attribution: buildTicketChatAttribution({ boardId, taskId, trigger: 'column_trigger' }),
      semantics: 'incremental',
      ...overrides,
      timestamps: observedAt(at)
    })

  // 1/2 share one session and switch resolved model.
  ticket('ticket-a-opus', taskA, boardA, '2026-01-02T00:00:00.000Z', {
    identity: { eventId: 'ticket-a-opus', sessionId: 'multi-model', runId: null, attempt: 1 },
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: ALL_TOKEN_CATEGORIES(100, 50, 10, 5),
    charge: { amount: 0.02, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription'
  })
  ticket('ticket-a-sonnet', taskA, boardA, '2026-01-02T01:00:00.000Z', {
    identity: { eventId: 'ticket-a-sonnet', sessionId: 'multi-model', runId: null, attempt: 1 },
    model: { provider: 'anthropic', requestedModel: 'sonnet', resolvedModel: 'claude-sonnet-4-5' },
    tokens: ALL_TOKEN_CATEGORIES(200, 20),
    charge: { amount: 0.03, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription'
  })
  record({
    identity: { eventId: 'epic-a', sessionId: null, runId: null, attempt: 1 },
    attribution: buildEpicSessionAttribution({ boardId: boardA, epicId: epicA, mode: 'brainstorm' }),
    semantics: 'incremental',
    model: { provider: 'anthropic', requestedModel: 'fable', resolvedModel: 'fable' },
    tokens: ALL_TOKEN_CATEGORIES(10),
    charge: null,
    billingBasis: 'unknown',
    timestamps: observedAt('2026-01-02T02:00:00.000Z', null)
  })
  record({
    identity: { eventId: 'pr-review-a', sessionId: 'pr-session', runId: null, attempt: 1 },
    attribution: buildPrReviewAttribution({ boardId: boardA, taskId: taskA, prNumber: 42, prUrl: 'https://example.test/pr/42' }),
    semantics: 'incremental',
    model: { provider: 'anthropic', requestedModel: 'sonnet', resolvedModel: 'claude-sonnet-4-5' },
    tokens: ALL_TOKEN_CATEGORIES(30),
    charge: { amount: 0.01, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription',
    timestamps: observedAt('2026-01-02T03:00:00.000Z')
  })
  ticket('ticket-b', taskB, boardB, '2026-01-02T04:00:00.000Z', {
    harness: { id: 'pi', version: '1.0.0' },
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: ALL_TOKEN_CATEGORIES(40),
    charge: { amount: 0.04, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription'
  })
  // Archived card: reasoning stays absent, so its estimate is partial rather than silently zero.
  ticket('archived-card', archivedTask, boardA, '2026-01-02T05:00:00.000Z', {
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: usageTokens({ input: 7, output: 0, cache_read: 0, cache_write: 0 }),
    charge: { amount: 0, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription'
  })
  ticket('deleted-card', deletedTask, boardA, '2026-01-02T06:00:00.000Z', {
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: ALL_TOKEN_CATEGORIES(9),
    charge: { amount: 0.005, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription'
  })
  // Unknown resolved model: counted tokens, no estimate, unpriced cost coverage.
  ticket('mystery-model', taskA, boardA, '2026-01-02T07:00:00.000Z', {
    model: { provider: 'unknown-provider', requestedModel: 'opus', resolvedModel: 'mystery-model' },
    tokens: ALL_TOKEN_CATEGORIES(5),
    charge: null,
    billingBasis: 'subscription'
  })
  // Boundaries: exactly the excluded end midnight, and a pre-collection row before the range.
  ticket('end-boundary', taskA, boardA, '2026-01-04T00:00:00.000Z', {
    tokens: ALL_TOKEN_CATEGORIES(999),
    charge: { amount: 9, currency: 'USD', source: 'harness' }
  })
  ticket('pre-collection', taskA, boardA, '2026-01-01T23:00:00.000Z', {
    tokens: ALL_TOKEN_CATEGORIES(1000),
    charge: { amount: 5, currency: 'USD', source: 'harness' }
  })

  expect(db.archiveDone(doneA.id)).toBe(1)
  db.deleteTask(deletedTask)

  const dates = {
    startDate: '2026-01-02',
    endDate: '2026-01-03',
    groupBy: ['day', 'harness', 'resolved_model', 'activity_type', 'ticket', 'epic', 'pr_review'] as const
  }
  const global = db.getAnalytics('global', null, dates)
  const alpha = db.getAnalytics('board', boardA, dates)
  const beta = db.getAnalytics('board', boardB, dates)
  const ticketA = db.getAnalytics('ticket', taskA, dates)
  const chatA = db.getAnalytics('chat', taskA, dates)

  // Half-open dates: the start midnight is included, the next midnight after endDate is excluded.
  expect(global.totals.tokens.input).toBe(401)
  expect(global.totals.observations).toBe(8) // start through the mystery-model row; end boundary excluded
  expect(alpha.totals.tokens.input + beta.totals.tokens.input).toBe(global.totals.tokens.input)
  expect(alpha.totals).toEqual(sumRollups(db.getAnalytics('board', boardA, dates).activity))
  expect(beta.totals).toEqual(sumRollups(beta.activity))

  // Ticket = ticket chat + PR review; chat = ticket chat only.
  expect(ticketA.totals.tokens.input).toBe(335)
  expect(chatA.totals.tokens.input).toBe(305)
  expect(ticketA.activity.map((a) => a.kind)).toEqual(['ticket_chat', 'epic_session', 'pr_review'])
  expect(ticketA.activity.find((a) => a.kind === 'pr_review')?.tokens.input).toBe(30)
  expect(ticketA.activity.find((a) => a.kind === 'epic_session')?.observations).toBe(0)
  expect(chatA.activity.find((a) => a.kind === 'ticket_chat')?.tokens.input).toBe(305)

  // Activity split reconciles with the board and global totals. Epic activity contributes to board/global only.
  expect(alpha.activity.find((a) => a.kind === 'ticket_chat')?.tokens.input).toBe(321)
  expect(alpha.activity.find((a) => a.kind === 'epic_session')?.tokens.input).toBe(10)
  expect(alpha.activity.find((a) => a.kind === 'pr_review')?.tokens.input).toBe(30)
  expect(alpha.totals).toEqual(sumRollups(alpha.activity))
  expect(global.totals).toEqual(sumRollups(global.activity))

  // Archived and deleted cards are still queryable by stable ticket id; the deleted title is just absent.
  const ticketGroups = global.groups.filter((g) => g.groupBy === 'ticket')
  const archivedGroup = ticketGroups.find((g) => g.ticketId === archivedTask)
  expect(ticketGroups.find((g) => g.ticketId === taskA)?.boardId).toBe(boardA)
  expect(ticketGroups.find((g) => g.ticketId === taskB)?.boardId).toBe(boardB)
  const deletedGroup = ticketGroups.find((g) => g.ticketId === deletedTask)
  expect(archivedGroup).toMatchObject({ ticketTitle: 'archived card', totals: { tokens: { input: 7 } } })
  expect(deletedGroup).toMatchObject({ ticketTitle: null, totals: { tokens: { input: 9 } } })
  expect(db.getAnalytics('ticket', deletedTask, dates).totals.tokens.input).toBe(9)

  // Multi-model session: both models are included, exact filters select one, and requestedModel is not a fallback.
  const opus = db.getAnalytics('global', null, { ...dates, resolvedModel: 'claude-opus-4-5' })
  const sonnet = db.getAnalytics('global', null, { ...dates, resolvedModel: 'claude-sonnet-4-5' })
  expect(global.totals.tokens.input).toBe(opus.totals.tokens.input + sonnet.totals.tokens.input + 15)
  expect(opus.totals.tokens.input).toBe(156)
  expect(sonnet.totals.tokens.input).toBe(230)
  expect(db.getAnalytics('global', null, { ...dates, resolvedModel: 'opus' }).totals.observations).toBe(0)
  expect(db.getAnalytics('global', null, { ...dates, harness: 'pi' }).totals.tokens.input).toBe(40)
  expect(db.getAnalytics('board', boardA, { ...dates, harness: 'pi' }).totals.observations).toBe(0)
  expect(alpha.totals.tokens.input + beta.totals.tokens.input).toBe(
    db.getAnalytics('global', null, { ...dates, harness: 'claude' }).totals.tokens.input
    + db.getAnalytics('global', null, { ...dates, harness: 'pi' }).totals.tokens.input
  )

  // Charges are counted contributions (a reported zero stays a real zero), estimates are separate.
  expect(global.totals.reportedCharges).toEqual([{ currency: 'USD', amount: 0.105 }])
  expect(global.totals.chargeCoverage).toEqual({ reported: 6, absent: 2, reportedZeros: 1 })
  expect(global.totals.estimates).toHaveLength(1)
  expect(global.totals.estimates[0].currency).toBe('USD')
  expect(global.totals.estimates[0].amount).toBeGreaterThan(0)
  expect(global.totals.costCoverage).toEqual({ priced: 5, partial: 1, unpriced: 2 })
  expect(global.totals.tokenCoverage.reasoning).toEqual({ observations: 7, reportedZeros: 7, absent: 1 })

  // Drill-down groups are independent and each grouping sums to the ungrouped totals.
  for (const grouping of ['day', 'harness', 'resolved_model', 'activity_type', 'ticket', 'epic', 'pr_review'] as const) {
    const groups = global.groups.filter((g) => g.groupBy === grouping)
    expect(groups.length, grouping).toBeGreaterThan(0)
    expect(sumRollups(groups.map((g) => g.totals)), grouping).toEqual(global.totals)
  }
  const modelGroups = global.groups.filter((g) => g.groupBy === 'resolved_model')
  expect(modelGroups.find((g) => g.key === 'claude-opus-4-5')?.totals.tokens.input).toBe(156)
  expect(modelGroups.find((g) => g.key === 'claude-sonnet-4-5')?.totals.tokens.input).toBe(230)
  expect(global.groups.find((g) => g.groupBy === 'activity_type' && g.key === 'ticket_chat')?.totals.tokens.input).toBe(361)
  expect(global.groups.find((g) => g.groupBy === 'pr_review' && g.key === `${boardA}:42`))
    .toMatchObject({ prNumber: 42, prUrl: 'https://example.test/pr/42', totals: { tokens: { input: 30 } } })

  // Pre-collection is context only: counted totals never include it, and it is reported separately.
  const all = db.getAnalytics('global', null)
  expect(all.preCollection.observations).toBe(1)
  expect(all.preCollection.reportedTokens.input).toBe(1000)
  expect(all.preCollection.reportedCharges).toEqual([{ currency: 'USD', amount: 5 }])
  expect(all.totals.tokens.input).toBe(1400) // 401 in range + 999 exactly at the excluded end boundary
  expect(all.totals).toEqual(sumRollups(all.activity))
  const preActivity = all.activity.find((a) => a.kind === 'ticket_chat')!
  expect(preActivity.preCollectionObservations).toBe(1)
  expect(preActivity.tokens.input).toBe(1360)

  // The chart uses the same filtered contributions, partitioned by both UTC day and resolved model.
  const dailyModels = db.getAnalytics('global', null, { ...dates, groupBy: 'model_day' })
  expect(sumRollups(dailyModels.groups.map((group) => group.totals))).toEqual(dailyModels.totals)
  const filteredModels = db.getAnalytics('global', null, { ...dates, groupBy: 'model_day', harness: 'pi', resolvedModel: 'claude-opus-4-5' })
  expect(filteredModels.groups.every((group) => group.resolvedModel === 'claude-opus-4-5' && group.day !== null)).toBe(true)
  expect(sumRollups(filteredModels.groups.map((group) => group.totals))).toEqual(filteredModels.totals)

  // Per-session groupings retain every contribution, including records with no associated run.
  const runs = db.getAnalytics('global', null, { ...dates, groupBy: 'run' })
  expect(sumRollups(runs.groups.map((group) => group.totals))).toEqual(runs.totals)
  expect(runs.groups.every((group) => group.groupBy === 'run')).toBe(true)

  // Common filters apply identically at every scope with no observations outside that scope.
  expect(db.getAnalytics('global', null, { harness: 'pi' }).totals.tokens.input).toBe(40)
  expect(db.getAnalytics('board', boardB, { harness: 'pi' }).totals.tokens.input).toBe(40)
  expect(db.getAnalytics('global', null, { startDate: '2026-01-05' }).totals.observations).toBe(0)
})

test('analytics keeps cumulative model baselines without losing or duplicating usage', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  const at = (n: number) => observedAt(`2026-01-01T10:0${n}:00.000Z`)
  const model = (resolvedModel: string): UsageObservation['model'] => ({
    provider: 'anthropic', requestedModel: resolvedModel, resolvedModel
  })
  const record = (eventId: string, resolvedModel: string, input: number, n: number) =>
    db.recordUsageObservation(usageObservation({
      identity: { eventId, sessionId: 'model-session', runId: null, attempt: 1 },
      model: model(resolvedModel),
      tokens: ALL_TOKEN_CATEGORIES(input),
      charge: { amount: 0, currency: 'USD', source: 'harness' },
      timestamps: at(n)
    }))

  record('m1', 'claude-opus-4-5', 100, 1)
  record('m2', 'claude-sonnet-4-5', 200, 2) // first total for this model inside the session counts in full
  record('m3', 'claude-opus-4-5', 300, 3) // delta against the earlier opus baseline

  const all = db.getAnalytics('global', null, { groupBy: 'resolved_model' })
  expect(all.totals.tokens.input).toBe(500)
  const models = all.groups.filter((g) => g.groupBy === 'resolved_model')
  expect(models.map((g) => [g.key, g.totals.tokens.input])).toEqual([
    ['claude-opus-4-5', 300],
    ['claude-sonnet-4-5', 200]
  ])
  expect(db.getAnalytics('global', null, { resolvedModel: 'claude-opus-4-5' }).totals.tokens.input).toBe(300)
  expect(db.getAnalytics('global', null, { resolvedModel: 'claude-sonnet-4-5' }).totals.tokens.input).toBe(200)
})

test('ticket and chat summaries group every resolved model and reconcile with board totals', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('summary', '/repo', 'main', 'claude')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 'multi-model ticket')
  const epic = db.createEpic(board, 'Epic', '', '#000000')
  db.startUsageCollection('2026-01-02T00:00:00.000Z')

  const add = (eventId: string, at: string, model: string, input: number, output: number, overrides: Partial<UsageObservation> = {}) =>
    db.recordUsageObservation(usageObservation({
      identity: { eventId, sessionId: `session-${eventId}`, runId: null, attempt: 1 },
      attribution: buildTicketChatAttribution({ boardId: board, taskId: task, trigger: 'column_trigger' }),
      model: { provider: 'anthropic', requestedModel: model, resolvedModel: model },
      tokens: usageTokens({ input, output }),
      semantics: 'incremental',
      charge: { amount: 0.01, currency: 'USD', source: 'harness' },
      billingBasis: 'subscription',
      ...overrides,
      timestamps: observedAt(at)
    }))

  add('chat-opus', '2026-01-02T01:00:00.000Z', 'claude-opus-4-5', 100, 10)
  add('chat-sonnet', '2026-01-02T02:00:00.000Z', 'claude-sonnet-4-5', 50, 5)
  add('review-opus', '2026-01-02T03:00:00.000Z', 'claude-opus-4-5', 25, 5, {
    attribution: buildPrReviewAttribution({ boardId: board, taskId: task, prNumber: 7 })
  })
  add('epic-session', '2026-01-02T04:00:00.000Z', 'fable', 7, 1, {
    identity: { eventId: 'epic-session', sessionId: null, runId: null, attempt: 1 },
    attribution: buildEpicSessionAttribution({ boardId: board, epicId: epic, mode: 'brainstorm' }),
    charge: null
  })

  const query = { groupBy: 'resolved_model' as const }
  const ticket = db.getAnalytics('ticket', task, query)
  const chat = db.getAnalytics('chat', task, query)
  const boardResult = db.getAnalytics('board', board, query)

  expect(ticket.totals.tokens.input).toBe(175) // ticket chat 150 + PR review 25
  expect(chat.totals.tokens.input).toBe(150) // ticket chat only
  expect(boardResult.totals.tokens.input).toBe(182) // chat + epic session + PR review

  const ticketModels = ticket.groups.filter((group) => group.groupBy === 'resolved_model')
  expect(ticketModels.map((group) => [group.resolvedModel, group.totals.tokens.input])).toEqual([
    ['claude-opus-4-5', 125],
    ['claude-sonnet-4-5', 50]
  ])
  expect(sumRollups(ticketModels.map((group) => group.totals)).tokens.input).toBe(ticket.totals.tokens.input)

  const chatModels = chat.groups.filter((group) => group.groupBy === 'resolved_model')
  expect(chatModels.map((group) => [group.resolvedModel, group.totals.tokens.input])).toEqual([
    ['claude-opus-4-5', 100],
    ['claude-sonnet-4-5', 50]
  ])
  expect(sumRollups(chatModels.map((group) => group.totals)).tokens.input).toBe(chat.totals.tokens.input)

  expect(ticket.activity.find((activity) => activity.kind === 'ticket_chat')?.tokens.input).toBe(150)
  expect(ticket.activity.find((activity) => activity.kind === 'pr_review')?.tokens.input).toBe(25)
  expect(chat.activity.find((activity) => activity.kind === 'pr_review')?.tokens.input).toBe(0)
  expect(
    (chat.activity.find((activity) => activity.kind === 'ticket_chat')?.tokens.input ?? 0)
    + (chat.activity.find((activity) => activity.kind === 'pr_review')?.tokens.input ?? 0)
  ).toBe(chat.totals.tokens.input)
  expect(ticket.totals.tokens.input).toBe(chat.totals.tokens.input + (ticket.activity.find((activity) => activity.kind === 'pr_review')?.tokens.input ?? 0))

  expect(
    (boardResult.activity.find((activity) => activity.kind === 'ticket_chat')?.tokens.input ?? 0)
    + (boardResult.activity.find((activity) => activity.kind === 'epic_session')?.tokens.input ?? 0)
    + (boardResult.activity.find((activity) => activity.kind === 'pr_review')?.tokens.input ?? 0)
  ).toBe(boardResult.totals.tokens.input)
  expect(ticket.totals.tokens.input + (boardResult.activity.find((activity) => activity.kind === 'epic_session')?.tokens.input ?? 0))
    .toBe(boardResult.totals.tokens.input)
})

test('a resumed chat summary counts only each increment, never the cumulative baseline twice', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('resume', '/repo', 'main', 'claude')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 'resumed chat')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')

  const add = (eventId: string, attempt: number, input: number, output: number, charge: number, at: string) =>
    db.recordUsageObservation(usageObservation({
      identity: { eventId, sessionId: 'resumed-chat', runId: null, attempt },
      attribution: buildTicketChatAttribution({ boardId: board, taskId: task, trigger: 'follow_up' }),
      model: { provider: 'anthropic', requestedModel: 'sonnet', resolvedModel: 'claude-sonnet-4-5' },
      tokens: usageTokens({ input, output }),
      semantics: 'cumulative',
      charge: { amount: charge, currency: 'USD', source: 'harness' },
      billingBasis: 'subscription',
      timestamps: observedAt(at)
    }))

  const first = add('resume-1', 1, 100, 20, 0.02, '2026-01-01T10:01:00.000Z')
  const resumed = add('resume-2', 2, 180, 50, 0.05, '2026-01-01T10:06:00.000Z')
  expect(first.countedTokens).toEqual(usageTokens({ input: 100, output: 20 }))
  expect(resumed.countedTokens).toEqual(usageTokens({ input: 80, output: 30 }))

  const chat = db.getAnalytics('chat', task, { groupBy: 'resolved_model' })
  expect(chat.totals.observations).toBe(2)
  expect(chat.totals.tokens.input).toBe(180) // 100 + the 80 increment, not 100 + 180
  expect(chat.totals.tokens.output).toBe(50)
  expect(chat.totals.reportedCharges).toEqual([{ currency: 'USD', amount: 0.05 }])
  expect(chat.groups.filter((group) => group.groupBy === 'resolved_model').map((group) => group.totals.tokens.input))
    .toEqual([180])
  expect(db.getAnalytics('ticket', task, { groupBy: 'resolved_model' }).totals.tokens.input).toBe(180)
})

test('chat summaries keep unpriced and partial pricing visible and exclude pre-collection chats', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('pricing', '/repo', 'main', 'claude')
  const [backlog] = db.getBoard(board).columns
  const task = db.createTask(board, backlog.id, 'priced chat')
  db.startUsageCollection('2026-01-02T00:00:00.000Z')

  const add = (eventId: string, at: string, overrides: Partial<UsageObservation>) =>
    db.recordUsageObservation(usageObservation({
      identity: { eventId, sessionId: `session-${eventId}`, runId: null, attempt: 1 },
      attribution: buildTicketChatAttribution({ boardId: board, taskId: task, trigger: 'column_trigger' }),
      semantics: 'incremental',
      billingBasis: 'subscription',
      ...overrides,
      timestamps: observedAt(at, null)
    }))

  add('unpriced', '2026-01-02T01:00:00.000Z', {
    model: { provider: 'anthropic', requestedModel: 'haiku', resolvedModel: 'claude-haiku-5-5' },
    tokens: usageTokens({ input: 10, output: 5 }),
    charge: { amount: 0.01, currency: 'USD', source: 'harness' }
  })
  add('partial', '2026-01-02T02:00:00.000Z', {
    model: { provider: 'anthropic', requestedModel: 'sonnet', resolvedModel: 'claude-sonnet-4-5' },
    tokens: usageTokens({ input: 100 }), // output/cache/reasoning are absent, so the estimate is partial
    charge: { amount: 0.02, currency: 'USD', source: 'harness' }
  })
  add('pre-collection', '2026-01-01T23:00:00.000Z', {
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: usageTokens({ input: 900, output: 100 }),
    charge: { amount: 9, currency: 'USD', source: 'harness' }
  })

  const chat = db.getAnalytics('chat', task, { groupBy: 'resolved_model' })
  expect(chat.totals.observations).toBe(3) // includes the pre-collection row in its total observation count
  expect(chat.totals.collectedObservations).toBe(2)
  expect(chat.totals.preCollectionObservations).toBe(1)
  expect(chat.totals.tokens.input).toBe(110) // pre-collection tokens are context only
  expect(chat.totals.reportedCharges).toEqual([{ currency: 'USD', amount: 0.03 }])
  expect(chat.totals.costCoverage).toEqual({ priced: 0, partial: 1, unpriced: 1 })

  expect(chat.preCollection).toMatchObject({
    observations: 1,
    reportedTokens: { input: 900, output: 100 },
    reportedCharges: [{ currency: 'USD', amount: 9 }]
  })

  const model = (resolvedModel: string) => chat.groups.find(
    (group) => group.groupBy === 'resolved_model' && group.resolvedModel === resolvedModel
  )!
  expect(model('claude-haiku-5-5').totals).toMatchObject({
    tokens: { input: 10, output: 5 },
    reportedCharges: [{ currency: 'USD', amount: 0.01 }],
    estimates: [],
    costCoverage: { unpriced: 1 }
  })
  expect(model('claude-sonnet-4-5').totals.costCoverage).toEqual({ priced: 0, partial: 1, unpriced: 0 })
  expect(model('claude-sonnet-4-5').totals.estimates).toHaveLength(1)
  expect(model('claude-opus-4-5').totals).toMatchObject({
    observations: 1,
    preCollectionObservations: 1,
    collectedObservations: 0,
    tokens: { input: 0, output: 0 }
  })
  expect(chat.totals).toEqual(sumRollups(chat.activity))
})

test('analytics uses the refreshed catalog without changing stored usage', () => {
  let catalog: import('../shared/pricing').PricingCatalog = { rateCards: [] }
  const db = createDb(':memory:', () => catalog)
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  db.recordUsageObservation(usageObservation({
    model: { provider: 'openai', requestedModel: null, resolvedModel: 'test-model' },
    tokens: usageTokens({ input: 1_000_000, output: 0 }), semantics: 'incremental', charge: null,
    billingBasis: 'subscription'
  }))
  expect(db.getAnalytics('global', null).totals.costCoverage.unpriced).toBe(1)
  catalog = { rateCards: [{ provider: 'openai', model: 'test-model', aliases: [], effectiveFrom: '2026-01-01T10:00:00.000Z', effectiveTo: null, rates: { input: 2, output: 8 }, source: 'test' }] }
  expect(db.getAnalytics('global', null).totals.estimates).toEqual([{ amount: 2, currency: 'USD' }])
  expect(db.listUsageObservations()[0].charge).toBeNull()
  db.close()
})


test('records configured billing basis for new observations without reclassifying history', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  const base = usageObservation({ billingBasis: 'unknown', model: { provider: 'openai', requestedModel: null, resolvedModel: 'example' }, semantics: 'incremental' })
  db.recordUsageObservation(base)
  db.saveSettings({ billingModes: { openai: 'subscription', 'harness-claude': 'metered' } })
  db.recordUsageObservation({ ...base, identity: { ...base.identity, eventId: 'second' } })
  db.recordUsageObservation({ ...base, identity: { ...base.identity, eventId: 'third' }, model: { ...base.model, provider: null } })
  expect(db.listUsageObservations().map((entry) => entry.billingBasis)).toEqual(['unknown', 'subscription', 'metered'])
  db.close()
})

test('verified OpenRouter charges are attributed only once to a matching collected generation', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  const usage = usageObservation({
    identity: { eventId: 'pi:gen-test123', sessionId: 's-1', runId: 42, attempt: 1 },
    model: { provider: 'openrouter', requestedModel: null, resolvedModel: 'provider/model' },
    semantics: 'incremental', billingBasis: 'metered', charge: null
  })
  const first = db.recordUsageObservation(usage).observation
  const replay = db.recordUsageObservation({ ...usage, identity: { ...usage.identity, sessionId: 's-2' } }).observation
  expect(() => db.saveVerifiedOpenRouterCharge(first.id, 'gen-wrong', 1)).toThrow(/does not match/)
  expect(db.saveVerifiedOpenRouterCharge(first.id, 'gen-test123', 0.125)).toBe(true)
  expect(db.saveVerifiedOpenRouterCharge(replay.id, 'gen-test123', 0.125)).toBe(false)
  const result = db.getAnalytics('global', null, { groupBy: 'run' })
  expect(result.totals.verifiedCharges).toEqual([{ currency: 'USD', amount: 0.125 }])
  expect(result.totals.verifiedChargeCount).toBe(1)
  expect(result.groups[0].totals.verifiedCharges).toEqual(result.totals.verifiedCharges)
  expect(db.listUsageObservations()[0].charge).toBeNull()
  db.close()
})

test('Google usage has a separate API-rate estimate without treating it as an actual charge', () => {
  const catalog: import('../shared/pricing').PricingCatalog = { rateCards: [{ provider: 'google', model: 'test-model', aliases: [], effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, rates: { input: 2, output: 8 }, source: 'test' }] }
  const db = createDb(':memory:', () => catalog)
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  const base = usageObservation({ model: { provider: 'google', requestedModel: null, resolvedModel: 'test-model' }, tokens: usageTokens({ input: 1_000_000, output: 0 }), semantics: 'incremental', billingBasis: 'metered', charge: null })
  db.recordUsageObservation(base)
  const total = db.getAnalytics('global', null).totals
  expect(total.googleApiEstimates).toEqual([{ amount: 2, currency: 'USD' }])
  expect(total.estimates).toEqual([])
  expect(total.verifiedCharges).toEqual([])
  db.recordUsageObservation({ ...base, identity: { ...base.identity, eventId: 'subscription' }, billingBasis: 'subscription' })
  const both = db.getAnalytics('global', null).totals
  expect(both.googleApiEstimates).toEqual([{ amount: 2, currency: 'USD' }])
  expect(both.estimates).toEqual([{ amount: 2, currency: 'USD' }])
  db.close()
})

test('Pi-reported costs stay visible separately without being double counted as verified charges', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  db.recordUsageObservation(usageObservation({ harness: { id: 'pi', version: null }, semantics: 'incremental', charge: { amount: 0.25, currency: 'USD', source: 'harness' } }))
  const totals = db.getAnalytics('global', null).totals
  expect(totals.piReportedCosts).toEqual([{ currency: 'USD', amount: 0.25 }])
  expect(totals.reportedCharges).toEqual(totals.piReportedCosts)
  expect(totals.verifiedCharges).toEqual([])
  db.close()
})

test('overview lists running and queued cards across boards with board, column, task and session history', () => {
  const db = createDb(':memory:')
  const alpha = db.createBoard('alpha', '/a', 'main', 'h')
  const beta = db.createBoard('beta', '/b', 'main', 'h')
  const alphaPlan = db.getBoard(alpha).columns[1]
  const betaBacklog = db.getBoard(beta).columns[0]
  const running = db.createTask(alpha, alphaPlan.id, 'running card')
  const queued = db.createTask(beta, betaBacklog.id, 'queued card')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  const run = db.createRun({ task_id: running, column_id: alphaPlan.id, harness: 'h', model: 'm' })
  db.setRunSession(run, 'sess-1')
  db.enqueue(queued, false)

  const items = db.overview().items
  expect(items.map((i) => [i.kind, i.id])).toEqual([['task', running], ['task', queued]]) // by board, then task id
  expect(items[0]).toMatchObject({
    kind: 'task', id: running, title: 'running card', board: { id: alpha }, section: 'running',
    column: { id: alphaPlan.id }, attention: null, detail: null,
    status: 'running', live: true, task: { id: running, column_id: alphaPlan.id, status: 'running' }
  })
  if (items[0].kind !== 'task') throw new Error('expected a task item')
  expect(items[0].runs).toMatchObject([{ id: run, task_id: running, column_id: alphaPlan.id, session_id: 'sess-1' }])
  expect(items[1]).toMatchObject({
    kind: 'task', id: queued, title: 'queued card', board: { id: beta }, section: 'running',
    column: { id: betaBacklog.id }, status: 'queued', live: false,
    task: { id: queued, column_id: betaBacklog.id, status: 'queued' }
  })
  if (items[1].kind !== 'task') throw new Error('expected a task item')
  expect(items[1].runs).toEqual([])
})

test('overview lists an attention card once, not again as an active candidate', () => {
  const db = createDb(':memory:')
  const a = db.createBoard('alpha', '/a', 'main', 'h')
  const b = db.createBoard('beta', '/b', 'main', 'h')
  const [colA] = db.getBoard(a).columns
  const [colB] = db.getBoard(b).columns
  const asking = db.createTask(a, colA.id, 'asking while running')
  db.enqueue(asking, false)
  db.setStatus(asking, 'running')
  db.setTaskState(asking, { attention: 'question' })
  const queued = db.createTask(b, colB.id, 'queued card')
  db.enqueue(queued, false)

  const items = db.overview().items
  expect(items.map((i) => [i.id, i.section])).toEqual([[asking, 'needs'], [queued, 'running']]) // attention first, one section each
  expect(items.filter((i) => i.id === asking)).toHaveLength(1)
  expect(items[0]).toMatchObject({ kind: 'task', id: asking, status: 'running', attention: 'question', task: { attention: 'question' } })
})

test('overview reports epic done/total (archived work included) and leaves status to deriveEpicStatus', () => {
  const { db, id, cols } = setup()
  const doneCol = cols.find((c) => c.is_done)!
  const epic = db.createEpic(id, 'Auth', '', '#000000')
  const finished = db.createTask(id, doneCol.id, 'finished')
  const archived = db.createTask(id, doneCol.id, 'archived')
  const todo = db.createTask(id, cols[0].id, 'todo')
  for (const t of [finished, archived, todo]) db.updateTask(t, { epic_id: epic })
  db.archiveDone(doneCol.id) // archived cards stay in the epic's progress
  const allDone = db.createEpic(id, 'All done', '', '#000000')
  const only = db.createTask(id, doneCol.id, 'only')
  db.updateTask(only, { epic_id: allDone })
  db.setEpicState(epic, { attention: 'done' })
  db.setEpicState(allDone, { attention: 'done' })

  const response = db.overview()
  const data = response.boards.find((b) => b.board.id === id)!
  const item = (epicId: number) => {
    const found = response.items.find((i) => i.kind === 'epic' && i.id === epicId)
    if (!found || found.kind !== 'epic') throw new Error('expected an epic item')
    return found
  }
  const progress = item(epic)
  expect(progress).toMatchObject({
    title: 'Auth', section: 'finished', column: null, attention: 'done', detail: null, done: 2, total: 3, live: false,
    breakdown: { running: false, error: null, question: null }
  })
  expect(deriveEpicStatus(epic, data.columns, data.tasks)).toBe(progress.status)
  expect(progress.status).toBe('in_progress')
  const complete = item(allDone)
  expect(complete).toMatchObject({ done: 1, total: 1, status: 'done' })
  expect(deriveEpicStatus(allDone, data.columns, data.tasks)).toBe(complete.status)
})

test('overview keeps inbox attention ordering, excludes archived attention cards, then appends active cards', () => {
  const db = createDb(':memory:')
  const a = db.createBoard('alpha', '/a', 'main', 'h')
  const b = db.createBoard('beta', '/b', 'main', 'h')
  const [colA] = db.getBoard(a).columns
  const [colB] = db.getBoard(b).columns
  const doneCol = db.getBoard(a).columns.find((c) => c.is_done)!
  const askA = db.createTask(a, colA.id, 'asking alpha')
  const askB = db.createTask(b, colB.id, 'asking beta')
  const fail = db.createTask(a, colA.id, 'failed')
  const archived = db.createTask(a, doneCol.id, 'archived attention')
  db.setTaskState(askA, { attention: 'question' })
  db.setTaskState(askB, { attention: 'question' })
  db.setTaskState(fail, { attention: 'failed' })
  db.setTaskState(archived, { attention: 'done' })
  const running = db.createTask(b, colB.id, 'running')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  expect(db.archiveDone(doneCol.id)).toBe(1)

  const items = db.overview().items
  expect(items.map((i) => [i.kind, i.title, i.section])).toEqual([
    ['task', 'asking alpha', 'needs'], // questions first, by board id across boards
    ['task', 'asking beta', 'needs'],
    ['task', 'failed', 'failed'], // then failures
    ['task', 'running', 'running'] // then running/active candidates
  ])
  expect(items.some((i) => i.id === archived)).toBe(false)
})

test('overview task items include run history and the pending question Composer needs', () => {
  const { db, id, cols } = setup()
  const paused = db.createTask(id, cols[1].id, 'paused')
  db.enqueue(paused, false)
  db.setStatus(paused, 'running')
  db.setStatus(paused, 'waiting')
  const run = db.createRun({ task_id: paused, column_id: cols[1].id, harness: 'h', model: 'm' })
  db.setRunSession(run, 'sess-1')
  db.setRunQuestion(run, 'Which color?')
  db.setTaskState(paused, { attention: 'question' })

  const found = db.overview().items.find((i) => i.kind === 'task' && i.id === paused)
  if (!found || found.kind !== 'task') throw new Error('expected a task item')
  expect(found).toMatchObject({ status: 'waiting', live: true, section: 'needs', attention: 'question', detail: 'Which color?' })
  expect(found.runs).toMatchObject([{ id: run, session_id: 'sess-1', question: 'Which color?', ended_at: null }])
})

/** The in-memory breakdown state the API hands the DB: only a running or paused epic surfaces from it. */
const breakdown = (o: Partial<Breakdown> = {}): Breakdown =>
  ({ running: false, events: [], error: null, question: null, ...o })

test('overview lists a paused epic once, in needs, and never under Active epics', () => {
  const { db, id, cols } = setup()
  const paused = db.createEpic(id, 'Paused epic', '', '#000000')
  const live = db.createEpic(id, 'Live epic', '', '#000000')
  db.updateTask(db.createTask(id, cols[2].id, 'building'), { epic_id: paused })
  db.setEpicState(paused, { attention: 'question' })

  const state: Record<number, Breakdown> = { [paused]: breakdown({ question: 'Which scope?' }), [live]: breakdown({ running: true }) }
  const items = db.overview((epicId) => state[epicId] ?? breakdown()).items

  expect(items.map((i) => [i.kind, i.id, i.section])).toEqual([['epic', paused, 'needs'], ['epic', live, 'active']])
  expect(items.filter((i) => i.id === paused && i.kind === 'epic')).toHaveLength(1)
  expect(items[0]).toMatchObject({ attention: 'question', live: true, section: 'needs', status: 'in_progress' })
})

test('overview keeps in-progress and live-only epics as active, and drops idle epics entirely', () => {
  const { db, id, cols } = setup()
  const inProgress = db.createEpic(id, 'In progress', '', '#000000')
  const liveOnly = db.createEpic(id, 'Live only', '', '#000000')
  const pausedQuiet = db.createEpic(id, 'Paused but unseen question', '', '#000000')
  const created = db.createEpic(id, 'Created', '', '#000000')
  const ready = db.createEpic(id, 'Ready', '', '#000000')
  const finished = db.createEpic(id, 'Finished', '', '#000000')
  const doneCol = cols.find((c) => c.is_done === 1)!
  db.updateTask(db.createTask(id, cols[2].id, 'building'), { epic_id: inProgress })
  db.updateTask(db.createTask(id, cols[0].id, 'todo'), { epic_id: ready })
  db.updateTask(db.createTask(id, doneCol.id, 'shipped'), { epic_id: finished })

  // A live session (running, or paused on a question the user has already seen) is enough on its own: no cards needed.
  const state: Record<number, Breakdown> = {
    [liveOnly]: breakdown({ running: true }),
    [pausedQuiet]: breakdown({ question: 'Which scope?' })
  }
  const items = db.overview((epicId) => state[epicId] ?? breakdown()).items

  expect(items.map((i) => [i.id, i.section, i.kind === 'epic' ? i.status : null, i.live])).toEqual([
    [inProgress, 'active', 'in_progress', false],
    [liveOnly, 'active', 'created', true],
    [pausedQuiet, 'active', 'created', true]
  ])
  for (const absent of [created, ready, finished]) expect(items.some((i) => i.id === absent)).toBe(false)
})

test('overview gives attention priority over running: a running card keeps only its attention section', () => {
  const { db, id, cols } = setup()
  const card = (attention: Attention, status: 'running' | 'queued' = 'running') => {
    const t = db.createTask(id, cols[1].id, `card ${attention}`)
    db.enqueue(t, false)
    if (status === 'running') db.setStatus(t, 'running')
    db.setTaskState(t, { attention })
    return t
  }
  const question = card('question')
  const failed = card('failed')
  const done = card('done')
  const queued = card('question', 'queued')

  const items = db.overview().items
  expect(items.map((i) => [i.id, i.section])).toEqual([
    [question, 'needs'],
    [queued, 'needs'],
    [failed, 'failed'],
    [done, 'finished']
  ])
  // Nothing was listed twice: the running cards are not repeated under Running.
  expect(items.filter((i) => i.section === 'running')).toHaveLength(0)
  expect(new Set(items.map((i) => `${i.kind}:${i.id}`)).size).toBe(items.length)
})

test('overview lists every item exactly once, in section order, then by board and id', () => {
  const db = createDb(':memory:')
  const alpha = db.createBoard('alpha', '/a', 'main', 'h')
  const beta = db.createBoard('beta', '/b', 'main', 'h')
  const [alphaCol] = db.getBoard(alpha).columns
  const [betaCol] = db.getBoard(beta).columns
  const ask = db.createTask(alpha, alphaCol.id, 'asks')
  db.setTaskState(ask, { attention: 'question' })
  const fail = db.createTask(beta, betaCol.id, 'fails')
  db.setTaskState(fail, { attention: 'failed' })
  const done = db.createTask(alpha, alphaCol.id, 'done')
  db.setTaskState(done, { attention: 'done' })
  const running = db.createTask(beta, betaCol.id, 'running')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  const epic = db.createEpic(alpha, 'epic', '', '#000000')
  db.updateTask(db.createTask(alpha, db.getBoard(alpha).columns[2].id, 'building'), { epic_id: epic })

  const items = db.overview().items
  expect(items.map((i) => [i.kind, i.id, i.section])).toEqual([
    ['task', ask, 'needs'],
    ['task', fail, 'failed'],
    ['task', done, 'finished'],
    ['task', running, 'running'],
    ['epic', epic, 'active']
  ])
  const keys = items.map((i) => `${i.kind}:${i.id}`)
  expect(new Set(keys).size).toBe(keys.length)
})

const verificationCheck = (id: string, patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id, name: id, cmd: 'npm', args: ['test'], cwd: '/repo', env: {}, required: true, preflight: false, timeoutSeconds: 60, ...patch
})

const fileDb = () => join(mkdtempSync(join(tmpdir(), 'baton-verification-')), 'db.sqlite')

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

test('recover closes an interrupted verification run as not_run while keeping its evidence', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'task')
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'abc123', cmd: 'npm', args: ['test'], cwd: '/repo/wt',
    worktree_dirty: 0, outcome: 'environment_blocked', exit_code: 2, ended_at: null, output_ref: 'out-9'
  })
  db.close()

  db = createDb(file)
  expect(db.listVerificationRuns(boardId)[0]).toMatchObject({ id: runId, ended_at: null, outcome: 'environment_blocked' })
  db.recover()
  expect(db.listVerificationRuns(boardId)[0]).toMatchObject({
    id: runId, commit_sha: 'abc123', cmd: 'npm', args: ['test'], cwd: '/repo/wt', worktree_dirty: 0,
    outcome: 'not_run', exit_code: null, output_ref: 'out-9'
  })
  expect(db.listVerificationRuns(boardId)[0].ended_at).not.toBeNull()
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

test('deleting a board cascades its verification runs, outputs and overrides', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'task')
  db.saveVerificationOutput({ output_ref: 'out', board_id: boardId, content: 'log' })
  db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'unit', commit_sha: 'abc', cmd: 'npm', args: [], cwd: '/repo',
    worktree_dirty: 0, outcome: 'passed', exit_code: 0, ended_at: '2024-01-01 10:00:00', output_ref: 'out'
  })
  db.saveVerificationOverride({ board_id: boardId, check_id: 'unit', actor: 'a', reason: 'r', commit_sha: 'abc' })
  db.deleteBoard(boardId)
  expect(db.listVerificationRuns(boardId)).toEqual([])
  expect(db.listVerificationOutputs(boardId)).toEqual([])
  expect(db.listVerificationOverrides(boardId)).toEqual([])
  expect(db.getVerificationOutput('out')).toBeUndefined()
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

test('column verification is mutually exclusive with an agent trigger and finish_on_enter, and switches atomically', () => {
  const { db, id, cols } = setup()
  const [, plan, build, review, done] = cols
  db.updateColumn(build.id, { trigger: null, verify: { onSuccess: review.id, onFailure: done.id } })
  expect(db.getColumn(build.id)).toMatchObject({ trigger: null, verify: { onSuccess: review.id, onFailure: done.id } })
  expect(() => db.updateColumn(build.id, { trigger: plan.trigger })).toThrow(/both run an agent/)
  expect(() => db.updateColumn(build.id, { finish_on_enter: 1 })).toThrow(/finish cards/)
  expect(() => db.updateColumn(build.id, { verify: { onSuccess: 999, onFailure: null } })).toThrow(/not a column/)
  // Switching back in one patch is allowed.
  db.updateColumn(build.id, { trigger: plan.trigger, verify: null })
  expect(db.getColumn(build.id)).toMatchObject({ trigger: plan.trigger, verify: null })
})

test('deleting a column clears only dangling verification routes', () => {
  const { db, id, cols } = setup()
  const [, plan, build, review, done] = cols
  const verify = db.addColumn(id, 'Verify')
  db.updateColumn(verify, { verify: { onSuccess: review.id, onFailure: done.id } })
  db.deleteColumn(review.id)
  expect(db.getColumn(verify)!.verify).toEqual({ onSuccess: null, onFailure: done.id })
  expect(db.getColumn(plan.id)!.trigger).not.toBeNull()
  expect(db.getColumn(build.id)!.trigger).not.toBeNull()
})

test('verification columns are runnable stages for advancing, nextTriggerColumn and draft parking', () => {
  const { db, id, cols } = setup()
  const [backlog, plan, build] = cols
  const verify = db.addColumn(id, 'Verify')
  db.moveColumn(verify, 1) // Backlog, Verify, Plan, Build, Review, Done, Ad-hoc
  db.updateColumn(verify, { verify: { onSuccess: build.id, onFailure: null } })

  // Verification is a runnable stage; Plan comes after it here, but from Backlog the first runnable is Verify
  // only when no trigger precedes it. Make Plan non-runnable to isolate the verification column.
  db.updateColumn(plan.id, { trigger: null })
  expect(db.nextTriggerColumn(id, backlog.position)?.id).toBe(verify)

  const parked = db.createTask(id, backlog.id, 'parked')
  db.setTaskState(parked, { auto_start: 1 })
  const inVerify = db.createTask(id, verify, 'in verify')
  db.setTaskState(inVerify, { auto_start: 1 })
  expect(db.readyToAdvance()).toEqual([parked])

  // A leading verification column is never the draft's parking area.
  db.moveColumn(verify, 0)
  const [draftTask] = db.createTasksFromDraft(db.createEpic(id, 'E', '', '#000'), [{ title: 'one', description: '', blockedBy: [] }])
  expect(db.getTask(draftTask).column_id).toBe(backlog.id)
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

test('attachments persist on tasks and epics, attachment_count excludes staged/message, and queued attachmentIds survive', () => {
  const { db, id, cols } = setup()
  const taskId = db.createTask(id, cols[0].id, 'T')
  const epicId = db.createEpic(id, 'E', 'd', '#000000')

  const a1 = db.addAttachment({ task_id: taskId, epic_id: null, scope: 'task', name: 'shot.png', mime_type: 'image/png', size: 120, storage_key: 'tasks/1/a.png' })
  const a2 = db.addAttachment({ task_id: taskId, epic_id: null, scope: 'staged', name: 'msg.pdf', mime_type: 'application/pdf', size: 340, storage_key: 'tasks/1/b.pdf' })
  const a3 = db.addAttachment({ task_id: null, epic_id: epicId, scope: 'epic', name: 'spec.md', mime_type: 'text/markdown', size: 80, storage_key: 'epics/1/c.md' })

  expect(db.getTask(taskId).attachment_count).toBe(1) // only scope = 'task'
  expect(db.listTaskAttachments(taskId).map((x) => x.id)).toEqual([a1.id])
  expect(db.listEpicAttachments(epicId).map((x) => x.id)).toEqual([a3.id])

  db.enqueue(taskId, true, 'reply', [a2.id])
  expect(db.queued()).toEqual([{ taskId, resume: true, message: 'reply', attachmentIds: [a2.id] }])

  db.deleteTask(taskId)
  expect(db.getAttachment(a1.id)).toBeUndefined()
  expect(db.getAttachment(a2.id)).toBeUndefined()
  db.deleteEpic(epicId)
  expect(db.getAttachment(a3.id)).toBeUndefined()
})

test('blocked state, blocker snapshot, evidence and bounce counter persist; recover leaves it paused', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'blocked card')
  db.enqueue(taskId, false)
  db.setStatus(taskId, 'running')
  db.setStatus(taskId, 'blocked')
  const outputRef = 'verify-blocked-output'
  db.saveVerificationOutput({ output_ref: outputRef, board_id: boardId, content: '--- stderr ---\nconnection refused\n' })
  const runId = db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: 'docker', commit_sha: 'rev-1', cmd: 'docker', args: ['info'], cwd: '/repo/wt',
    worktree_dirty: 0, outcome: 'environment_blocked', exit_code: 7,
    started_at: '2024-01-01 10:00:00', ended_at: '2024-01-01 10:00:01', output_ref: outputRef
  })
  const blocker = {
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'rev-1', exit_code: 7,
    verification_run_id: runId, output_ref: outputRef, evidence: 'connection refused',
    suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 2, notified: true
  }
  db.setTaskState(taskId, { attention: 'blocked', failure_bounces: 2, blocker })
  expect(db.overview().items).toEqual([expect.objectContaining({ id: taskId, section: 'needs', detail: expect.stringContaining('Docker') })])
  db.close()

  db = createDb(file)
  db.recover()
  expect(db.getTask(taskId)).toMatchObject({ status: 'blocked', attention: 'blocked', failure_bounces: 2, blocker })
  expect(db.queued()).toEqual([])
  expect(db.listTaskVerificationRuns(taskId)[0]).toMatchObject({
    id: runId, check_id: 'docker', outcome: 'environment_blocked', output_ref: outputRef
  })
  expect(db.getVerificationOutput(outputRef)?.content).toContain('connection refused')
  db.close()
})

test('recover restores a running Resume preflight to blocked, never failed', () => {
  const file = fileDb()
  let db = createDb(file)
  const boardId = db.createBoard('b', '/repo', 'main', 'h')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'resume interrupted')
  const blocker = {
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'rev-1', exit_code: 7,
    verification_run_id: null, output_ref: null, evidence: 'connection refused',
    suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 1, notified: true
  }
  db.enqueue(taskId, true)
  db.setStatus(taskId, 'running')
  db.setTaskState(taskId, { blocker, failure_bounces: 2 })
  db.close()

  db = createDb(file)
  db.recover()
  expect(db.getTask(taskId)).toMatchObject({ status: 'blocked', attention: 'blocked', failure_bounces: 2, blocker })
  db.close()
})

test('enqueue preserves a blocker snapshot; clearing it is explicit', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[0].id, 't')
  const blocker = {
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'rev', exit_code: 7,
    verification_run_id: null, output_ref: null, evidence: 'refused', suggested_action: 'Resume.',
    detected_at: '2024-01-01T00:00:00Z', occurrence_count: 1, notified: true
  }
  db.enqueue(task, false)
  db.setStatus(task, 'running')
  db.setStatus(task, 'blocked')
  db.setTaskState(task, { attention: 'blocked', blocker })
  db.enqueue(task, true)
  expect(db.getTask(task)).toMatchObject({ status: 'queued', blocker })
  db.setTaskState(task, { blocker: null, attention: null })
  expect(db.getTask(task).blocker).toBeNull()
})

// --- workflows (lanes) ---

test('a new board has shared Backlog/Done and one default workflow owning the other stages', () => {
  const { db, id, cols } = setup()
  const board = db.getBoard(id)
  expect(board.workflows).toHaveLength(1)
  const [workflow] = board.workflows!
  expect(workflow).toMatchObject({ board_id: id, name: 'Default', entry_column_id: cols[1].id })
  expect(cols[0]).toMatchObject({ shared_role: 'backlog', workflow_id: null })
  expect(cols[4]).toMatchObject({ shared_role: 'done', workflow_id: null })
  expect(cols[3].review_role).toBe('review')
  for (const c of [cols[1], cols[2], cols[3], cols[5]]) expect(c.workflow_id).toBe(workflow.id)
  expect(db.getDefaultWorkflow(id)?.id).toBe(workflow.id)
  expect(db.workflowEntryColumn(workflow.id)?.name).toBe('Plan')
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

test('workflow names, ownership and shared columns are validated', () => {
  const { db, id, cols } = setup()
  expect(() => db.createWorkflow(id, '  ', 'Start')).toThrow(/name/)
  expect(() => db.createWorkflow(id, 'default', 'Start')).toThrow(/already exists/)
  const other = db.createBoard('o', '/r2', 'main', 'h')
  const quick = db.createWorkflow(id, 'Quick fix', 'Quick Build')
  expect(quick.board_id).toBe(id)
  expect(db.getBoard(id).columns.find((c) => c.id === quick.entry_column_id)).toMatchObject({ workflow_id: quick.id, shared_role: null })
  expect(() => db.updateWorkflow(quick.id, { entry_column_id: cols[0].id })).toThrow(/belong/)
  expect(() => db.updateWorkflow(quick.id, { entry_column_id: db.getBoard(other).columns[1].id })).toThrow(/not on this board/)
  expect(() => db.deleteWorkflow(quick.id)).toThrow(/columns first/)
  expect(() => db.deleteColumn(cols[0].id)).toThrow(/shared/)
  expect(() => db.deleteColumn(cols[4].id)).toThrow(/shared/)
})

test('routes may stay in a lane or reach shared columns, but never jump into another lane', () => {
  const { db, id, cols } = setup()
  const quick = db.createWorkflow(id, 'Quick fix', 'Quick Build')
  const verify = db.addColumn(id, 'Quick Verify', quick.id)
  const [, plan, build] = cols
  expect(() => db.updateColumn(plan.id, { trigger: { ...plan.trigger!, onSuccess: quick.entry_column_id } })).toThrow(/another workflow/)
  db.updateColumn(quick.entry_column_id, { trigger: { harness: 'h', model: '', permission: 'read', prompt: 'go', onSuccess: verify, onFailure: cols[4].id } })
  expect(db.getColumn(quick.entry_column_id)!.trigger).toMatchObject({ onSuccess: verify, onFailure: cols[4].id })
  expect(() => db.updateColumn(quick.entry_column_id, { trigger: { ...db.getColumn(quick.entry_column_id)!.trigger!, onSuccess: build.id } })).toThrow(/another workflow/)
})

test('moving a card from shared Backlog into a lane assigns that workflow; moving to Done preserves it', () => {
  const { db, id, cols } = setup()
  const quick = db.createWorkflow(id, 'Quick fix', 'Quick Build')
  const task = db.createTask(id, cols[0].id, 'quick card')
  expect(db.getTask(task).workflow_id).toBe(db.getDefaultWorkflow(id)!.id)
  db.moveTask(task, quick.entry_column_id, 0)
  expect(db.getTask(task)).toMatchObject({ column_id: quick.entry_column_id, workflow_id: quick.id })
  db.moveTask(task, cols[4].id, 0)
  expect(db.getTask(task)).toMatchObject({ column_id: cols[4].id, workflow_id: quick.id })
  expect(db.workflowEntryColumn(quick.id)?.id).toBe(quick.entry_column_id)
  db.updateColumn(quick.entry_column_id, { trigger: { harness: 'h', model: '', permission: 'read', prompt: 'go', onSuccess: null, onFailure: null } })
  expect(db.nextTriggerColumn(id, cols[0].position, quick.id)?.id).toBe(quick.entry_column_id)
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

test('task numbers are per board, start at 1 and never reuse a deleted number', () => {
  const db = createDb(':memory:')
  const alpha = db.createBoard('alpha', '/r', 'main', 'h'), beta = db.createBoard('beta', '/r', 'main', 'h')
  const a = db.getBoard(alpha).columns[0], b = db.getBoard(beta).columns[0]
  const a1 = db.createTask(alpha, a.id, 'a1'), a2 = db.createTask(alpha, a.id, 'a2'), a3 = db.createTask(alpha, a.id, 'a3')
  const b1 = db.createTask(beta, b.id, 'b1'), b2 = db.createTask(beta, b.id, 'b2'), b3 = db.createTask(beta, b.id, 'b3')
  expect([a1, a2, a3].map((id) => db.getTask(id).number)).toEqual([1, 2, 3])
  expect([b1, b2, b3].map((id) => db.getTask(id).number)).toEqual([1, 2, 3])
  db.deleteTask(a3)
  expect(db.createTask(alpha, a.id, 'a4')).toBeGreaterThan(0)
  expect(db.getBoard(alpha).tasks.filter((t) => t.board_id === alpha).map((t) => t.number).sort()).toEqual([1, 2, 4])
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
  expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(51)
  upgraded.close()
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
  expect((upgraded.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(51)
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

test.each(['running', 'stopped'] as const)('recovers uncommitted artifact saves from a %s session once', (status) => {
  const file = join(mkdtempSync(join(tmpdir(), 'epic-artifact-recovery-')), 'db.sqlite')
  let db = createDb(file)
  const epic = db.createEpic(db.createBoard('b', '/repo', 'main', 'fake'), 'Epic', 'published', '#000')
  const id = db.createEpicSession(epic, 'brainstorm', 'fake', 'model')
  db.addEpicSessionEvent(id, { kind: 'turn_end', ok: true, response: '<artifact name="epic.md">committed</artifact>' })
  db.commitEpicSessionArtifacts(id, [{ name: 'epic.md', content: 'committed' }])
  db.addEpicSessionEvent(id, { kind: 'user', text: 'keep going' })
  db.addEpicSessionEvent(id, { kind: 'text', text: '<artifact name="epic.md">streamed</arti' })
  db.addEpicSessionEvent(id, { kind: 'text', text: 'fact><artifact name="tasks.json">draft</artifact><artifact name="epic.md">incomplete' })
  db.setEpicSessionStatus(id, status)
  db.close()
  for (let restart = 0; restart < 2; restart++) {
    db = createDb(file)
    expect(db.getEpicSession(id)?.status).toBe('stopped')
    expect(db.getEpic(epic)?.description).toBe('published')
    db.close()
    const raw = new DatabaseSync(file)
    expect(raw.prepare('SELECT name, content FROM epic_session_artifacts WHERE session_id = ? ORDER BY id').all(id)).toEqual([
      { name: 'epic.md', content: 'committed' },
      { name: 'epic.md', content: 'streamed' },
      { name: 'tasks.json', content: 'draft' }
    ])
    raw.close()
  }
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
    expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
    expect(upgraded.prepare('SELECT * FROM epic_sessions').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM epic_session_events').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM epic_session_artifacts').all()).toEqual([])
    expect(upgraded.prepare('SELECT * FROM epic_session_artifact_checkpoints').all()).toEqual([])
    upgraded.close()
  }
})

test.each(['epic', 'board'])('late epic session writes after %s deletion are dropped', (deleted) => {
  const file = join(mkdtempSync(join(tmpdir(), 'epic-deletion-')), 'db.sqlite')
  const db = createDb(file)
  const board = db.createBoard('b', '/repo', 'main', 'fake')
  const epic = db.createEpic(board, 'Epic', '', '#000')
  const id = db.createEpicSession(epic, 'brainstorm', 'fake', 'model')
  db.addEpicSessionEvent(id, { kind: 'text', text: 'before deletion' })
  db.addEpicSessionArtifact(id, 'epic.md', 'before deletion')
  if (deleted === 'epic') db.deleteEpic(epic)
  else db.deleteBoard(board)
  db.addEpicSessionEvent(id, { kind: 'text', text: 'late output' })
  db.addEpicSessionArtifact(id, 'epic.md', 'late save')
  expect(db.getEpicSession(id)).toBeUndefined()
  expect(db.epicSessionEvents(id)).toEqual([])
  db.close()
  const raw = new DatabaseSync(file)
  expect(raw.prepare('SELECT * FROM epic_session_artifacts').all()).toEqual([])
  raw.close()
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
  expect(upgraded.prepare('PRAGMA user_version').get()).toEqual({ user_version: 51 })
  upgraded.close()
})
