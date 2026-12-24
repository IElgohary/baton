import type { Board, Column, Task } from '../../../shared/board/types'
import type { ReviewGuideArtifact } from '../../../shared/review/reviewGuide'
import { StatusBadge } from '../board/StatusBadge'
import type { DiffLayout } from './diff-layout'
import type { ReviewMode } from './review-guide-view'

/** The top bar of the review guide: where you are, the mode and layout toggles, step navigation, and PR actions. */
export function ReviewToolbar({
  showReviewNav, setShowReviewNav,
  task,
  board,
  column,
  onBack,
  onClose,
  guideArtifacts,
  activeArtifactName,
  onSelectArtifact,
  stepCount,
  reviewedStepCount,
  mode,
  onModeChange,
  guidedDisabled,
  layout,
  onLayoutChange,
  ignoreWhitespace,
  onIgnoreWhitespaceChange,
  stepIndex,
  onSelectStep,
  onToggleGeneralComposer,
  onFinalize
}: {
  showReviewNav: boolean; setShowReviewNav: (v: boolean) => void
  task: Task
  board: Board
  column?: Column
  onBack?: () => void
  onClose: () => void
  guideArtifacts: ReviewGuideArtifact[]
  activeArtifactName?: string
  onSelectArtifact: (name: string) => void
  stepCount: number
  reviewedStepCount: number
  mode: ReviewMode
  onModeChange: (mode: ReviewMode) => void
  guidedDisabled: boolean
  layout: DiffLayout
  onLayoutChange: (layout: DiffLayout) => void
  ignoreWhitespace: boolean
  onIgnoreWhitespaceChange: (value: boolean) => void
  /** The clamped index of the active step. */
  stepIndex: number
  onSelectStep: (index: number) => void
  onToggleGeneralComposer: () => void
  onFinalize: () => void
}) {
  return (
      <header className="flex flex-wrap items-center gap-1.5 md:gap-2.5 border-b border-neutral-200 bg-white px-4 py-2.5 dark:border-neutral-800 dark:bg-neutral-900">
        {onBack && (
          <button type="button" className="btn text-xs" onClick={onBack}>
            ← Back to card
          </button>
        )}

        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          <h1 className="truncate text-sm font-semibold">{task.title}</h1>
          <StatusBadge status={task.status} />
          {column && (
            <span className="hidden rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-600 sm:inline dark:bg-neutral-800 dark:text-neutral-400">
              {column.name}
            </span>
          )}
          {task.branch && (
            <span className="hidden truncate rounded bg-neutral-100 px-2 py-0.5 font-mono text-[11px] text-neutral-600 lg:inline dark:bg-neutral-800 dark:text-neutral-300">
              {task.branch} → {board.base_branch}
            </span>
          )}
          {guideArtifacts.length > 1 && (
            <select
              aria-label="Select review guide artifact"
              className="rounded border border-neutral-300 bg-transparent px-1.5 py-0.5 text-xs dark:border-neutral-700"
              value={activeArtifactName ?? ''}
              onChange={(e) => onSelectArtifact(e.target.value)}
            >
              {guideArtifacts.map((g) => (
                <option key={g.artifact.id} value={g.artifact.name}>
                  {g.artifact.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {stepCount > 0 && (
          <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
            {reviewedStepCount} / {stepCount} steps
          </span>
        )}

        <button className="btn md:hidden" aria-controls="review-navigation" aria-expanded={showReviewNav} onClick={() => setShowReviewNav(!showReviewNav)}>Steps &amp; files</button>
        {/* Mode toggle: Guided vs All changes */}
        <div className="flex rounded-md border border-neutral-300 bg-neutral-100 p-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-800">
          <button
            type="button"
            onClick={() => onModeChange('guided')}
            disabled={guidedDisabled}
            className={`rounded px-2.5 py-0.5 font-medium disabled:opacity-40 ${
              mode === 'guided'
                ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-950 dark:text-neutral-100'
                : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
            }`}
          >
            Guided
          </button>
          <button
            type="button"
            onClick={() => onModeChange('all')}
            className={`rounded px-2.5 py-0.5 font-medium ${
              mode === 'all'
                ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-950 dark:text-neutral-100'
                : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
            }`}
          >
            All changes
          </button>
        </div>

        {/* Layout toggle: Unified | Split */}
        <div className="hidden rounded-md border border-neutral-300 bg-neutral-100 p-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-800 md:flex">
          <button
            type="button"
            onClick={() => onLayoutChange('unified')}
            className={`rounded px-2 py-0.5 font-medium ${
              layout === 'unified'
                ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-950 dark:text-neutral-100'
                : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
            }`}
          >
            Unified
          </button>
          <button
            type="button"
            onClick={() => onLayoutChange('split')}
            className={`rounded px-2 py-0.5 font-medium ${
              layout === 'split'
                ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-950 dark:text-neutral-100'
                : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'
            }`}
          >
            Split
          </button>
        </div>

        <label className="flex cursor-pointer select-none items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-300">
          <input
            type="checkbox"
            checked={ignoreWhitespace}
            onChange={(e) => onIgnoreWhitespaceChange(e.target.checked)}
            className="accent-indigo-600"
          />
          Ignore whitespace
        </label>

        {mode === 'guided' && stepCount > 0 && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="btn px-2 py-0.5 text-xs"
              disabled={stepIndex === 0}
              title="Previous step ([)"
              onClick={() => onSelectStep(stepIndex - 1)}
            >
              ← Prev
            </button>
            <button
              type="button"
              className="btn px-2 py-0.5 text-xs"
              disabled={stepIndex >= stepCount - 1}
              title="Next step (])"
              onClick={() => onSelectStep(stepIndex + 1)}
            >
              Next →
            </button>
          </div>
        )}

        {task.pr_number != null && (() => {
          const approvedInlineCount = (task.pr_comment_drafts ?? []).filter(
            (d) => d.status === 'approved' && d.kind === 'inline'
          ).length
          return (
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                className="btn px-2.5 py-1 text-xs"
                onClick={onToggleGeneralComposer}
              >
                + PR comment
              </button>
              <button
                type="button"
                className="btn-primary px-2.5 py-1 text-xs"
                onClick={onFinalize}
              >
                Finalize review{approvedInlineCount > 0 ? ` (${approvedInlineCount})` : ''}
              </button>
            </div>
          )
        })()}

        <button
          type="button"
          onClick={onClose}
          aria-label="Close review guide"
          className="ml-1 rounded px-2 py-1 text-sm text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          ✕
        </button>
      </header>
  )
}
