import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, extname, join, resolve } from 'node:path'
import { formatBytes, MAX_ATTACHMENT_BYTES } from '../../shared/attachments/attachments'
import type { Attachment, AttachmentScope, UploadAttachmentInput } from '../../shared/attachments/types'
import { detectMagicMime, type HarnessAttachment } from '../harnesses'
import type { StoredAttachment, AttachmentsRepository } from './repository'
import type { Epic } from '../../shared/epics/types'
import type { Task } from '../../shared/board/types'

/**
 * What attachments reads and writes: its own table, plus the card and epic a file belongs to. Attachments may not import
 * the board or epics domains, so those two reads are ports; app/db.ts passes the real repositories.
 */
type Db = Pick<AttachmentsRepository, 'addAttachment' | 'getAttachment' | 'listTaskAttachments' | 'listEpicAttachments' | 'listAttachmentsByIds' | 'promoteAttachments' | 'deleteAttachment' | 'deleteStagedAttachments' | 'toPublicAttachment'> & {
  getTask: (id: number) => Task
  getEpic: (id: number) => Epic | undefined
}

export { detectMagicMime }

export const MAX_PREVIEW_BYTES = 10 * 1024 * 1024 // 10 MB

export const PREVIEW_IMAGE_MIME_TYPES = new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/svg+xml', 'image/bmp', 'image/avif'
])

/** Types the file header can't reveal: image formats the UI can still preview, and common text documents. */
const EXT_MIME: Record<string, string> = {
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.heic': 'image/heic',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json'
}

export function inferMimeType(name: string, declaredMime = '', buf?: Buffer): string {
  const magic = buf ? detectMagicMime(buf) : null
  if (magic) return magic
  const ext = extname(name).toLowerCase()
  if (ext && EXT_MIME[ext]) return EXT_MIME[ext]
  const clean = declaredMime.split(';')[0].trim().toLowerCase()
  if (clean && clean !== 'application/octet-stream') return clean
  return 'application/octet-stream'
}

