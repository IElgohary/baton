import type { DiffHunk, DiffLine, ParsedFileDiff } from '../../../shared/review/diff'
import type { ReviewGuideComment } from '../../../shared/review/reviewGuide'
import type { PrCommentDraft, PrCommentDraftSide, PrCommentDraftStatus, PrInlineComment } from '../../../shared/review/types'
import type { PrDiffLocation } from './prDiffLocation'

/** A line in the diff where a comment can start: its line number on the LEFT (old) or RIGHT (new) side. */
export interface InlineDraftTarget {
  line: number
  side: PrCommentDraftSide
}

/** A line the diff should reveal: used by "Go to file" to expand, scroll to and highlight it. */
export type DiffLineTarget = InlineDraftTarget

/** A requested jump, with a request id so repeating the same jump scrolls again. */
export interface DiffNavigationTarget extends PrDiffLocation {
  requestId: number
}

export interface DiffViewerEntry {
  file: string
  fileDiff: ParsedFileDiff | null
  visibleHunks: readonly DiffHunk[]
  hiddenHunkCount: number
  highlightedLines: ReadonlySet<DiffLine>
  comments: readonly ReviewGuideComment[]
  defaultCollapsed?: boolean
}

/** Props shared by the unified and split hunk sections: one hunk with its comments, and the compose and draft actions. */
export interface HunkSectionProps {
  filePath: string
  hunk: DiffHunk
  highlightedLines: ReadonlySet<DiffLine>
  navLine: DiffLineTarget | null
  commentsByLine: ReadonlyMap<DiffLine, ReviewGuideComment[]>
  draftsByLine: ReadonlyMap<DiffLine, PrCommentDraft[]>
  prCommentsByLine: ReadonlyMap<DiffLine, PrInlineComment[]>
  composing: InlineDraftTarget | null
  onStartCompose?: (target: InlineDraftTarget) => void
  onSubmitCompose?: (target: InlineDraftTarget, body: string) => Promise<void>
  onCancelCompose?: () => void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  onGoToFile?: (location: PrDiffLocation) => void
  readyTick: number
}
