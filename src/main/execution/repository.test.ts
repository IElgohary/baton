import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from 'vitest'
import { createDb } from '../app/db'
import { setup } from '../../../test/db-helpers'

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
