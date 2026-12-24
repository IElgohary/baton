import { expect, test } from 'vitest'
import { deriveEpicStatus } from '../../shared/epics/epicStatus'
import type { Attention } from '../../shared/board/types'
import type { Breakdown } from '../../shared/epics/types'
import { createDb } from '../app/db'
import { setup, breakdown } from '../../../test/db-helpers'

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
