import { normalizeGuidePath, type ReviewGuideStep } from '../../../shared/review/reviewGuide'
import { Markdown } from '../ui/Markdown'

/** The active walkthrough step: its title, its checkbox, its description, the files it names, and any checklist note. */
export function ReviewStepCard({
  step,
  index,
  total,
  reviewed,
  onToggleReviewed,
  onScrollToFile
}: {
  step: ReviewGuideStep
  /** The zero-based position of the step. */
  index: number
  total: number
  reviewed: boolean
  onToggleReviewed: () => void
  onScrollToFile: (path: string) => void
}) {
  return (
                  <section className="rounded-lg border border-indigo-200 bg-white p-4 shadow-2xs dark:border-indigo-900/70 dark:bg-neutral-900">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-[11px] font-semibold tracking-wide text-indigo-600 uppercase dark:text-indigo-400">
                          Step {index + 1} of {total}
                        </div>
                        <h2 className="mt-0.5 text-base font-semibold text-neutral-900 dark:text-neutral-100">
                          {step.title}
                        </h2>
                      </div>
                      <label className="flex cursor-pointer select-none items-center gap-2 rounded-md border border-neutral-300 bg-neutral-50 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:hover:bg-neutral-800">
                        <input
                          type="checkbox"
                          checked={reviewed}
                          onChange={onToggleReviewed}
                          className="accent-indigo-600"
                        />
                        Mark step reviewed
                      </label>
                    </div>

                    {step.description && (
                      <div className="mt-3 text-sm leading-relaxed text-neutral-800 dark:text-neutral-200">
                        <Markdown text={step.description} />
                      </div>
                    )}

                    {step.files.length > 0 && (
                      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-neutral-200/80 pt-3 dark:border-neutral-800">
                        <span className="mr-1 text-xs font-medium text-neutral-500">Files:</span>
                        {step.files.map((f) => {
                          const hunkRanges = step.hunks.filter(
                            (h) => normalizeGuidePath(h.file) === normalizeGuidePath(f)
                          )
                          return (
                            <button
                              key={f}
                              type="button"
                              onClick={() => onScrollToFile(f)}
                              className="inline-flex items-center gap-1 rounded-md border border-neutral-200 bg-neutral-100 px-2 py-0.5 font-mono text-xs text-neutral-800 hover:border-indigo-300 hover:bg-indigo-50 dark:border-neutral-800 dark:bg-neutral-800/80 dark:text-neutral-200 dark:hover:border-indigo-700"
                            >
                              <span>{f}</span>
                              {hunkRanges.length > 0 && (
                                <span className="text-[10px] text-indigo-600 dark:text-indigo-400">
                                  ({hunkRanges.map((r) => `L${r.startLine}–${r.endLine}`).join(', ')})
                                </span>
                              )}
                            </button>
                          )
                        })}
                      </div>
                    )}

                    {step.hunks.length === 0 && step.comments.length === 0 && (
                      <div className="mt-3 rounded-md border border-dashed border-indigo-300 bg-indigo-50/50 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-800 dark:bg-indigo-950/30 dark:text-indigo-200">
                        ✓ Manual verification / checklist step — no specific diff hunks are highlighted.{step.files.length > 0 ? ' Referenced files below are collapsed by default; click any header to inspect.' : ''}
                      </div>
                    )}
                  </section>
  )
}
