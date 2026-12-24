import type { Attachment, AttachmentScope, UploadAttachmentInput } from '../../shared/attachments/types'
import type { Check } from '../platform/ipc-checks'
import { arrayOf, id, oneOf, opt, shape, str } from '../platform/ipc-checks'
import type { AttachmentTarget, Attachments } from './attachments'

const MAX_ATTACHMENT_BASE64 = 28_000_000
const base64Str: Check = (v) => typeof v === 'string' && v.length <= MAX_ATTACHMENT_BASE64

/** Attachment ids a message may reference: at most 50 positive ids, or none. Shared by answers and follow-ups. */
export const attachmentIds: Check = opt(arrayOf(id, 50))

export interface AttachmentsApiDeps {
  attachments?: Attachments
  pickAttachments?: () => Promise<string[]>
  /** Throws unless the target exists (a task or an epic). The app owns that lookup. */
  assertTarget: (target: AttachmentTarget) => void
  openPath: (path: string) => Promise<void>
}

/** Files a user adds to a card or an epic: uploads, picked files, and staged files for a new card. */
export function createAttachmentsApi(d: AttachmentsApiDeps) {
  const requireAttachments = () => {
    if (!d.attachments) throw new Error('Attachments are not configured')
    return d.attachments
  }
  async function pickAttachmentsInto(target: AttachmentTarget, scope: AttachmentScope): Promise<Attachment[]> {
    const store = requireAttachments()
    if (!d.pickAttachments) throw new Error('File picker is not configured')
    d.assertTarget(target)
    const paths = await d.pickAttachments()
    return paths.map((p) => store.saveFromPath(target, scope, p))
  }

  return {
    listTaskAttachments: (taskId: number) => requireAttachments().listTask(taskId),
    listEpicAttachments: (epicId: number) => requireAttachments().listEpic(epicId),
    pickTaskAttachments: (taskId: number) => pickAttachmentsInto({ kind: 'task', id: taskId }, 'task'),
    pickEpicAttachments: (epicId: number) => pickAttachmentsInto({ kind: 'epic', id: epicId }, 'epic'),
    addTaskAttachment: (taskId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind: 'task', id: taskId }, 'task', file),
    addEpicAttachment: (epicId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind: 'epic', id: epicId }, 'epic', file),
    pickStagedAttachments: (kind: 'task' | 'epic', targetId: number) =>
      pickAttachmentsInto({ kind, id: targetId }, 'staged'),
    stageAttachment: (kind: 'task' | 'epic', targetId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind, id: targetId }, 'staged', file),
    deleteAttachment: (id: number) => requireAttachments().remove(id),
    getAttachmentPreview: (id: number) => requireAttachments().getPreviewDataUrl(id),
    openAttachment: (id: number) => d.openPath(requireAttachments().getFilePath(id))
  }
}

export type AttachmentsApi = ReturnType<typeof createAttachmentsApi>

const attachmentUpload = shape({ name: str, mimeType: str, dataBase64: base64Str })

export const attachmentsArgs: { [K in keyof AttachmentsApi]: Check[] } = {
  listTaskAttachments: [id],
  listEpicAttachments: [id],
  pickTaskAttachments: [id],
  pickEpicAttachments: [id],
  addTaskAttachment: [id, attachmentUpload],
  addEpicAttachment: [id, attachmentUpload],
  pickStagedAttachments: [oneOf('task', 'epic'), id],
  stageAttachment: [oneOf('task', 'epic'), id, attachmentUpload],
  deleteAttachment: [id],
  getAttachmentPreview: [id],
  openAttachment: [id]
}
