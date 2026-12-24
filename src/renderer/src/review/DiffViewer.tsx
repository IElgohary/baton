import { useMemo } from 'react'
import type { PrCommentDraft, PrCommentDraftSide, PrCommentDraftStatus, PrInlineComment } from '../../../shared/review/types'
import { commentOnlyEntries } from './comment-anchors'
import type { DiffLayout } from './diff-layout'
import type { DiffNavigationTarget, DiffViewerEntry } from './diff-types'
import { FileDiffCard } from './FileDiffCard'
import type { PrDiffLocation } from './prDiffLocation'

export function DiffViewer({
  entries,
  layout,
  viewedFiles,
  onToggleViewed,
  prDrafts = [],
  prInlineComments = [],
  onAddPrComment,
  onUpdatePrDraft,
  onPostPrDraft,
  onOpenExternal,
  onGoToFile,
  navigationTarget = null
}: {
  entries: readonly DiffViewerEntry[]
  layout: DiffLayout
  viewedFiles: ReadonlySet<string>
  onToggleViewed: (file: string) => void
  prDrafts?: readonly PrCommentDraft[]
  prInlineComments?: readonly PrInlineComment[]
  onAddPrComment?: (input: { path: string; line: number; side: PrCommentDraftSide; body: string }) => Promise<void> | void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  /** Jump from a PR draft callout to its file and line. */
  onGoToFile?: (location: PrDiffLocation) => void
  /** Reveals (and highlights) a requested file/line, for example from the Overview drafts panel. */
  navigationTarget?: DiffNavigationTarget | null
}) {
  const allEntries = useMemo(
    () => [...entries, ...commentOnlyEntries(entries, prDrafts, prInlineComments)],
    [entries, prDrafts, prInlineComments]
  )

  if (allEntries.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-neutral-300 bg-white/60 p-6 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900/40">
        No changed files to display for this view.
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {allEntries.map((entry) => (
        <FileDiffCard
          key={entry.file}
          file={entry.file}
          fileDiff={entry.fileDiff}
          visibleHunks={entry.visibleHunks}
          hiddenHunkCount={entry.hiddenHunkCount}
          highlightedLines={entry.highlightedLines}
          comments={entry.comments}
          prDrafts={prDrafts}
          prInlineComments={prInlineComments}
          layout={layout}
          defaultCollapsed={entry.defaultCollapsed}
          viewed={viewedFiles.has(entry.file)}
          onToggleViewed={() => onToggleViewed(entry.file)}
          onAddPrComment={onAddPrComment}
          onUpdatePrDraft={onUpdatePrDraft}
          onPostPrDraft={onPostPrDraft}
          onOpenExternal={onOpenExternal}
          onGoToFile={onGoToFile}
          navigationTarget={navigationTarget}
        />
      ))}
    </div>
  )
}
