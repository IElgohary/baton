import { useMemo } from 'react'
import type { Board, Task } from '../../../shared/board/types'
import type { PrInlineComment } from '../../../shared/review/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, type Act } from '../app/api'
import { FinishPanel } from '../delivery/FinishPanel'
import { buildChangesEntries, type DiffState } from './changes'
import { DiffViewer } from './DiffViewer'
import type { DiffLayout } from './diff-layout'
import type { DiffNavigationTarget } from './diff-types'
import type { PrDiffLocation } from './prDiffLocation'

/** The Changes tab: finish controls, layout toggle, and the parsed diff with explicit loading/error/empty states. */
export function ChangesTab({
  task,
  board,
  busy,
  act,
  verification,
  diff,
  layout,
  onLayoutChange,
  viewedFiles,
  onToggleViewed,
  onRetry,
  prInlineComments = [],
  onGoToFile,
  navigationTarget = null
}: {
  task: Task
  board: Board
  busy: boolean
  act: Act
  verification?: TaskVerification | null
  diff: DiffState
  layout: DiffLayout
  onLayoutChange: (layout: DiffLayout) => void
  viewedFiles: ReadonlySet<string>
  onToggleViewed: (file: string) => void
  onRetry: () => void
  /** GitHub inline review comments, anchored to their file/line/side in the diff. */
  prInlineComments?: readonly PrInlineComment[]
  /** Jump from an inline draft callout to its file and line. */
  onGoToFile?: (location: PrDiffLocation) => void
  /** A requested jump from elsewhere in the dialog, revealed and highlighted by the diff. */
  navigationTarget?: DiffNavigationTarget | null
}) {
  const entries = useMemo(() => (diff.status === 'loaded' ? buildChangesEntries(diff.rawDiff) : []), [diff])
  // Only inline drafts belong next to their diff line; general ones stay in the PR drafts panel.
  const inlinePrDrafts = useMemo(
    () => (task.pr_comment_drafts ?? []).filter((d) => d.kind === 'inline' && d.status !== 'discarded'),
    [task.pr_comment_drafts]
  )
  const canEditPrComments = task.pr_number != null
  const hasPrCommentContent = inlinePrDrafts.length > 0 || prInlineComments.length > 0

  return (
    <div className="flex flex-col gap-3">
      <FinishPanel task={task} board={board} busy={busy} act={act} verification={verification} />

      <div className="hidden rounded-md border border-neutral-300 bg-neutral-100 p-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-800 md:flex"
        role="group" aria-label="Diff layout">
        {(['unified', 'split'] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={layout === option}
            onClick={() => onLayoutChange(option)}
            className={`rounded px-2.5 py-0.5 font-medium ${layout === option
              ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-950 dark:text-neutral-100'
              : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'}`}
          >
            {option === 'unified' ? 'Unified' : 'Split'}
          </button>
        ))}
      </div>

      {diff.status === 'loading' && (
        <div className="rounded-md border border-neutral-200 p-4 text-center text-sm text-neutral-500 dark:border-neutral-800">
          Loading changes…
        </div>
      )}

      {diff.status === 'error' && (
        <div className="rounded-md border border-red-200 bg-red-50/60 p-3 text-sm dark:border-red-900/70 dark:bg-red-950/30">
          <div className="font-medium text-red-800 dark:text-red-300">Could not load changes</div>
          <p className="mt-1 text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">{diff.message}</p>
          <button type="button" className="btn mt-2 text-xs" onClick={onRetry}>Retry</button>
        </div>
      )}

      {diff.status === 'loaded' && entries.length === 0 && !hasPrCommentContent && (
        <div className="rounded-md border border-dashed border-neutral-300 p-6 text-center text-sm text-neutral-500 dark:border-neutral-800">
          No changes found for this task.
        </div>
      )}

      {diff.status === 'loaded' && (entries.length > 0 || hasPrCommentContent) && (
        <DiffViewer
          entries={entries}
          layout={layout}
          viewedFiles={viewedFiles}
          onToggleViewed={onToggleViewed}
          prDrafts={inlinePrDrafts}
          prInlineComments={prInlineComments}
          onUpdatePrDraft={
            canEditPrComments
              ? async (draftId, patch) => {
                  await act(call('updatePrCommentDraft', task.id, draftId, patch))
                }
              : undefined
          }
          onPostPrDraft={
            canEditPrComments
              ? async (draftId) => {
                  await act(call('postPrComment', task.id, draftId))
                }
              : undefined
          }
          onOpenExternal={(url) => void act(call('openExternal', url))}
          onGoToFile={onGoToFile}
          navigationTarget={navigationTarget}
          onAddPrComment={
            canEditPrComments
              ? async ({ path, line, side, body }) => {
                  const saved = await act(
                    call('addPrCommentDraft', task.id, {
                      kind: 'inline',
                      path,
                      line,
                      side,
                      body,
                      status: 'approved'
                    })
                  )
                  // Keep the composer open on failure (act resolves undefined) so the body isn't lost.
                  if (!saved) throw new Error('Saving the PR comment failed.')
                }
              : undefined
          }
        />
      )}
    </div>
  )
}
