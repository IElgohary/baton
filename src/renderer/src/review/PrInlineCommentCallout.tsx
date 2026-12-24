import type { PrInlineComment } from '../../../shared/review/types'
import { Markdown } from '../ui/Markdown'
import { prInlineCommentIsOutdated, prInlineCommentLine, prInlineCommentSide } from './comment-anchors'

/**
 * A GitHub inline review comment, rendered read-only at its line. Drafts get the editable `PrDraftCallout`; this is
 * someone else's comment, so the only action is opening it on GitHub.
 */
export function PrInlineCommentCallout({
  comment,
  onOpenExternal
}: {
  comment: PrInlineComment
  onOpenExternal?: (url: string) => void
}) {
  const line = prInlineCommentLine(comment)
  const side = prInlineCommentSide(comment)
  const outdated = prInlineCommentIsOutdated(comment)

  return (
    <div
      data-diff-callout="github-inline-comment"
      data-comment-id={comment.id}
      data-side={side}
      data-line={line ?? undefined}
      data-outdated={outdated ? 'true' : undefined}
      className="my-1.5 rounded-md border border-indigo-300 bg-indigo-50/85 px-3 py-2 font-sans text-xs whitespace-normal text-neutral-900 shadow-2xs dark:border-indigo-800/80 dark:bg-indigo-950/40 dark:text-neutral-100"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-indigo-200/80 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-indigo-950 uppercase dark:bg-indigo-900/80 dark:text-indigo-200">
            Review comment
          </span>
          {comment.author && (
            <span className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] font-medium dark:bg-white/10">
              @{comment.author}
            </span>
          )}
          {line != null && (
            <span className="font-mono text-[11px] opacity-75">
              Line {line} ({side})
            </span>
          )}
          {outdated && (
            <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-900 dark:bg-amber-900/70 dark:text-amber-200">
              Outdated
            </span>
          )}
        </div>
        {comment.html_url && onOpenExternal && (
          <button
            type="button"
            onClick={() => onOpenExternal(comment.html_url!)}
            className="rounded border border-indigo-300 px-2 py-0.5 text-[11px] text-indigo-700 hover:bg-indigo-100 dark:border-indigo-700 dark:text-indigo-300 dark:hover:bg-indigo-950"
          >
            View on GitHub
          </button>
        )}
      </div>
      {comment.body.trim() ? (
        <Markdown text={comment.body} className="text-xs leading-relaxed" />
      ) : (
        <p className="text-xs opacity-75">No comment text.</p>
      )}
    </div>
  )
}
