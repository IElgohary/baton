import { useMobileLayout } from '../ui/useMobileLayout'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { parseUnifiedDiff } from '../../../shared/review/diff'
import { countComments, findReviewGuideArtifacts } from '../../../shared/review/reviewGuide'
import type { Artifact } from '../../../shared/execution/types'
import type { Board, Column, Task } from '../../../shared/board/types'
import { call, onPush, type Act } from '../app/api'
import { DiffViewer } from './DiffViewer'
import { readDiffLayout, writeDiffLayout, type DiffLayout } from './diff-layout'
import { fileCardDomId } from './diff-render'
import { GeneralCommentComposer } from './GeneralCommentComposer'
import { PrReviewModal } from './PrReviewModal'
import { ReviewSidebar } from './ReviewSidebar'
import { ReviewStepCard } from './ReviewStepCard'
import { ReviewStepFooter } from './ReviewStepFooter'
import { ReviewSummaryCard } from './ReviewSummaryCard'
import { ReviewToolbar } from './ReviewToolbar'
import {
  activeStepFileSet,
  reviewDiffEntries,
  sidebarFiles,
  stepIndexForFile,
  stepTouchesFile,
  summarizeDiff,
  type ReviewMode
} from './review-guide-view'
import { reviewProgressKey } from './review-progress'
import { useReviewProgress } from './useReviewProgress'

export interface ReviewGuideViewerProps {
  task: Task
  board: Board
  columns: Column[]
  act: Act
  initialArtifactName?: string
  initialArtifacts?: Artifact[]
  initialDiff?: string
  initialMode?: ReviewMode
  initialLayout?: DiffLayout
  initialStepIndex?: number
  onBack?: () => void
  onClose: () => void
}

