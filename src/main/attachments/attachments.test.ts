import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  createAttachments,
  detectMagicMime,
  formatAttachmentsSection,
  formatEpicDocsSection,
  formatUserTurn,
  inferMimeType,
  safeFilename
} from './attachments'
import { MAX_ATTACHMENT_BYTES } from '../../shared/attachments/attachments'
import { createDb } from '../app/db'

const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64')
const PDF_MIN = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF')

function setup() {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const colId = db.getBoard(boardId).columns[0].id
  const taskId = db.createTask(boardId, colId, 'Task 1')
  const epicId = db.createEpic(boardId, 'Epic 1', 'desc', '#6366f1')
  const rootDir = mkdtempSync(join(tmpdir(), 'baton-att-'))
  const attachments = createAttachments({ db, rootDir })
  return { db, boardId, taskId, epicId, rootDir, attachments }
}

test('detectMagicMime & inferMimeType detect PNG, JPEG, GIF, WEBP, and PDF regardless of extension', () => {
  expect(detectMagicMime(PNG_1X1)).toBe('image/png')
  expect(detectMagicMime(PDF_MIN)).toBe('application/pdf')
  expect(detectMagicMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
  expect(detectMagicMime(Buffer.from('GIF89a...'))).toBe('image/gif')
  expect(detectMagicMime(Buffer.from('RIFF\x00\x00\x00\x00WEBP'))).toBe('image/webp')

  expect(inferMimeType('misnamed.jpg', 'image/jpeg', PNG_1X1)).toBe('image/png')
  expect(inferMimeType('spec.md', '')).toBe('text/markdown')
  expect(inferMimeType('notes.txt', '')).toBe('text/plain')
  expect(inferMimeType('unknown.xyz', 'application/x-custom')).toBe('application/x-custom')
})

test('safeFilename strips directories and dangerous characters', () => {
  expect(safeFilename('../../secret/photo.png')).toBe('photo.png')
  expect(safeFilename('..')).toBe('attachment')
  expect(safeFilename('my:weird*file?.pdf')).toBe('my-weird-file-.pdf')
})

test('saveFromBase64 & saveFromPath store files on disk, return metadata, and enforce size/empty checks', () => {
  const { taskId, epicId, attachments } = setup()

  const img = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'task', {
    name: '../screen.png',
    mimeType: 'application/octet-stream',
    dataBase64: `data:image/png;base64,${PNG_1X1.toString('base64')}`
  })
  expect(img).toMatchObject({ task_id: taskId, epic_id: null, scope: 'task', name: 'screen.png', mime_type: 'image/png', size: PNG_1X1.length })
  expect(attachments.getPreviewDataUrl(img.id)).toBe(`data:image/png;base64,${PNG_1X1.toString('base64')}`)

  const srcDir = mkdtempSync(join(tmpdir(), 'baton-src-'))
  const pdfPath = join(srcDir, 'design.pdf')
  writeFileSync(pdfPath, PDF_MIN)
  const doc = attachments.saveFromPath({ kind: 'epic', id: epicId }, 'epic', pdfPath)
  expect(doc).toMatchObject({ task_id: null, epic_id: epicId, scope: 'epic', name: 'design.pdf', mime_type: 'application/pdf', size: PDF_MIN.length })
  expect(attachments.getPreviewDataUrl(doc.id)).toBeNull() // PDFs have no image data URL preview
  expect(existsSync(attachments.getFilePath(doc.id))).toBe(true)

  expect(() => attachments.saveFromBase64({ kind: 'task', id: taskId }, 'task', { name: 'empty.txt', mimeType: 'text/plain', dataBase64: '' }))
    .toThrow(/empty/)
  expect(() => attachments.saveFromBase64({ kind: 'task', id: taskId }, 'task', {
    name: 'huge.bin',
    mimeType: 'application/octet-stream',
    dataBase64: 'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 64)
  })).toThrow(/too large/)
})

