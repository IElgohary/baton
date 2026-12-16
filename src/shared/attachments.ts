/** Largest file that can be attached; checked in the renderer (fail fast) and the main process (trust boundary). */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024 // 20 MB

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
