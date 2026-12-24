/** How the diff is laid out: one column (unified) or two (split). */
export type DiffLayout = 'unified' | 'split'

/** Shared by the Changes tab and the Review Guide, so both diff surfaces remember the same layout preference. */
export const CHANGES_DIFF_LAYOUT_KEY = 'reviewGuide:diffLayout'

export function parseDiffLayout(value: string | null | undefined): DiffLayout {
  return value === 'split' || value === 'unified' ? value : 'unified'
}

export function readDiffLayout(): DiffLayout {
  if (typeof window === 'undefined') return 'unified'
  try {
    return parseDiffLayout(window.localStorage.getItem(CHANGES_DIFF_LAYOUT_KEY))
  } catch {
    return 'unified'
  }
}

export function writeDiffLayout(layout: DiffLayout): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(CHANGES_DIFF_LAYOUT_KEY, layout)
  } catch {
    // ignore storage quota or sandbox errors
  }
}