test('promote verifies ownership and moves staged attachments to message scope; cleanupStaged deletes leftovers', () => {
  const { db, boardId, taskId, epicId, attachments } = setup()
  const otherTask = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'Other')

  const s1 = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'staged', {
    name: 'pasted.png', mimeType: 'image/png', dataBase64: PNG_1X1.toString('base64')
  })
  const s2 = attachments.saveFromBase64({ kind: 'task', id: otherTask }, 'staged', {
    name: 'orphan.png', mimeType: 'image/png', dataBase64: PNG_1X1.toString('base64')
  })
  expect(attachments.listTask(taskId)).toEqual([]) // staged files don't appear in task's persistent list

  expect(() => attachments.promote([s1.id], { kind: 'task', id: otherTask })).toThrow(/does not belong/)
  expect(() => attachments.promote([s1.id], { kind: 'epic', id: epicId })).toThrow(/does not belong/)

  const promoted = attachments.promote([s1.id], { kind: 'task', id: taskId })
  expect(promoted.publicItems[0].scope).toBe('message')
  expect(promoted.harnessItems[0].path).toBe(attachments.getFilePath(s1.id))

  const orphanPath = attachments.getFilePath(s2.id)
  expect(existsSync(orphanPath)).toBe(true)
  attachments.cleanupStaged()
  expect(existsSync(orphanPath)).toBe(false)
  expect(existsSync(attachments.getFilePath(s1.id))).toBe(true)
})

test('remove, removeTaskFiles, and removeEpicFiles clean up disk files', () => {
  const { taskId, epicId, attachments } = setup()
  const a1 = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'task', {
    name: 'a.png', mimeType: 'image/png', dataBase64: PNG_1X1.toString('base64')
  })
  const a2 = attachments.saveFromBase64({ kind: 'epic', id: epicId }, 'epic', {
    name: 'b.pdf', mimeType: 'application/pdf', dataBase64: PDF_MIN.toString('base64')
  })
  const p1 = attachments.getFilePath(a1.id)
  const p2 = attachments.getFilePath(a2.id)
  expect(existsSync(p1)).toBe(true)
  expect(existsSync(p2)).toBe(true)

  attachments.remove(a1.id)
  expect(existsSync(p1)).toBe(false)
  attachments.removeTaskFiles(taskId)
  expect(existsSync(attachments.dirForTask(taskId))).toBe(false)
  attachments.removeEpicFiles(epicId)
  expect(existsSync(p2)).toBe(false)
})

test('formatAttachmentsSection & formatUserTurn format message text and attachment paths cleanly', () => {
  const atts = [{ id: 1, name: 'bug.png', mimeType: 'image/png', size: 2048, path: '/att/bug.png' }]
  expect(formatAttachmentsSection('Attached files', [])).toBe('')
  expect(formatUserTurn('Check this', [])).toBe('Check this')
  expect(formatUserTurn('', atts)).toMatch(/^Attached files:\n- bug\.png \(image\/png, 2 KB\): \/att\/bug\.png/)
  expect(formatUserTurn('Fix layout', atts)).toMatch(/^Fix layout\n\nAttached files:\n- bug\.png/)
})

test('writeEpicDocs writes one file per document inside the epic folder, replaces old ones and lists only paths', () => {
  const { epicId, rootDir, attachments } = setup()
  const docs = attachments.writeEpicDocs(epicId, [{ name: 'design.md', content: '# D' }, { name: '../evil.md', content: 'x' }])
  expect(docs.map((d) => d.name)).toEqual(['design.md', '../evil.md'])
  expect(docs.every((d) => d.path.startsWith(join(rootDir, 'epics', String(epicId), 'artifacts')))).toBe(true)
  expect(readFileSync(docs[0].path, 'utf8')).toBe('# D')
  const section = formatEpicDocsSection(docs)
  expect(section).toContain(`- design.md: ${docs[0].path}`)
  expect(section).not.toContain('# D')
  attachments.writeEpicDocs(epicId, [{ name: 'other.md', content: 'y' }])
  expect(existsSync(docs[0].path)).toBe(false)
  expect(attachments.writeEpicDocs(epicId, [])).toEqual([])
  expect(formatEpicDocsSection([])).toBe('')
})
