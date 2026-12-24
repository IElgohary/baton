import { anchorComments, matchesDiffFile, type DiffHunk, type DiffLine, type ParsedFileDiff } from '../../../shared/review/diff'
import { normalizeGuidePath, type ReviewGuideComment } from '../../../shared/review/reviewGuide'
import type { PrCommentDraft, PrCommentDraftSide, PrInlineComment } from '../../../shared/review/types'
import type { DiffViewerEntry, DiffLineTarget, InlineDraftTarget } from './diff-types'
import { draftSide } from './prDiffLocation'

export function targetForLine(line: DiffLine): InlineDraftTarget | null {
  if (line.kind === 'del') {
    return line.oldLine !== null ? { line: line.oldLine, side: 'LEFT' } : null
  }
  return line.newLine !== null ? { line: line.newLine, side: 'RIGHT' } : null
}

/**
 * Find the diff line a comment on `side` at `line` belongs to. LEFT prefers a deletion line (its `oldLine` is the
 * commented line), RIGHT prefers an addition line (its `newLine` is). Context lines work for both sides.
 */
export function lineForSide(
  lines: readonly DiffLine[],
  line: number,
  side: PrCommentDraftSide
): DiffLine | undefined {
  if (side === 'LEFT') {
    return lines.find((l) => l.oldLine === line && l.kind === 'del') ?? lines.find((l) => l.oldLine === line)
  }
  return lines.find((l) => l.newLine === line && l.kind === 'add') ?? lines.find((l) => l.newLine === line)
}

export function pushTo<T>(map: Map<DiffLine, T[]>, line: DiffLine, item: T): void {
  const list = map.get(line)
  if (list) list.push(item)
  else map.set(line, [item])
}

export function hunksContainLine(hunks: readonly DiffHunk[], target: DiffLineTarget): boolean {
  return hunks.some((h) =>
    h.lines.some((l) => (target.side === 'LEFT' ? l.oldLine : l.newLine) === target.line)
  )
}

/** Drafts with no line, or a line outside the visible hunks, stay in `unanchored` so nothing is hidden. */
export function anchorPrDrafts(
  visibleHunks: readonly DiffHunk[],
  drafts: readonly PrCommentDraft[]
): { byLine: Map<DiffLine, PrCommentDraft[]>; unanchored: PrCommentDraft[] } {
  const byLine = new Map<DiffLine, PrCommentDraft[]>()
  const unanchored: PrCommentDraft[] = []
  const allLines = visibleHunks.flatMap((h) => h.lines)

  for (const draft of drafts) {
    const target =
      draft.line == null ? undefined : lineForSide(allLines, draft.line, draftSide(draft))
    if (target) pushTo(byLine, target, draft)
    else unanchored.push(draft)
  }
  return { byLine, unanchored }
}

/**
 * Anchor GitHub inline review comments by file, line and side. An outdated comment (`line === null`) falls back to
 * `original_line`; anything that still cannot be placed stays in `unanchored`.
 */
export function anchorPrInlineComments(
  visibleHunks: readonly DiffHunk[],
  comments: readonly PrInlineComment[]
): { byLine: Map<DiffLine, PrInlineComment[]>; unanchored: PrInlineComment[] } {
  const byLine = new Map<DiffLine, PrInlineComment[]>()
  const unanchored: PrInlineComment[] = []
  const allLines = visibleHunks.flatMap((h) => h.lines)

  for (const comment of comments) {
    const line = comment.line ?? comment.original_line
    const target = line == null ? undefined : lineForSide(allLines, line, prInlineCommentSide(comment))
    if (target) pushTo(byLine, target, comment)
    else unanchored.push(comment)
  }
  return { byLine, unanchored }
}

export function prInlineCommentSide(comment: PrInlineComment): PrCommentDraftSide {
  return comment.side === 'LEFT' ? 'LEFT' : 'RIGHT'
}

/** Where a comment was written, and whether GitHub no longer tracks it to the current diff. */
export function prInlineCommentLine(comment: PrInlineComment): number | null {
  return comment.line ?? comment.original_line
}

export function prInlineCommentIsOutdated(comment: PrInlineComment): boolean {
  return comment.line == null && comment.original_line != null
}

const NO_HIGHLIGHTED_LINES: ReadonlySet<DiffLine> = new Set<DiffLine>()

export function entryCoversFile(entry: DiffViewerEntry, filePath: string): boolean {
  return entry.fileDiff
    ? matchesDiffFile(entry.fileDiff, filePath)
    : normalizeGuidePath(entry.file) === normalizeGuidePath(filePath)
}

/**
 * PR comments can outlive the local diff (or point at a file this step didn't touch). Add a comment-only card for
 * those paths so their fallback area stays visible instead of the comment silently disappearing.
 */
export function commentOnlyEntries(
  entries: readonly DiffViewerEntry[],
  prDrafts: readonly PrCommentDraft[],
  prInlineComments: readonly PrInlineComment[]
): DiffViewerEntry[] {
  const paths: string[] = []
  const addPath = (path: string | undefined) => {
    if (!path) return
    const normalized = normalizeGuidePath(path)
    if (!normalized) return
    if (entries.some((e) => entryCoversFile(e, path))) return
    if (paths.some((p) => normalizeGuidePath(p) === normalized)) return
    paths.push(path)
  }

  for (const comment of prInlineComments) addPath(comment.path)
  for (const draft of prDrafts) {
    if (draft.kind === 'inline' && draft.status !== 'discarded') addPath(draft.path)
  }

  return paths.map((file) => ({
    file,
    fileDiff: null,
    visibleHunks: [],
    hiddenHunkCount: 0,
    highlightedLines: NO_HIGHLIGHTED_LINES,
    comments: [],
    defaultCollapsed: false
  }))
}

/** The inline PR drafts that belong on one file card: not discarded, and their path covers this file. */
export function draftsForFile(
  drafts: readonly PrCommentDraft[],
  fileDiff: ParsedFileDiff | null,
  file: string
): PrCommentDraft[] {
  return drafts.filter(
    (d) =>
      d.kind === 'inline' &&
      d.path &&
      d.status !== 'discarded' &&
      (fileDiff ? matchesDiffFile(fileDiff, d.path) : normalizeGuidePath(d.path) === normalizeGuidePath(file))
  )
}

/** The GitHub inline review comments whose path covers this file card. */
export function inlineCommentsForFile(
  comments: readonly PrInlineComment[],
  fileDiff: ParsedFileDiff | null,
  file: string
): PrInlineComment[] {
  return comments.filter((c) =>
    c.path
      ? fileDiff
        ? matchesDiffFile(fileDiff, c.path)
        : normalizeGuidePath(c.path) === normalizeGuidePath(file)
      : false
  )
}
