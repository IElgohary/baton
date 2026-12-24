import { useEffect, useState, type ClipboardEvent, type DragEvent } from 'react'
import { formatBytes, MAX_ATTACHMENT_BYTES } from '../../../shared/attachments/attachments'
import type { Attachment, UploadAttachmentInput } from '../../../shared/attachments/types'
import { call, type Act } from '../app/api'
import { Modal } from '../ui/Modal'

export const isImageAttachment = (a: Pick<Attachment, 'mime_type'>) => a.mime_type.startsWith('image/')

/** Bounded LRU cache for attachment image data URLs so memory never grows unbounded. */
export function createPreviewCache(maxEntries = 32, maxChars = 24 * 1024 * 1024) {
  const map = new Map<number, string | null>()
  let totalChars = 0
  const evict = (id: number) => {
    const prev = map.get(id)
    if (prev) totalChars -= prev.length
    map.delete(id)
  }
  return {
    has: (id: number) => map.has(id),
    get(id: number): string | null | undefined {
      if (!map.has(id)) return undefined
      const v = map.get(id)!
      map.delete(id)
      map.set(id, v)
      return v
    },
    set(id: number, value: string | null) {
      if (map.has(id)) evict(id)
      const len = value?.length ?? 0
      if (len > maxChars) return // single huge preview: skip caching rather than evicting everything
      map.set(id, value)
      totalChars += len
      while (map.size > maxEntries || totalChars > maxChars) {
        const oldest = map.keys().next().value
        if (oldest === undefined) break
        evict(oldest)
      }
    },
    size: () => map.size
  }
}

const previewCache = createPreviewCache()

function useAttachmentPreview(a: Attachment): string | null | undefined {
  const isImg = isImageAttachment(a)
  const [url, setUrl] = useState<string | null | undefined>(() =>
    !isImg ? null : previewCache.has(a.id) ? previewCache.get(a.id) : undefined
  )
  useEffect(() => {
    if (!isImg) { setUrl(null); return }
    const cached = previewCache.get(a.id)
    if (cached !== undefined) { setUrl(cached); return }
    if (typeof window === 'undefined' || !window.api) return
    let alive = true
    void call('getAttachmentPreview', a.id).then((res) => {
      previewCache.set(a.id, res)
      if (alive) setUrl(res)
    }).catch(() => { if (alive) setUrl(null) })
    return () => { alive = false }
  }, [a.id, isImg])
  return url
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}

/** Read one picked, dropped, or pasted file for upload; too-large files fail before being read into memory. */
async function toUpload(f: File, idx: number): Promise<UploadAttachmentInput> {
  if (f.size > MAX_ATTACHMENT_BYTES) {
    throw new Error(`File "${f.name}" is too large (${formatBytes(f.size)}; max ${formatBytes(MAX_ATTACHMENT_BYTES)})`)
  }
  const buf = new Uint8Array(await f.arrayBuffer())
  const ext = f.type.startsWith('image/') ? f.type.split('/')[1].replace('jpeg', 'jpg') : 'bin'
  const name = f.name?.trim() || `pasted-${idx + 1}.${ext}`
  return { name, mimeType: f.type || 'application/octet-stream', dataBase64: bytesToBase64(buf) }
}

/** Upload files one by one; a failure (e.g. too large) is shown by `act` and skips only that file. */
export async function uploadFiles(act: Act, files: File[], upload: (file: UploadAttachmentInput) => Promise<Attachment>): Promise<Attachment[]> {
  const added: Attachment[] = []
  for (const [i, f] of files.entries()) {
    const a = await act(toUpload(f, i).then(upload))
    if (a) added.push(a)
  }
  return added
}

/** The files pasted into a text field, or null to let the paste through as text. */
export function pastedFiles(e: ClipboardEvent): File[] | null {
  const files = e.clipboardData?.files
  if (!files || files.length === 0) return null
  e.preventDefault()
  return Array.from(files)
}

export function useFileDrop(onFiles: (files: File[]) => void | Promise<void>) {
  const [dragging, setDragging] = useState(false)
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files')
  return {
    dragging,
    dropProps: {
      onDragEnter: (e: DragEvent) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true) } },
      onDragOver: (e: DragEvent) => { if (hasFiles(e)) { e.preventDefault(); setDragging(true) } },
      onDragLeave: (e: DragEvent) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      },
      onDrop: (e: DragEvent) => {
        setDragging(false)
        if (!e.dataTransfer?.files?.length) return
        e.preventDefault()
        void onFiles(Array.from(e.dataTransfer.files))
      }
    }
  }
}

