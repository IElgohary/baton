import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createDb } from '../app/db'
import { setup, order } from '../../../test/db-helpers'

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

test('deleting a column resets routes that pointed at it to "stay"', () => {
  const { db, id, cols } = setup()
  const [, plan, build, review, done] = cols
  db.updateColumn(build.id, { trigger: { ...build.trigger!, onSuccess: review.id, onFailure: done.id } })
  db.deleteColumn(review.id)
  const after = db.getColumn(build.id)!.trigger!
  expect([after.onSuccess, after.onFailure]).toEqual([null, done.id])
  expect(db.getColumn(plan.id)!.trigger!.onSuccess).toBe(build.id)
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

test('all four finish modes persist on createBoard and setFinishMode', () => {
  const db = createDb(':memory:')
  const modes = ['merge', 'pr', 'publish', 'notify'] as const
  for (const mode of modes) {
    const id = db.createBoard(`b-${mode}`, '/r', 'main', 'h', mode)
    expect(db.getBoard(id).board.finish_mode).toBe(mode)
    db.setFinishMode(id, mode)
    expect(db.getBoard(id).board.finish_mode).toBe(mode)
  }
  const id = db.createBoard('b', '/r', 'main', 'h', 'merge')
  db.setFinishMode(id, 'notify')
  expect(db.getBoard(id).board.finish_mode).toBe('notify')
  db.setFinishMode(id, 'publish')
  expect(db.getBoard(id).board.finish_mode).toBe('publish')
})

test('setTaskState sets and clears published_at and finished_at', () => {
  const { db, id, cols } = setup()
  const task = db.createTask(id, cols[0].id, 't')
  expect(db.getTask(task)).toMatchObject({ published_at: null, finished_at: null })
  db.setTaskState(task, { published_at: '2024-01-01', finished_at: '2024-01-02' })
  expect(db.getTask(task)).toMatchObject({ published_at: '2024-01-01', finished_at: '2024-01-02' })
  db.setTaskState(task, { published_at: null, finished_at: null })
  expect(db.getTask(task)).toMatchObject({ published_at: null, finished_at: null })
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
  for (const c of [cols[1], cols[2], cols[3], cols[5]]) expect(c.workflow_id).toBe(workflow.id)
  expect(db.getDefaultWorkflow(id)?.id).toBe(workflow.id)
  expect(db.workflowEntryColumn(workflow.id)?.name).toBe('Plan')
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