export function ReviewGuideViewer({
  task,
  board,
  columns,
  act,
  initialArtifactName,
  initialArtifacts,
  initialDiff,
  initialMode = 'guided',
  initialLayout,
  initialStepIndex = 0,
  onBack,
  onClose
}: ReviewGuideViewerProps) {
  const mobile = useMobileLayout()
  const [showReviewNav, setShowReviewNav] = useState(false)
  const [artifacts, setArtifacts] = useState<Artifact[]>(initialArtifacts ?? [])
  const [selectedArtifactName, setSelectedArtifactName] = useState<string | undefined>(initialArtifactName)
  const [rawDiff, setRawDiff] = useState<string | null>(initialDiff ?? null)
  const [loadingDiff, setLoadingDiff] = useState(initialDiff === undefined)
  const [mode, setMode] = useState<ReviewMode>(initialMode)
  const [layout, setLayout] = useState<DiffLayout>(() => initialLayout ?? readDiffLayout())
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false)
  const [activeStepIndex, setActiveStepIndex] = useState(initialStepIndex)
  const [showSummary, setShowSummary] = useState(initialStepIndex === 0)
  const [showReviewModal, setShowReviewModal] = useState(false)
  const [showGeneralComposer, setShowGeneralComposer] = useState(false)
  // Kept here, not in the composer: the composer unmounts when hidden, and would lose what was typed.
  const [generalBody, setGeneralBody] = useState('')
  const [addingGeneral, setAddingGeneral] = useState(false)
  const canvasRef = useRef<HTMLDivElement | null>(null)

  // Fetch artifacts andSubscribe to live updates
  useEffect(() => {
    const loadArtifacts = () => {
      act(call('listArtifacts', task.id)).then((list) => {
        if (list) setArtifacts(list)
      })
    }
    if (!initialArtifacts) loadArtifacts()
    if (typeof window === 'undefined' || !window.api) return
    return onPush((e) => {
      if (e.type === 'changed') {
        loadArtifacts()
        act(call('getChanges', task.id, ignoreWhitespace)).then((d) => {
          if (d !== undefined) setRawDiff(d)
        })
      }
    })
  }, [task.id, act, ignoreWhitespace, initialArtifacts])

  // Fetch diff whenever task or ignoreWhitespace changes
  useEffect(() => {
    if (initialDiff !== undefined && !ignoreWhitespace && rawDiff === initialDiff) return
    let cancelled = false
    setLoadingDiff(true)
    act(call('getChanges', task.id, ignoreWhitespace))
      .then((d) => {
        if (!cancelled && d !== undefined) setRawDiff(d)
      })
      .finally(() => {
        if (!cancelled) setLoadingDiff(false)
      })
    return () => {
      cancelled = true
    }
  }, [task.id, ignoreWhitespace, act])

  const guideArtifacts = useMemo(() => findReviewGuideArtifacts(artifacts), [artifacts])
  const activeGuideEntry = useMemo(() => {
    if (selectedArtifactName) {
      const exact = guideArtifacts.find((g) => g.artifact.name === selectedArtifactName)
      if (exact) return exact
    }
    return guideArtifacts[0] ?? null
  }, [guideArtifacts, selectedArtifactName])

  const guide = activeGuideEntry?.guide ?? null
  const activeArtifact = activeGuideEntry?.artifact ?? null
  const column = columns.find((c) => c.id === task.column_id)

  const progressKey = reviewProgressKey(task.id, activeArtifact ? activeArtifact.updated_at : null)
  const { reviewedSteps, viewedFiles, toggleStepReviewed, toggleFileViewed } = useReviewProgress(progressKey)

  const changeLayout = (next: DiffLayout) => {
    setLayout(next)
    writeDiffLayout(next)
  }

  const parsedDiffs = useMemo(() => parseUnifiedDiff(rawDiff ?? ''), [rawDiff])

  const steps = guide?.steps ?? []
  const clampedStepIdx = steps.length > 0 ? Math.min(Math.max(0, activeStepIndex), steps.length - 1) : 0
  const activeStep = steps[clampedStepIdx] ?? null

  const selectStep = useCallback((idx: number) => {
    setShowReviewNav(false)
    setMode('guided')
    setActiveStepIndex(idx)
    canvasRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }, [])

  // Keyboard shortcuts: `[` prev step, `]` next step, `Escape` back/close
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      const tag = target?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
      if (e.key === 'Escape') {
        if (showReviewModal) return
        e.preventDefault()
        if (onBack) onBack()
        else onClose()
      } else if (e.key === '[' && mode === 'guided' && steps.length > 0) {
        e.preventDefault()
        if (clampedStepIdx > 0) selectStep(clampedStepIdx - 1)
      } else if (e.key === ']' && mode === 'guided' && steps.length > 0) {
        e.preventDefault()
        if (clampedStepIdx < steps.length - 1) selectStep(clampedStepIdx + 1)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onBack, onClose, mode, steps.length, clampedStepIdx, selectStep, showReviewModal])

  const allComments = useMemo(() => steps.flatMap((s) => s.comments), [steps])
  const totalCommentStats = useMemo(() => countComments(allComments), [allComments])
  const diffTotals = useMemo(() => summarizeDiff(parsedDiffs), [parsedDiffs])
  const files = useMemo(() => sidebarFiles(parsedDiffs, steps, allComments), [parsedDiffs, steps, allComments])
  const diffEntries = useMemo(
    () => reviewDiffEntries(mode, activeStep, parsedDiffs, allComments),
    [mode, activeStep, parsedDiffs, allComments]
  )
  const activeFiles = useMemo(() => activeStepFileSet(mode, activeStep, parsedDiffs), [mode, activeStep, parsedDiffs])

  const scrollToFile = (filePath: string) => {
    setShowReviewNav(false)
    const jump = () => {
      if (typeof document === 'undefined') return
      const el = document.getElementById(fileCardDomId(filePath))
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }

    if (mode === 'guided' && activeStep) {
      if (stepTouchesFile(activeStep.files, parsedDiffs, filePath)) {
        jump()
        return
      }
      const stepIdx = stepIndexForFile(steps, parsedDiffs, filePath)
      if (stepIdx >= 0) {
        setActiveStepIndex(stepIdx)
        setTimeout(jump, 40)
        return
      }
      setMode('all')
      setTimeout(jump, 40)
      return
    }

    jump()
  }

  const reviewedStepCount = steps.filter((s) => reviewedSteps.has(s.id)).length

  const saveGeneralComment = async () => {
    const trimmed = generalBody.trim()
    if (!trimmed) return
    setAddingGeneral(true)
    try {
      await act(call('addPrCommentDraft', task.id, { kind: 'general', body: trimmed, status: 'approved' }))
      setGeneralBody('')
      setShowGeneralComposer(false)
    } finally {
      setAddingGeneral(false)
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Review Guide: ${task.title}`}
      className="mobile-review-guide fixed inset-0 z-50 flex flex-col bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100"
    >
      <ReviewToolbar showReviewNav={showReviewNav} setShowReviewNav={setShowReviewNav}
        task={task}
        board={board}
        column={column}
        onBack={onBack}
        onClose={onClose}
        guideArtifacts={guideArtifacts}
        activeArtifactName={activeArtifact?.name}
        onSelectArtifact={(name) => {
          setSelectedArtifactName(name)
          setActiveStepIndex(0)
        }}
        stepCount={steps.length}
        reviewedStepCount={reviewedStepCount}
        mode={mode}
        onModeChange={setMode}
        guidedDisabled={!guide || steps.length === 0}
        layout={layout}
        onLayoutChange={changeLayout}
        ignoreWhitespace={ignoreWhitespace}
        onIgnoreWhitespaceChange={setIgnoreWhitespace}
        stepIndex={clampedStepIdx}
        onSelectStep={selectStep}
        onToggleGeneralComposer={() => setShowGeneralComposer((v) => !v)}
        onFinalize={() => setShowReviewModal(true)}
      />

      {/* Split Workspace */}
      <div className="relative flex min-h-0 flex-1">
        <ReviewSidebar showReviewNav={showReviewNav} setShowReviewNav={setShowReviewNav}
          noteCount={totalCommentStats.total}
          hasSummary={Boolean(guide?.summary)}
          onOpenSummary={() => {
            setShowSummary(true)
            setShowReviewNav(false)
            canvasRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
          }}
          steps={steps}
          mode={mode}
          activeIndex={clampedStepIdx}
          reviewedSteps={reviewedSteps}
          reviewedCount={reviewedStepCount}
          onSelectStep={selectStep}
          onToggleStepReviewed={toggleStepReviewed}
          files={files}
          additions={diffTotals.additions}
          deletions={diffTotals.deletions}
          activeFiles={activeFiles}
          viewedFiles={viewedFiles}
          onScrollToFile={scrollToFile}
        />

        {/* Main Scrollable Review Canvas */}
        <main ref={canvasRef} className="min-w-0 flex-1 overflow-y-auto p-3 md:p-5">
          <div className="mx-auto flex max-w-6xl flex-col gap-4">
            {!guide ? (
              <div className="rounded-lg border border-neutral-200 bg-white p-6 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900">
                No valid review guide artifact found for this task.
              </div>
            ) : (
              <>
                {guide.summary && (
                  <ReviewSummaryCard
                    summary={guide.summary}
                    expanded={showSummary}
                    onToggle={() => setShowSummary((s) => !s)}
                    stepCount={steps.length}
                    fileCount={diffTotals.files}
                    errors={totalCommentStats.errors}
                    warnings={totalCommentStats.warnings}
                  />
                )}

                {mode === 'guided' && activeStep && (
                  <ReviewStepCard
                    step={activeStep}
                    index={clampedStepIdx}
                    total={steps.length}
                    reviewed={reviewedSteps.has(activeStep.id)}
                    onToggleReviewed={() => toggleStepReviewed(activeStep.id)}
                    onScrollToFile={scrollToFile}
                  />
                )}

                {task.pr_number != null && showGeneralComposer && (
                  <GeneralCommentComposer
                    prNumber={task.pr_number}
                    body={generalBody}
                    saving={addingGeneral}
                    onBodyChange={setGeneralBody}
                    onCancel={() => {
                      setShowGeneralComposer(false)
                      setGeneralBody('')
                    }}
                    onSave={saveGeneralComment}
                  />
                )}

                {/* Diff Canvas */}
                {loadingDiff && rawDiff === null ? (
                  <div className="rounded-lg border border-neutral-200 bg-white p-8 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900">
                    Loading diff…
                  </div>
                ) : (mode === 'all' || (activeStep && activeStep.files.length > 0)) ? (
                  <DiffViewer
                    entries={diffEntries}
                    layout={mobile ? 'unified' : layout}
                    viewedFiles={viewedFiles}
                    onToggleViewed={toggleFileViewed}
                    prDrafts={task.pr_comment_drafts ?? []}
                    onAddPrComment={
                      task.pr_number != null
                        ? async ({ path, line, side, body }) => {
                            await call('addPrCommentDraft', task.id, {
                              kind: 'inline',
                              path,
                              line,
                              side,
                              body,
                              status: 'approved'
                            })
                          }
                        : undefined
                    }
                    onUpdatePrDraft={
                      task.pr_number != null
                        ? async (draftId, patch) => {
                            await act(call('updatePrCommentDraft', task.id, draftId, patch))
                          }
                        : undefined
                    }
                    onPostPrDraft={
                      task.pr_number != null
                        ? async (draftId) => {
                            await act(call('postPrComment', task.id, draftId))
                          }
                        : undefined
                    }
                    onOpenExternal={(url) => void act(call('openExternal', url))}
                  />
                ) : null}

                {/* Step Navigation Footer */}
                {mode === 'guided' && activeStep && steps.length > 0 && (
                  <ReviewStepFooter
                    index={clampedStepIdx}
                    total={steps.length}
                    reviewed={reviewedSteps.has(activeStep.id)}
                    onPrevious={() => selectStep(clampedStepIdx - 1)}
                    onMarkReviewedAndNext={() => {
                      if (!reviewedSteps.has(activeStep.id)) toggleStepReviewed(activeStep.id)
                      if (showSummary && clampedStepIdx === 0) setShowSummary(false)
                      selectStep(clampedStepIdx + 1)
                    }}
                    onMarkReviewedAndFinish={() => {
                      if (!reviewedSteps.has(activeStep.id)) toggleStepReviewed(activeStep.id)
                      if (onBack) onBack()
                      else onClose()
                    }}
                  />
                )}
              </>
            )}
          </div>
        </main>
      </div>
      {showReviewModal && task.pr_number != null && (
        <PrReviewModal
          taskId={task.id}
          prNumber={task.pr_number}
          prUrl={task.pr_url}
          drafts={task.pr_comment_drafts ?? []}
          act={act}
          onClose={() => setShowReviewModal(false)}
        />
      )}
    </div>
  )
}