export function AttachmentList({
  attachments,
  onRemove,
  compact = false,
  act
}: {
  attachments: Attachment[]
  onRemove?: (id: number) => void
  compact?: boolean
  act?: Act
}) {
  const [lightbox, setLightbox] = useState<{ attachment: Attachment; previewUrl: string | null } | null>(null)
  if (!attachments.length) return null

  const openExternal = (id: number) => {
    const p = call('openAttachment', id)
    if (act) void act(p)
    else void p
  }

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {attachments.map((a) => (
          <AttachmentItem
            key={a.id}
            attachment={a}
            compact={compact}
            onOpenImage={(previewUrl) => setLightbox({ attachment: a, previewUrl })}
            onOpenExternal={() => openExternal(a.id)}
            onRemove={onRemove ? () => onRemove(a.id) : undefined}
          />
        ))}
      </div>
      {lightbox && (
        <Modal
          wide
          title={`${lightbox.attachment.name} · ${formatBytes(lightbox.attachment.size)}`}
          onClose={() => setLightbox(null)}
          footer={
            <>
              <div className="flex-1" />
              <button type="button" className="btn" onClick={() => openExternal(lightbox.attachment.id)}>Open externally</button>
              <button type="button" className="btn-primary" onClick={() => setLightbox(null)}>Close</button>
            </>
          }
        >
          <div className="flex justify-center">
            {lightbox.previewUrl
              ? <img src={lightbox.previewUrl} alt={lightbox.attachment.name} className="max-h-[70vh] max-w-full rounded object-contain" />
              : <p className="text-sm text-neutral-500">Preview unavailable for this image format. Click “Open externally” to view it.</p>}
          </div>
        </Modal>
      )}
    </>
  )
}

function AttachmentItem({
  attachment: a,
  compact,
  onOpenImage,
  onOpenExternal,
  onRemove
}: {
  attachment: Attachment
  compact: boolean
  onOpenImage: (previewUrl: string | null) => void
  onOpenExternal: () => void
  onRemove?: () => void
}) {
  const preview = useAttachmentPreview(a)
  const isImg = isImageAttachment(a)
  const title = `${a.name} (${formatBytes(a.size)})`

  if (isImg) {
    const sizeCls = compact ? 'h-11 w-11' : 'h-14 w-14'
    return (
      <div className="group relative inline-flex" title={title}>
        <button
          type="button"
          onClick={() => (preview ? onOpenImage(preview) : onOpenExternal())}
          className={`flex ${sizeCls} items-center justify-center overflow-hidden rounded-md border border-neutral-200 bg-neutral-100 hover:border-indigo-400 dark:border-neutral-700 dark:bg-neutral-800`}
        >
          {preview
            ? <img src={preview} alt={a.name} className="h-full w-full object-cover" />
            : <span className="px-1 text-center text-[10px] leading-tight text-neutral-500">🖼 {a.name}</span>}
        </button>
        {onRemove && (
          <button
            type="button"
            aria-label={`Remove ${a.name}`}
            title={`Remove ${a.name}`}
            onClick={(e) => { e.stopPropagation(); onRemove() }}
            className="absolute -top-1.5 -right-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-neutral-800 text-[10px] text-white opacity-85 hover:bg-red-600 hover:opacity-100"
          >
            ✕
          </button>
        )}
      </div>
    )
  }

  return (
    <span className="inline-flex max-w-full items-center gap-1 rounded-md border border-neutral-200 bg-neutral-100 px-2 py-1 text-xs text-neutral-700 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-200" title={title}>
      <button type="button" onClick={onOpenExternal} className="flex min-w-0 items-center gap-1 hover:underline">
        <span aria-hidden="true">📄</span>
        <span className="max-w-44 truncate font-medium">{a.name}</span>
        <span className="shrink-0 text-[11px] text-neutral-500">{formatBytes(a.size)}</span>
      </button>
      {onRemove && (
        <button
          type="button"
          aria-label={`Remove ${a.name}`}
          title={`Remove ${a.name}`}
          onClick={onRemove}
          className="ml-0.5 text-neutral-400 hover:text-red-600"
        >
          ✕
        </button>
      )}
    </span>
  )
}
