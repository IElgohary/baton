/** Saved review progress (checked steps and viewed files), kept in localStorage for each guide version. */

export interface PersistedProgress {
  reviewedSteps: string[]
  viewedFiles: string[]
}

function readStorage(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore storage quota or sandbox errors
  }
}

/** One key per guide version: a regenerated guide starts with fresh progress. */
export function reviewProgressKey(taskId: number, guideUpdatedAt: string | null): string {
  return guideUpdatedAt === null ? `reviewGuide:${taskId}:none` : `reviewGuide:${taskId}:${guideUpdatedAt}`
}

export function loadProgress(key: string): PersistedProgress {
  const raw = readStorage(key)
  if (!raw) return { reviewedSteps: [], viewedFiles: [] }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedProgress>
    return {
      reviewedSteps: Array.isArray(parsed.reviewedSteps)
        ? parsed.reviewedSteps.filter((x): x is string => typeof x === 'string')
        : [],
      viewedFiles: Array.isArray(parsed.viewedFiles)
        ? parsed.viewedFiles.filter((x): x is string => typeof x === 'string')
        : []
    }
  } catch {
    return { reviewedSteps: [], viewedFiles: [] }
  }
}

export function saveProgress(key: string, reviewedSteps: ReadonlySet<string>, viewedFiles: ReadonlySet<string>): void {
  writeStorage(
    key,
    JSON.stringify({
      reviewedSteps: [...reviewedSteps],
      viewedFiles: [...viewedFiles]
    })
  )
}
