/** The bar under the step: previous step, a mark-reviewed-and-advance button, and the keyboard tip. */
export function ReviewStepFooter({
  index,
  total,
  reviewed,
  onPrevious,
  onMarkReviewedAndNext,
  onMarkReviewedAndFinish
}: {
  /** The zero-based position of the step. */
  index: number
  total: number
  reviewed: boolean
  onPrevious: () => void
  onMarkReviewedAndNext: () => void
  onMarkReviewedAndFinish: () => void
}) {
  return (
                  <footer className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neutral-200 bg-white px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
                    <button
                      type="button"
                      className="btn"
                      disabled={index === 0}
                      onClick={onPrevious}
                    >
                      ← Previous step
                    </button>
                    <div className="text-xs text-neutral-500">
                      Step {index + 1} of {total} · Tip: use <kbd className="rounded border border-neutral-300 px-1 font-mono dark:border-neutral-700">[</kbd> and <kbd className="rounded border border-neutral-300 px-1 font-mono dark:border-neutral-700">]</kbd> to navigate
                    </div>
                    {index < total - 1 ? (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={onMarkReviewedAndNext}
                      >
                        Mark reviewed & Next step →
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={onMarkReviewedAndFinish}
                      >
                        {reviewed ? '✓ Done reviewing' : '✓ Mark reviewed & Finish'}
                      </button>
                    )}
                  </footer>
  )
}
