import { useEffect, useMemo, useRef, useState } from 'react'
import { anchorComments, matchesDiffFile, type DiffHunk, type DiffLine, type FileStatus, type ParsedFileDiff } from '../../../shared/review/diff'
import { normalizeGuidePath, type ReviewGuideComment } from '../../../shared/review/reviewGuide'
import type { PrCommentDraft, PrCommentDraftSide, PrCommentDraftStatus, PrInlineComment } from '../../../shared/review/types'
import { anchorPrDrafts, anchorPrInlineComments, draftsForFile, hunksContainLine, inlineCommentsForFile } from './comment-anchors'
import { CommentCallout } from './CommentCallout'
import type { DiffLayout } from './diff-layout'
import { fileCardDomId, splitDirAndBase } from './diff-render'
import type { DiffLineTarget, DiffNavigationTarget, InlineDraftTarget } from './diff-types'
import { InlineCommentComposer } from './InlineCommentComposer'
import { detectLanguage, ensureLanguageLoaded, isLanguageReady } from './highlight'
import { PrDraftCallout } from './PrDraftCallout'
import { PrInlineCommentCallout } from './PrInlineCommentCallout'
import type { PrDiffLocation } from './prDiffLocation'
import { SplitHunkSection } from './SplitHunk'
import { UnifiedHunkSection } from './UnifiedHunk'

const STATUS_META: Record<FileStatus, { label: string; title: string; cls: string }> = {
  modified: {
    label: 'M',
    title: 'Modified',
    cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
  },
  added: {
    label: 'A',
    title: 'Added',
    cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
  },
  deleted: {
    label: 'D',
    title: 'Deleted',
    cls: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300'
  },
  renamed: {
    label: 'R',
    title: 'Renamed',
    cls: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300'
  }
}

export interface FileDiffCardProps {
  file: string
  fileDiff: ParsedFileDiff | null
  visibleHunks: readonly DiffHunk[]
  hiddenHunkCount: number
  highlightedLines: ReadonlySet<DiffLine>
  comments: readonly ReviewGuideComment[]
  prDrafts?: readonly PrCommentDraft[]
  prInlineComments?: readonly PrInlineComment[]
  layout: DiffLayout
  defaultCollapsed?: boolean
  viewed: boolean
  onToggleViewed: () => void
  onAddPrComment?: (input: { path: string; line: number; side: PrCommentDraftSide; body: string }) => Promise<void> | void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  onGoToFile?: (location: PrDiffLocation) => void
  /** A requested jump from outside the diff; only the card that covers its path reacts. */
  navigationTarget?: DiffNavigationTarget | null
}

