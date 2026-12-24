import { expect, test } from 'vitest'
import type { NotifyKind } from '../../shared/settings/types'
import type { PushEvent } from '../../shared/app/types'
import { createDb, type Db } from '../app/db'
import { createEpicWatcher } from './epic-watch'

const flushMicrotasks = () => new Promise<void>((r) => queueMicrotask(r))

function addEpicTask(db: Db, boardId: number, columnId: number, title: string, epicId: number): number {
  const id = db.createTask(boardId, columnId, title)
  db.updateTask(id, { epic_id: epicId })
  return id
}

function setup() {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/tmp/r', 'main', 'claude')
  const cols = db.getBoard(boardId).columns
  const doneColId = cols.find((c) => c.is_done === 1)!.id
  const pushes: PushEvent[] = []
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const watcher = createEpicWatcher({
    db,
    push: (e) => pushes.push(e),
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })
  return { db, boardId, cols, doneColId, pushes, notices, watcher }
}

test('seeds existing epics on startup without notifying', () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/tmp/r', 'main', 'claude')
  const cols = db.getBoard(boardId).columns
  const doneColId = cols.find((c) => c.is_done === 1)!.id

  const eCreated = db.createEpic(boardId, 'Created', '', '#000')
  const eReady = db.createEpic(boardId, 'Ready', '', '#000')
  addEpicTask(db, boardId, cols[0].id, 't1', eReady)
  const eDone = db.createEpic(boardId, 'Done', '', '#000')
  addEpicTask(db, boardId, doneColId, 't2', eDone)

  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const watcher = createEpicWatcher({
    db,
    push: () => {},
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })

  expect(watcher.check()).toBe(false)
  expect(notices).toEqual([])
  expect(db.getEpic(eCreated)?.attention).toBeNull()
  expect(db.getEpic(eReady)?.attention).toBeNull()
  expect(db.getEpic(eDone)?.attention).toBeNull()
})

test('notifies and marks epic unread across lifecycle transitions, ignoring same-state updates', () => {
  const { db, boardId, cols, doneColId, notices, watcher } = setup()

  // Newly created epic with 0 tasks starts in Created -> no notification
  const epicId = db.createEpic(boardId, 'Auth', 'desc', '#123456')
  expect(watcher.check()).toBe(false)
  expect(notices).toEqual([])
  expect(db.getEpic(epicId)?.attention).toBeNull()

  // Created -> Ready when idle tasks are added
  const t1 = addEpicTask(db, boardId, cols[0].id, 'Login', epicId)
  const t2 = addEpicTask(db, boardId, cols[0].id, 'Logout', epicId)
  expect(watcher.check()).toBe(true)
  expect(notices).toEqual([
    { kind: 'epic', title: 'Epic ready: Auth', body: 'Created \u2192 Ready' }
  ])
  expect(db.getEpic(epicId)?.attention).toBe('done')

  // Clear unread mark, then Ready -> In progress when first task starts running
  db.setEpicState(epicId, { attention: null })
  notices.length = 0
  db.setStatus(t1, 'queued')
  db.setStatus(t1, 'running')
  expect(watcher.check()).toBe(true)
  expect(notices).toEqual([
    { kind: 'epic', title: 'Epic in progress: Auth', body: 'Ready \u2192 In progress' }
  ])
  expect(db.getEpic(epicId)?.attention).toBe('done')

  // Completing 1 of 2 tasks stays In progress -> no duplicate notification
  db.setEpicState(epicId, { attention: null })
  notices.length = 0
  db.setStatus(t1, 'succeeded')
  db.moveTask(t1, doneColId, 0)
  expect(watcher.check()).toBe(false)
  expect(notices).toEqual([])
  expect(db.getEpic(epicId)?.attention).toBeNull()

  // Completing the remaining task moves In progress -> Done
  db.moveTask(t2, doneColId, 1)
  expect(watcher.check()).toBe(true)
  expect(notices).toEqual([
    { kind: 'epic', title: 'Epic done: Auth', body: 'In progress \u2192 Done' }
  ])
  expect(db.getEpic(epicId)?.attention).toBe('done')

  // Moving a task back out of Done transitions Done -> In progress (1 in Done, 1 in Backlog)
  db.setEpicState(epicId, { attention: null })
  notices.length = 0
  db.moveTask(t2, cols[0].id, 0)
  expect(watcher.check()).toBe(true)
  expect(notices).toEqual([
    { kind: 'epic', title: 'Epic in progress: Auth', body: 'Done \u2192 In progress' }
  ])
})

test('coalesces synchronous push bursts onto one microtask check and ignores deleted epics', async () => {
  const { db, boardId, cols, notices, pushes, watcher } = setup()

  const epicId = db.createEpic(boardId, 'Payments', '', '#000')
  watcher.push({ type: 'changed' })
  const t1 = addEpicTask(db, boardId, cols[0].id, 'Stripe', epicId)
  watcher.push({ type: 'changed' })
  db.setStatus(t1, 'queued')
  db.setStatus(t1, 'running')
  watcher.push({ type: 'changed' })

  // Before microtask runs, no notification yet
  expect(notices).toEqual([])
  await flushMicrotasks()

  // Coalesced Created -> In progress in a single notification
  expect(notices).toEqual([
    { kind: 'epic', title: 'Epic in progress: Payments', body: 'Created \u2192 In progress' }
  ])
  // 3 caller pushes + 1 push from watcher updating attention
  expect(pushes.filter((e) => e.type === 'changed')).toHaveLength(4)

  // Deleting the epic prunes state without firing a notification
  notices.length = 0
  db.deleteTask(t1)
  db.deleteEpic(epicId)
  watcher.push({ type: 'changed' })
  await flushMicrotasks()
  expect(notices).toEqual([])
})

test('preserves question attention when an epic also changes lifecycle state', () => {
  const { db, boardId, cols, notices, watcher } = setup()
  const epicId = db.createEpic(boardId, 'Search', '', '#000')
  watcher.check()
  db.setEpicState(epicId, { attention: 'question' })

  addEpicTask(db, boardId, cols[0].id, 'Index', epicId)
  expect(watcher.check()).toBe(false)
  expect(db.getEpic(epicId)?.attention).toBe('question')
  expect(notices).toEqual([
    { kind: 'epic', title: 'Epic ready: Search', body: 'Created \u2192 Ready' }
  ])
})

test('waits for a running finish before calling an epic done', () => {
  const { db, boardId, cols, doneColId } = setup()
  const notices: string[] = []
  let finishing = true
  const watcher = createEpicWatcher({ db, push: () => {}, notify: (_kind, title) => notices.push(title), isFinishing: () => finishing })
  const epicId = db.createEpic(boardId, 'Auth', '', '#000')
  const card = addEpicTask(db, boardId, cols[1].id, 't', epicId)
  finishing = false; watcher.check(); finishing = true
  notices.length = 0

  db.moveTask(card, doneColId, 0)
  watcher.check()
  expect(notices).toEqual([])
  db.setTaskState(card, { finish_error: 'folder in use' }) // it failed: never announced as done
  finishing = false
  watcher.check()
  expect(notices).toEqual([])
  db.setTaskState(card, { finish_error: null })
  watcher.check()
  expect(notices).toEqual(['Epic done: Auth'])
})