export function safeFilename(name: string): string {
  const base = basename(name.trim()).replace(/[\0/\\:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim()
  if (!base || base === '.' || base === '..') return 'attachment'
  return base.slice(0, 180)
}

export function formatAttachmentsSection(heading: string, atts: HarnessAttachment[]): string {
  if (!atts.length) return ''
  const lines = atts.map((a) => `- ${a.name} (${a.mimeType}, ${formatBytes(a.size)}): ${a.path}`)
  return `${heading}:\n${lines.join('\n')}\nUse your file-reading tool (Read / read_file / read) to inspect any attached documents or files by path.`
}

export interface EpicDoc { name: string; path: string }

/** Index of an epic's documents for a ticket prompt. Only names and paths: the agent reads a file when it needs it. */
export function formatEpicDocsSection(docs: EpicDoc[]): string {
  if (!docs.length) return ''
  return `Epic documents (written by the epic's planning; read one with your file-reading tool only when this task needs it):\n${docs.map((d) => `- ${d.name}: ${d.path}`).join('\n')}`
}

export function formatUserTurn(text: string, atts: HarnessAttachment[]): string {
  const trimmed = text.trim()
  if (!atts.length) return text
  const block = formatAttachmentsSection('Attached files', atts)
  return trimmed ? `${trimmed}\n\n${block}` : block
}

export function dedupeAttachments(...lists: HarnessAttachment[][]): HarnessAttachment[] {
  const seen = new Set<number>()
  const out: HarnessAttachment[] = []
  for (const list of lists) {
    for (const item of list) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      out.push(item)
    }
  }
  return out
}

export interface AttachmentTarget {
  kind: 'task' | 'epic'
  id: number
}

export function createAttachments({ db, rootDir }: { db: Db; rootDir: string }) {
  const dirFor = (target: AttachmentTarget) => join(rootDir, target.kind === 'task' ? 'tasks' : 'epics', String(target.id))
  const ensureDir = (target: AttachmentTarget) => {
    const dir = dirFor(target)
    mkdirSync(dir, { recursive: true })
    return dir
  }
  const absPath = (storageKey: string) => {
    const full = resolve(rootDir, storageKey)
    const root = resolve(rootDir)
    if (full !== root && !full.startsWith(root + '/') && !full.startsWith(root + '\\')) {
      throw new Error('Invalid attachment path')
    }
    return full
  }
  const verifyTarget = (target: AttachmentTarget) => {
    if (target.kind === 'task') db.getTask(target.id)
    else if (!db.getEpic(target.id)) throw new Error(`Epic ${target.id} not found`)
  }

  function saveBuffer(target: AttachmentTarget, scope: AttachmentScope, name: string, declaredMime: string, buf: Buffer): Attachment {
    verifyTarget(target)
    if (!buf.length) throw new Error('Attached file is empty')
    if (buf.length > MAX_ATTACHMENT_BYTES) {
      throw new Error(`File "${safeFilename(name)}" is too large (${formatBytes(buf.length)}; max ${formatBytes(MAX_ATTACHMENT_BYTES)})`)
    }
    const cleanName = safeFilename(name)
    const mime = inferMimeType(cleanName, declaredMime, buf)
    const relDir = join(target.kind === 'task' ? 'tasks' : 'epics', String(target.id))
    const storageName = `${randomUUID()}-${cleanName}`
    const storageKey = join(relDir, storageName)
    ensureDir(target)
    writeFileSync(absPath(storageKey), buf)
    const row = db.addAttachment({
      task_id: target.kind === 'task' ? target.id : null,
      epic_id: target.kind === 'epic' ? target.id : null,
      scope,
      name: cleanName,
      mime_type: mime,
      size: buf.length,
      storage_key: storageKey
    })
    return db.toPublicAttachment(row)
  }

  function resolveStored(items: StoredAttachment[]): HarnessAttachment[] {
    return items.flatMap((a) => {
      const p = absPath(a.storage_key)
      return existsSync(p) ? [{ id: a.id, name: a.name, mimeType: a.mime_type, size: a.size, path: p, attachment: db.toPublicAttachment(a) }] : []
    })
  }

  return {
    dirForTask: (taskId: number) => dirFor({ kind: 'task', id: taskId }),
    dirForEpic: (epicId: number) => dirFor({ kind: 'epic', id: epicId }),
    /** Attachment folders that exist for a task and its epic, for the harness's --add-dir (none: nothing to read). */
    readDirs(taskId: number | null, epicId: number | null): string[] {
      const dirs = [taskId ? dirFor({ kind: 'task', id: taskId }) : null, epicId ? dirFor({ kind: 'epic', id: epicId }) : null]
      return dirs.filter((dir): dir is string => dir !== null && existsSync(dir))
    },
    listTask: (taskId: number): Attachment[] => db.listTaskAttachments(taskId).map(db.toPublicAttachment),
    listEpic: (epicId: number): Attachment[] => db.listEpicAttachments(epicId).map(db.toPublicAttachment),
    resolveTask: (taskId: number): HarnessAttachment[] => resolveStored(db.listTaskAttachments(taskId)),
    resolveEpic: (epicId: number): HarnessAttachment[] => resolveStored(db.listEpicAttachments(epicId)),
    resolveByIds: (ids: number[]): HarnessAttachment[] => resolveStored(db.listAttachmentsByIds(ids)),
    promote(ids: number[], target: AttachmentTarget): { publicItems: Attachment[]; harnessItems: HarnessAttachment[] } {
      const stored = db.promoteAttachments(ids, target.kind === 'task' ? { taskId: target.id } : { epicId: target.id })
      return {
        publicItems: stored.map(db.toPublicAttachment),
        harnessItems: resolveStored(stored)
      }
    },
    saveFromPath(target: AttachmentTarget, scope: AttachmentScope, sourcePath: string): Attachment {
      const st = statSync(sourcePath)
      if (!st.isFile()) throw new Error('Only files can be attached')
      if (st.size === 0) throw new Error(`File "${basename(sourcePath)}" is empty`)
      if (st.size > MAX_ATTACHMENT_BYTES) {
        throw new Error(`File "${basename(sourcePath)}" is too large (${formatBytes(st.size)}; max ${formatBytes(MAX_ATTACHMENT_BYTES)})`)
      }
      return saveBuffer(target, scope, basename(sourcePath), '', readFileSync(sourcePath))
    },
    saveFromBase64(target: AttachmentTarget, scope: AttachmentScope, input: UploadAttachmentInput): Attachment {
      const clean = input.dataBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '')
      if (!clean) throw new Error('Attached file is empty')
      if (clean.length > Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 16) {
        throw new Error(`File "${safeFilename(input.name)}" is too large (max ${formatBytes(MAX_ATTACHMENT_BYTES)})`)
      }
      const buf = Buffer.from(clean, 'base64')
      return saveBuffer(target, scope, input.name, input.mimeType, buf)
    },
    remove(id: number): void {
      const deleted = db.deleteAttachment(id)
      if (!deleted) return
      try { unlinkSync(absPath(deleted.storage_key)) } catch { /* already gone */ }
    },
    removeTaskFiles(taskId: number): void {
      rmSync(dirFor({ kind: 'task', id: taskId }), { recursive: true, force: true })
    },
    /**
     * Write an epic's artifacts as files inside the epic's folder (already readable by its tickets' agents) and
     * return where each is. Files of removed artifacts are deleted. Agents read them on demand.
     */
    writeEpicDocs(epicId: number, docs: { name: string; content: string }[]): EpicDoc[] {
      const dir = join(dirFor({ kind: 'epic', id: epicId }), 'artifacts')
      rmSync(dir, { recursive: true, force: true })
      if (!docs.length) return []
      mkdirSync(dir, { recursive: true })
      const used = new Set<string>()
      return docs.flatMap((doc) => {
        const file = safeFilename(doc.name)
        if (used.has(file)) return []
        used.add(file)
        const path = join(dir, file)
        writeFileSync(path, doc.content)
        return [{ name: doc.name, path }]
      })
    },
    removeEpicFiles(epicId: number): void {
      rmSync(dirFor({ kind: 'epic', id: epicId }), { recursive: true, force: true })
    },
    cleanupStaged(): void {
      for (const a of db.deleteStagedAttachments()) {
        try { unlinkSync(absPath(a.storage_key)) } catch { /* already gone */ }
      }
    },
    getFilePath(id: number): string {
      const row = db.getAttachment(id)
      if (!row) throw new Error(`Attachment ${id} not found`)
      const p = absPath(row.storage_key)
      if (!existsSync(p)) throw new Error('Attachment file is missing from disk')
      return p
    },
    getPreviewDataUrl(id: number): string | null {
      const row = db.getAttachment(id)
      if (!row || !PREVIEW_IMAGE_MIME_TYPES.has(row.mime_type)) return null
      const p = absPath(row.storage_key)
      if (!existsSync(p)) return null
      const st = statSync(p)
      if (st.size === 0 || st.size > MAX_PREVIEW_BYTES) return null
      return `data:${row.mime_type};base64,${readFileSync(p).toString('base64')}`
    }
  }
}

export type Attachments = ReturnType<typeof createAttachments>
