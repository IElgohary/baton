import { Markdown } from '../ui/Markdown'

/** The guide's summary, collapsible, with the step, file and issue counts beside its title. */
export function ReviewSummaryCard({
  summary,
  expanded,
  onToggle,
  stepCount,
  fileCount,
  errors,
  warnings
}: {
  summary: string
  expanded: boolean
  onToggle: () => void
  stepCount: number
  fileCount: number
  errors: number
  warnings: number
}) {
  return (
                  <section className="rounded-lg border border-neutral-200 bg-white p-4 shadow-2xs dark:border-neutral-800 dark:bg-neutral-900">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={onToggle}
                        className="flex items-center gap-2 text-left text-sm font-semibold"
                      >
                        <span className="text-xs text-neutral-500">{expanded ? '▾' : '▸'}</span>
                        <span>Review Summary</span>
                      </button>
                      <div className="flex items-center gap-2 text-xs text-neutral-500">
                        <span>{stepCount} step{stepCount === 1 ? '' : 's'}</span>
                        <span>·</span>
                        <span>{fileCount} changed file{fileCount === 1 ? '' : 's'}</span>
                        {errors > 0 && (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-800 dark:bg-rose-950 dark:text-rose-300">
                            {errors} issue{errors === 1 ? '' : 's'}
                          </span>
                        )}
                        {warnings > 0 && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                            {warnings} warning{warnings === 1 ? '' : 's'}
                          </span>
                        )}
                      </div>
                    </div>
                    {expanded && (
                      <div className="mt-3 border-t border-neutral-200 pt-3 text-sm text-neutral-800 dark:border-neutral-800 dark:text-neutral-200">
                        <Markdown text={summary} />
                      </div>
                    )}
                  </section>
  )
}
