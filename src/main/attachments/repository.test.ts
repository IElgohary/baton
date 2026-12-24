import { expect, test } from 'vitest'
import { setup } from '../../../test/db-helpers'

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
