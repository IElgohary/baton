/** Where an attached file belongs: persistent on a task/epic, sent in a user turn, or staged before sending. */
export type AttachmentScope = 'task' | 'epic' | 'message' | 'staged'

/** Metadata for a photo or document attached by the user. */
export interface Attachment {
  id: number
  task_id: number | null
  epic_id: number | null
  scope: AttachmentScope
  name: string
  mime_type: string
  size: number
  created_at: string
}

/** Payload sent from renderer when uploading a dropped or pasted file. */
export interface UploadAttachmentInput {
  name: string
  mimeType: string
  dataBase64: string
}
