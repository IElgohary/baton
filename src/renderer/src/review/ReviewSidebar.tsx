import { countComments, type ReviewGuideStep } from '../../../shared/review/reviewGuide'
import type { SidebarFile, ReviewMode } from './review-guide-view'

/** The left column: the summary entry, the walkthrough steps with their checkboxes, and the changed files. */
export function ReviewSidebar({
  showReviewNav, setShowReviewNav,
  noteCount,
  hasSummary,
  onOpenSummary,
  steps,
  mode,
  activeIndex,
  reviewedSteps,
  reviewedCount,
  onSelectStep,
  onToggleStepReviewed,
  files,
  additions,
  deletions,
  activeFiles,
  viewedFiles,
  onScrollToFile
}: {
  showReviewNav: boolean; setShowReviewNav: (v: boolean) => void
  noteCount: number
  hasSummary: boolean
  onOpenSummary: () => void
  steps: readonly ReviewGuideStep[]
  mode: ReviewMode
  /** The clamped index of the active step. */
  activeIndex: number
  reviewedSteps: ReadonlySet<string>
  reviewedCount: number
  onSelectStep: (index: number) => void
  onToggleStepReviewed: (stepId: string) => void
  files: readonly SidebarFile[]
  additions: number
  deletions: number
  activeFiles: ReadonlySet<string>
  viewedFiles: ReadonlySet<string>
  onScrollToFile: (path: string) => void
}) {
  return (
        <aside id="review-navigation" className={`${showReviewNav ? 'flex' : 'hidden'} z-10 w-full shrink-0 flex-col overflow-y-auto border-r border-neutral-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 max-md:absolute max-md:inset-0 md:flex md:w-80`}>
          <button className="btn mb-3 md:hidden" onClick={() => setShowReviewNav(false)}>Back to review</button>
          {hasSummary && (
            <button
              type="button"
              onClick={onOpenSummary}
              className="mb-3 flex items-center justify-between rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2 text-left text-xs font-medium hover:border-indigo-300 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-indigo-700"
            >
              <span>📋 Overview & Summary</span>
              {noteCount > 0 && (
                <span className="text-[11px] text-neutral-500">
                  {noteCount} note{noteCount === 1 ? '' : 's'}
                </span>
              )}
            </button>
          )}

          {/* Steps List */}
          {steps.length > 0 && (
            <div className="mb-4">
              <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-semibold tracking-wide text-neutral-500 uppercase">
                <span>Walkthrough Steps ({steps.length})</span>
                <span>
                  {reviewedCount}/{steps.length}
                </span>
              </div>
              <div className="flex flex-col gap-1">
                {steps.map((step, i) => {
                  const isActive = mode === 'guided' && i === activeIndex
                  const isDone = reviewedSteps.has(step.id)
                  const stats = countComments(step.comments)
                  return (
                    <div
                      key={step.id}
                      onClick={() => onSelectStep(i)}
                      className={`group flex cursor-pointer items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors ${
                        isActive
                          ? 'border-indigo-400 bg-indigo-50/80 dark:border-indigo-600 dark:bg-indigo-950/50'
                          : 'border-transparent hover:bg-neutral-100 dark:hover:bg-neutral-800/70'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={isDone}
                        aria-label={`Mark "${step.title}" reviewed`}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => onToggleStepReviewed(step.id)}
                        className="mt-0.5 accent-indigo-600"
                      />
                      <div className="min-w-0 flex-1">
                        <div className={`text-xs leading-snug font-medium ${isDone && !isActive ? 'text-neutral-500 line-through' : ''}`}>
                          {step.title}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-neutral-500">
                          <span>
                            {step.files.length > 0
                              ? `${step.files.length} file${step.files.length === 1 ? '' : 's'}`
                              : 'Checklist'}
                          </span>
                          {stats.errors > 0 && (
                            <span className="rounded bg-rose-100 px-1.5 text-[10px] font-semibold text-rose-800 dark:bg-rose-950 dark:text-rose-300">
                              ✕ {stats.errors}
                            </span>
                          )}
                          {stats.warnings > 0 && (
                            <span className="rounded bg-amber-100 px-1.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                              ⚠ {stats.warnings}
                            </span>
                          )}
                          {stats.infos > 0 && (
                            <span className="rounded bg-indigo-100 px-1.5 text-[10px] font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
                              💬 {stats.infos}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>
          )}

          {/* Changed Files List */}
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1 text-[11px] font-semibold tracking-wide text-neutral-500 uppercase">
              <span>Changed Files ({files.length})</span>
              <span className="font-mono text-[10px] normal-case">
                <span className="text-emerald-600 dark:text-emerald-400">+{additions}</span>{' '}
                <span className="text-rose-600 dark:text-rose-400">-{deletions}</span>
              </span>
            </div>
            {files.length === 0 ? (
              <p className="px-1 text-xs text-neutral-500">No changed files.</p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {files.map((item) => {
                  const base = item.path.split('/').pop() ?? item.path
                  const dir = item.path.slice(0, Math.max(0, item.path.length - base.length))
                  const inStep = activeFiles.has(item.path)
                  const isViewed = viewedFiles.has(item.path)
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => onScrollToFile(item.path)}
                      title={item.path}
                      className={`flex items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs transition-colors ${
                        inStep
                          ? 'bg-indigo-50/70 text-neutral-900 dark:bg-indigo-950/35 dark:text-neutral-100'
                          : 'text-neutral-700 hover:bg-neutral-100 dark:text-neutral-300 dark:hover:bg-neutral-800/70'
                      }`}
                    >
                      {inStep && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-indigo-500" title="In active step" />}
                      <div className="min-w-0 flex-1 truncate font-mono text-[11px]">
                        <span className={isViewed ? 'text-neutral-400' : 'font-medium'}>{base}</span>
                        {dir && <span className="ml-1 text-[10px] text-neutral-400">{dir}</span>}
                      </div>
                      {item.warningCount > 0 ? (
                        <span className="shrink-0 text-[10px] font-semibold text-amber-600 dark:text-amber-400">
                          ⚠{item.warningCount}
                        </span>
                      ) : item.commentCount > 0 ? (
                        <span className="shrink-0 text-[10px] text-indigo-600 dark:text-indigo-400">
                          💬{item.commentCount}
                        </span>
                      ) : null}
                      {item.diff && !item.diff.binary && (
                        <span className="shrink-0 font-mono text-[10px]">
                          <span className="text-emerald-600 dark:text-emerald-400">+{item.diff.additions}</span>
                          <span className="ml-0.5 text-rose-600 dark:text-rose-400">-{item.diff.deletions}</span>
                        </span>
                      )}
                      {isViewed && <span className="shrink-0 text-[11px] text-emerald-600 dark:text-emerald-400">✓</span>}
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        </aside>
  )
}
