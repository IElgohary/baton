import { expect, test } from 'vitest'
import { setup } from '../../../test/db-helpers'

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

test('createTasksFromDraft skips leading ⚡ columns (e.g. an Ad-hoc column first): tasks must not start on approval', () => {
  const { db, id, cols } = setup()
  const [backlog, plan] = cols
  db.updateColumn(backlog.id, { trigger: plan.trigger })
  db.updateColumn(plan.id, { trigger: null })
  const [t] = db.createTasksFromDraft(db.createEpic(id, 'E', '', '#000'), [{ title: 'one', description: '', blockedBy: [] }])
  expect(db.getTask(t).column_id).toBe(plan.id)
})
