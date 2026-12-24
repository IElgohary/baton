import type { Attachment, AttachmentScope } from '../../shared/attachments/types'
import type { Connection, Row } from '../platform/db/connection'

export interface StoredAttachment extends Attachment {
  storage_key: string
}

export function createAttachmentsRepository(conn: Connection) {
  const { all, get, run, tx } = conn
  const toAttachment = ({ storage_key: _sk, ...a }: StoredAttachment): Attachment => a

  const toStoredAttachment = (r: Row): StoredAttachment => r as unknown as StoredAttachment

  return {
    // attachments
    addAttachment(a: {
      task_id: number | null
      epic_id: number | null
      scope: AttachmentScope
      name: string
      mime_type: string
      size: number
      storage_key: string
    }): StoredAttachment {
      const id = Number(run(
        'INSERT INTO attachments (task_id, epic_id, scope, name, mime_type, size, storage_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
        a.task_id, a.epic_id, a.scope, a.name, a.mime_type, a.size, a.storage_key
      ).lastInsertRowid)
      return toStoredAttachment(get<Row>('SELECT * FROM attachments WHERE id = ?', id)!)
    },
    getAttachment(id: number): StoredAttachment | undefined {
      const r = get<Row>('SELECT * FROM attachments WHERE id = ?', id)
      return r && toStoredAttachment(r)
    },
    listTaskAttachments: (taskId: number): StoredAttachment[] =>
      all<Row>("SELECT * FROM attachments WHERE task_id = ? AND scope = 'task' ORDER BY id", taskId).map(toStoredAttachment),
    listEpicAttachments: (epicId: number): StoredAttachment[] =>
      all<Row>("SELECT * FROM attachments WHERE epic_id = ? AND scope = 'epic' ORDER BY id", epicId).map(toStoredAttachment),
    listAttachmentsByIds(ids: number[]): StoredAttachment[] {
      const unique = [...new Set(ids)]
      if (!unique.length) return []
      const rows = all<Row>(`SELECT * FROM attachments WHERE id IN (${unique.map(() => '?').join(',')})`, ...unique).map(toStoredAttachment)
      const byId = new Map(rows.map((r) => [r.id, r]))
      return unique.map((id) => byId.get(id)).filter((r): r is StoredAttachment => Boolean(r))
    },
    /** Promote staged attachments to 'message' for a specific task or epic, verifying ownership. */
    promoteAttachments(ids: number[], target: { taskId?: number; epicId?: number }): StoredAttachment[] {
      const unique = [...new Set(ids)]
      if (!unique.length) return []
      return tx(() => {
        const items = unique.map((id) => {
          const r = get<Row>('SELECT * FROM attachments WHERE id = ?', id)
          if (!r) throw new Error(`Attachment ${id} not found`)
          const a = toStoredAttachment(r)
          if (target.taskId !== undefined && a.task_id !== target.taskId) throw new Error('Attachment does not belong to this task')
          if (target.epicId !== undefined && a.epic_id !== target.epicId) throw new Error('Attachment does not belong to this epic')
          if (a.scope === 'staged') run("UPDATE attachments SET scope = 'message' WHERE id = ?", a.id)
          return { ...a, scope: a.scope === 'staged' ? 'message' as const : a.scope }
        })
        return items
      })
    },
    deleteAttachment(id: number): StoredAttachment | undefined {
      const r = get<Row>('SELECT * FROM attachments WHERE id = ?', id)
      if (!r) return undefined
      run('DELETE FROM attachments WHERE id = ?', id)
      return toStoredAttachment(r)
    },
    deleteStagedAttachments(): StoredAttachment[] {
      return tx(() => {
        const rows = all<Row>("SELECT * FROM attachments WHERE scope = 'staged'").map(toStoredAttachment)
        run("DELETE FROM attachments WHERE scope = 'staged'")
        return rows
      })
    },
    toPublicAttachment: toAttachment,

  }
}

export type AttachmentsRepository = ReturnType<typeof createAttachmentsRepository>