export function FileDiffCard({
  file,
  fileDiff,
  visibleHunks,
  hiddenHunkCount,
  highlightedLines,
  comments,
  prDrafts = [],
  prInlineComments = [],
  layout,
  defaultCollapsed = false,
  viewed,
  onToggleViewed,
  onAddPrComment,
  onUpdatePrDraft,
  onPostPrDraft,
  onOpenExternal,
  onGoToFile,
  navigationTarget
}: FileDiffCardProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const [showAllHunks, setShowAllHunks] = useState(false)
  const [readyTick, setReadyTick] = useState(0)
  const [composing, setComposing] = useState<InlineDraftTarget | null>(null)
  const [navLine, setNavLine] = useState<DiffLineTarget | null>(null)
  const cardRef = useRef<HTMLElement>(null)
  const handledNavigation = useRef<number | null>(null)

  useEffect(() => {
    setCollapsed(defaultCollapsed)
    setShowAllHunks(false)
    setComposing(null)
  }, [file, defaultCollapsed])

  const coversNavigationTarget = useMemo(() => {
    if (!navigationTarget) return false
    return fileDiff
      ? matchesDiffFile(fileDiff, navigationTarget.path)
      : normalizeGuidePath(navigationTarget.path) === normalizeGuidePath(file)
  }, [navigationTarget, fileDiff, file])

  // A "Go to file" request expands this card (and every hunk, if the line is hidden) and marks the line.
  useEffect(() => {
    if (!navigationTarget || !coversNavigationTarget) {
      handledNavigation.current = navigationTarget?.requestId ?? null
      setNavLine(null)
      return
    }
    if (handledNavigation.current === navigationTarget.requestId) return
    handledNavigation.current = navigationTarget.requestId
    const target: DiffLineTarget = { line: navigationTarget.line, side: navigationTarget.side }
    setCollapsed(false)
    setNavLine(target)
    if (!hunksContainLine(visibleHunks, target)) setShowAllHunks(true)
  }, [navigationTarget, coversNavigationTarget, visibleHunks])

  // The target line is only in the DOM once the card is expanded, so scroll after that render lands.
  useEffect(() => {
    if (!navLine) return
    const side = navLine.side === 'LEFT' ? 'old' : 'new'
    const line = cardRef.current?.querySelector(`[data-diff-${side}-line="${navLine.line}"]`)
    const scroller = line instanceof HTMLElement ? line : cardRef.current
    scroller?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [navLine, collapsed, showAllHunks])

  useEffect(() => {
    const lang = detectLanguage(file)
    if (!lang || isLanguageReady(lang)) return
    let cancelled = false
    ensureLanguageLoaded(lang).then(() => {
      if (!cancelled) setReadyTick((n) => n + 1)
    }).catch(() => {})
    return () => {
      cancelled = true
    }
  }, [file])

  const displayedHunks = showAllHunks && fileDiff ? fileDiff.hunks : visibleHunks
  const { byLine, unanchored } = useMemo(
    () => anchorComments(displayedHunks, comments),
    [displayedHunks, comments]
  )
  const filePrDrafts = useMemo(
    () => draftsForFile(prDrafts, fileDiff, file),
    [prDrafts, fileDiff, file]
  )
  const { byLine: draftsByLine, unanchored: unanchoredDrafts } = useMemo(
    () => anchorPrDrafts(displayedHunks, filePrDrafts),
    [displayedHunks, filePrDrafts]
  )
  const filePrInlineComments = useMemo(
    () => inlineCommentsForFile(prInlineComments, fileDiff, file),
    [prInlineComments, fileDiff, file]
  )
  const { byLine: prCommentsByLine, unanchored: unanchoredPrComments } = useMemo(
    () => anchorPrInlineComments(displayedHunks, filePrInlineComments),
    [displayedHunks, filePrInlineComments]
  )

  const handleSubmitCompose = onAddPrComment
    ? async (target: InlineDraftTarget, body: string) => {
        await onAddPrComment({ path: file, line: target.line, side: target.side, body })
        setComposing(null)
      }
    : undefined

  const statusMeta = fileDiff ? STATUS_META[fileDiff.status] : null
  const { dir, base } = splitDirAndBase(file)
  const warningCount = comments.filter((c) => c.severity === 'warning' || c.severity === 'error').length

  return (
    <section
      ref={cardRef}
      id={fileCardDomId(file)}
      className="overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-2xs dark:border-neutral-800 dark:bg-neutral-900"
    >
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-neutral-200 bg-neutral-100/95 px-3 py-2 backdrop-blur-xs dark:border-neutral-800 dark:bg-neutral-900/95">
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? `Expand ${file}` : `Collapse ${file}`}
          className="rounded px-1.5 py-0.5 text-xs text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          {collapsed ? '▸' : '▾'}
        </button>

        {statusMeta && (
          <span
            title={statusMeta.title}
            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${statusMeta.cls}`}
          >
            {statusMeta.label}
          </span>
        )}

        <div className="min-w-0 flex-1 truncate font-mono text-xs" title={file}>
          {dir && <span className="text-neutral-500 dark:text-neutral-400">{dir}</span>}
          <span className="font-semibold text-neutral-900 dark:text-neutral-100">{base}</span>
          {fileDiff?.status === 'renamed' && fileDiff.oldPath && fileDiff.oldPath !== fileDiff.newPath && (
            <span className="ml-2 text-[11px] text-neutral-500">← {fileDiff.oldPath}</span>
          )}
        </div>

        {fileDiff && !fileDiff.binary && (
          <span className="flex items-center gap-1.5 font-mono text-xs">
            <span className="text-emerald-600 dark:text-emerald-400">+{fileDiff.additions}</span>
            <span className="text-rose-600 dark:text-rose-400">-{fileDiff.deletions}</span>
          </span>
        )}

        {comments.length > 0 && (
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              warningCount > 0
                ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                : 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300'
            }`}
          >
            {warningCount > 0 ? `⚠ ${warningCount}` : `💬 ${comments.length}`}
          </span>
        )}

        {hiddenHunkCount > 0 && (
          <button
            type="button"
            onClick={() => {
              setShowAllHunks((s) => !s)
              if (collapsed) setCollapsed(false)
            }}
            className="rounded border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
          >
            {showAllHunks ? 'Focus step hunks' : `Show ${hiddenHunkCount} other hunk${hiddenHunkCount === 1 ? '' : 's'}`}
          </button>
        )}

        {filePrDrafts.length > 0 && (
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
            PR: {filePrDrafts.length}
          </span>
        )}

        {filePrInlineComments.length > 0 && (
          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
            Review: {filePrInlineComments.length}
          </span>
        )}

        <label className="ml-1 flex cursor-pointer select-none items-center gap-1.5 rounded border border-neutral-300 bg-white px-2 py-0.5 text-xs text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300">
          <input
            type="checkbox"
            checked={viewed}
            onChange={() => {
              const nextViewed = !viewed
              onToggleViewed()
              if (nextViewed) setCollapsed(true)
            }}
            className="accent-indigo-600"
          />
          Viewed
        </label>
      </header>

      {!collapsed && (
        <div>
          {(unanchored.length > 0 || unanchoredDrafts.length > 0 || unanchoredPrComments.length > 0) && (
            <div
              data-diff-anchor="file"
              data-file={file}
              className="border-b border-neutral-200 bg-neutral-50/80 px-4 py-2 dark:border-neutral-800 dark:bg-neutral-950/60"
            >
              {unanchored.map((c) => (
                <CommentCallout key={c.id} comment={c} />
              ))}
              {unanchoredPrComments.map((c) => (
                <PrInlineCommentCallout key={c.id} comment={c} onOpenExternal={onOpenExternal} />
              ))}
              {unanchoredDrafts.map((d) => (
                <PrDraftCallout
                  key={d.id}
                  draft={d}
                  onUpdate={onUpdatePrDraft}
                  onPost={onPostPrDraft}
                  onOpenExternal={onOpenExternal}
                  onGoToFile={onGoToFile}
                />
              ))}
            </div>
          )}

          {!fileDiff ? (
            <div className="px-4 py-4 text-xs text-neutral-500">
              No diff changes recorded for this file against base.
            </div>
          ) : fileDiff.binary ? (
            <div className="px-4 py-4 text-xs text-neutral-500">
              Binary file changed.
            </div>
          ) : displayedHunks.length === 0 ? (
            <div className="flex items-center justify-between px-4 py-4 text-xs text-neutral-500">
              <span>No hunks match this step’s line range in the current diff view.</span>
              {hiddenHunkCount > 0 && !showAllHunks && (
                <button
                  type="button"
                  onClick={() => setShowAllHunks(true)}
                  className="text-indigo-600 underline dark:text-indigo-400"
                >
                  Show all {hiddenHunkCount} hunk{hiddenHunkCount === 1 ? '' : 's'}
                </button>
              )}
            </div>
          ) : layout === 'unified' ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <tbody>
                  {displayedHunks.map((hunk, i) => (
                    <UnifiedHunkSection
                      key={i}
                      filePath={file}
                      hunk={hunk}
                      highlightedLines={highlightedLines}
                      navLine={navLine}
                      commentsByLine={byLine}
                      draftsByLine={draftsByLine}
                      prCommentsByLine={prCommentsByLine}
                      composing={composing}
                      onStartCompose={onAddPrComment ? (t) => setComposing(t) : undefined}
                      onSubmitCompose={handleSubmitCompose}
                      onCancelCompose={() => setComposing(null)}
                      onUpdatePrDraft={onUpdatePrDraft}
                      onPostPrDraft={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                      readyTick={readyTick}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[780px] table-fixed border-collapse">
                <colgroup>
                  <col className="w-11" />
                  <col className="w-5" />
                  <col />
                  <col className="w-11" />
                  <col className="w-5" />
                  <col />
                </colgroup>
                <tbody>
                  {displayedHunks.map((hunk, i) => (
                    <SplitHunkSection
                      key={i}
                      filePath={file}
                      hunk={hunk}
                      highlightedLines={highlightedLines}
                      navLine={navLine}
                      commentsByLine={byLine}
                      draftsByLine={draftsByLine}
                      prCommentsByLine={prCommentsByLine}
                      composing={composing}
                      onStartCompose={onAddPrComment ? (t) => setComposing(t) : undefined}
                      onSubmitCompose={handleSubmitCompose}
                      onCancelCompose={() => setComposing(null)}
                      onUpdatePrDraft={onUpdatePrDraft}
                      onPostPrDraft={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                      readyTick={readyTick}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}
