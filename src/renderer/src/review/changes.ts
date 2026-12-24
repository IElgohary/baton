import { parseUnifiedDiff, type DiffLine, type ParsedFileDiff } from '../../../shared/review/diff'
import type { PrDetails } from '../../../shared/review/types'
import type { DiffViewerEntry } from './diff-types'

export type DiffState =
  | { status: 'loading' }
  | { status: 'loaded'; rawDiff: string }
  | { status: 'error'; message: string }

export type PrDetailsState =
  | { status: 'loading' }
  | { status: 'loaded'; details: PrDetails }
  | { status: 'error'; message: string }

const EMPTY_HIGHLIGHTED_LINES: ReadonlySet<DiffLine> = new Set<DiffLine>()

/** Map parsed diff files to the entries DiffViewer renders. */
export function buildChangesEntries(rawDiff: string): DiffViewerEntry[] {
  return parseUnifiedDiff(rawDiff).map((fileDiff: ParsedFileDiff) => ({
    file: fileDiff.path,
    fileDiff,
    visibleHunks: fileDiff.hunks,
    hiddenHunkCount: 0,
    highlightedLines: EMPTY_HIGHLIGHTED_LINES,
    comments: [],
    defaultCollapsed: false
  }))
}
