import { Markdown } from '../ui/Markdown'
import type { PrDetailsState } from './changes'

/** Read-only PR context shown above the diff: the PR description, then its comments and reviews. */
export function PrDetailsSections({ state }: { state: PrDetailsState }) {
  const details = state.status === 'loaded' ? state.details : null
  const status = (loading: string, empty: string) =>
    state.status === 'loading'
      ? <p className="text-sm text-neutral-500">{loading}</p>
      : state.status === 'error'
        ? <p className="text-sm whitespace-pre-wrap text-red-700 dark:text-red-300">{state.message}</p>
        : !details
          ? null
          : details.body.trim()
            ? <Markdown text={details.body} className="text-sm" />
            : <p className="text-sm text-neutral-500">{empty}</p>

  return (
    <>
      <details className="overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
        <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Description</summary>
        <div className="border-t border-neutral-200 px-3 py-2 dark:border-neutral-800">
          {status('Loading PR description…', 'No description provided.')}
        </div>
      </details>

      <details className="overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
        <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Conversation</summary>
        <div className="flex flex-col gap-3 border-t border-neutral-200 px-3 py-2 dark:border-neutral-800">
          {state.status === 'loading' && <p className="text-sm text-neutral-500">Loading conversation…</p>}
          {state.status === 'error' && <p className="text-sm whitespace-pre-wrap text-red-700 dark:text-red-300">{state.message}</p>}
          {details && details.comments.length === 0 && details.reviews.length === 0 && (
            <p className="text-sm text-neutral-500">No comments or reviews yet.</p>
          )}
          {details?.comments.map((comment, i) => (
            <div key={`comment-${comment.id ?? i}`} className="border-l-2 border-neutral-200 pl-3 dark:border-neutral-700">
              <div className="text-xs text-neutral-500"><span className="font-medium text-neutral-700 dark:text-neutral-300">{comment.author ? `@${comment.author}` : 'Unknown author'}</span> commented</div>
              {comment.body.trim()
                ? <Markdown text={comment.body} className="text-sm" />
                : <p className="text-sm text-neutral-500">No comment text.</p>}
            </div>
          ))}
          {details?.reviews.map((review, i) => (
            <div key={`review-${review.id ?? i}`} className="border-l-2 border-indigo-200 pl-3 dark:border-indigo-800">
              <div className="text-xs text-neutral-500">
                <span className="font-medium text-neutral-700 dark:text-neutral-300">{review.author ? `@${review.author}` : 'Unknown author'}</span> reviewed
                {review.state && <span className="ml-1.5 rounded bg-neutral-100 px-1.5 py-0.5 font-medium text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">{review.state}</span>}
              </div>
              {review.body.trim()
                ? <Markdown text={review.body} className="text-sm" />
                : <p className="text-sm text-neutral-500">No review text.</p>}
            </div>
          ))}
        </div>
      </details>
    </>
  )
}
