import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  matchesDiffFile,
  parseUnifiedDiff,
  resolveStepFileView,
  type DiffLine,
  type ParsedFileDiff
} from '../../shared/diff'
import {
  countComments,
  findReviewGuideArtifacts,
  normalizeGuidePath,
  type ReviewGuideComment
} from '../../shared/reviewGuide'
import type { Artifact, Board, Column, Task } from '../../shared/types'
import { call, onPush, type Act } from './api'
import { DiffViewer, fileCardDomId, type DiffLayout, type DiffViewerEntry } from './DiffViewer'
import { Markdown } from './Markdown'
import { PrReviewModal } from './PrReviewModal'
import { StatusBadge } from './StatusBadge'
import { useMobileLayout } from './useMobileLayout'

export type ReviewMode = 'guided' | 'all'

const LAYOUT_STORAGE_KEY = 'reviewGuide:diffLayout'

function readStorage(key: string): string | null {
  if (typeof window === 'undefined') return null
  try {
    return window.localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeStorage(key: string, value: string): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore storage quota or sandbox errors
  }
}

interface PersistedProgress {
  reviewedSteps: string[]
  viewedFiles: string[]
}

function loadProgress(key: string): PersistedProgress {
  const raw = readStorage(key)
  if (!raw) return { reviewedSteps: [], viewedFiles: [] }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedProgress>
    return {
      reviewedSteps: Array.isArray(parsed.reviewedSteps)
        ? parsed.reviewedSteps.filter((x): x is string => typeof x === 'string')
        : [],
      viewedFiles: Array.isArray(parsed.viewedFiles)
        ? parsed.viewedFiles.filter((x): x is string => typeof x === 'string')
        : []
    }
  } catch {
    return { reviewedSteps: [], viewedFiles: [] }
  }
}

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

const EMPTY_HIGHLIGHT = new Set<DiffLine>()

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
  const [layout, setLayout] = useState<DiffLayout>(() => {
    if (initialLayout) return initialLayout
    const saved = readStorage(LAYOUT_STORAGE_KEY)
    return saved === 'split' || saved === 'unified' ? saved : 'unified'
  })
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false)
  const [activeStepIndex, setActiveStepIndex] = useState(initialStepIndex)
  const [showSummary, setShowSummary] = useState(initialStepIndex === 0)
  const [showReviewModal, setShowReviewModal] = useState(false)
  const [showGeneralComposer, setShowGeneralComposer] = useState(false)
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

  const progressKey = activeArtifact
    ? `reviewGuide:${task.id}:${activeArtifact.updated_at}`
    : `reviewGuide:${task.id}:none`

  const [reviewedSteps, setReviewedSteps] = useState<Set<string>>(
    () => new Set(loadProgress(progressKey).reviewedSteps)
  )
  const [viewedFiles, setViewedFiles] = useState<Set<string>>(
    () => new Set(loadProgress(progressKey).viewedFiles)
  )

  useEffect(() => {
    const loaded = loadProgress(progressKey)
    setReviewedSteps(new Set(loaded.reviewedSteps))
    setViewedFiles(new Set(loaded.viewedFiles))
  }, [progressKey])

  const saveProgress = useCallback(
    (nextSteps: Set<string>, nextFiles: Set<string>) => {
      writeStorage(
        progressKey,
        JSON.stringify({
          reviewedSteps: [...nextSteps],
          viewedFiles: [...nextFiles]
        })
      )
    },
    [progressKey]
  )

  const toggleStepReviewed = useCallback(
    (stepId: string) => {
      setReviewedSteps((prev) => {
        const next = new Set(prev)
        if (next.has(stepId)) next.delete(stepId)
        else next.add(stepId)
        saveProgress(next, viewedFiles)
        return next
      })
    },
    [saveProgress, viewedFiles]
  )

  const toggleFileViewed = useCallback(
    (file: string) => {
      setViewedFiles((prev) => {
        const next = new Set(prev)
        if (next.has(file)) next.delete(file)
        else next.add(file)
        saveProgress(reviewedSteps, next)
        return next
      })
    },
    [saveProgress, reviewedSteps]
  )

  const changeLayout = (next: DiffLayout) => {
    setLayout(next)
    writeStorage(LAYOUT_STORAGE_KEY, next)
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

  const diffTotals = useMemo(() => {
    let additions = 0
    let deletions = 0
    for (const f of parsedDiffs) {
      additions += f.additions
      deletions += f.deletions
    }
    return { files: parsedDiffs.length, additions, deletions }
  }, [parsedDiffs])

  // Build list of all files (branch diff files + any guide-referenced files not in diff)
  const sidebarFiles = useMemo(() => {
    const seen = new Set<string>()
    const list: { path: string; diff: ParsedFileDiff | null; commentCount: number; warningCount: number }[] = []

    const addFile = (path: string, diff: ParsedFileDiff | null) => {
      const norm = normalizeGuidePath(path)
      if (!norm || seen.has(norm)) return
      seen.add(norm)
      const fileComments = allComments.filter((c) =>
        diff ? matchesDiffFile(diff, c.file) : normalizeGuidePath(c.file) === norm
      )
      list.push({
        path: norm,
        diff,
        commentCount: fileComments.length,
        warningCount: fileComments.filter((c) => c.severity === 'warning' || c.severity === 'error').length
      })
    }

    for (const d of parsedDiffs) addFile(d.path, d)
    for (const s of steps) {
      for (const f of s.files) {
        const match = parsedDiffs.find((d) => matchesDiffFile(d, f)) ?? null
        addFile(match ? match.path : f, match)
      }
    }
    return list
  }, [parsedDiffs, steps, allComments])

  // Build DiffViewer entries for either Guided mode (active step) or All Changes mode
  const diffEntries: DiffViewerEntry[] = useMemo(() => {
    if (mode === 'guided' && activeStep) {
      return activeStep.files.map((stepFile) => {
        const fileDiff = parsedDiffs.find((d) => matchesDiffFile(d, stepFile)) ?? null
        const view = resolveStepFileView(fileDiff, activeStep, stepFile)
        const comments = activeStep.comments.filter((c) =>
          fileDiff ? matchesDiffFile(fileDiff, c.file) : normalizeGuidePath(c.file) === normalizeGuidePath(stepFile)
        )
        return {
          file: view.file,
          fileDiff: view.fileDiff,
          visibleHunks: view.visibleHunks,
          hiddenHunkCount: view.hiddenHunkCount,
          highlightedLines: view.highlightedLines,
          comments,
          defaultCollapsed: view.defaultCollapsed
        }
      })
    }

    // All changes mode: every changed file + any guide file without diff that carries comments
    const entries: DiffViewerEntry[] = []
    const coveredComments = new Set<ReviewGuideComment>()

    for (const d of parsedDiffs) {
      const comments = allComments.filter((c) => matchesDiffFile(d, c.file))
      comments.forEach((c) => coveredComments.add(c))
      entries.push({
        file: d.path,
        fileDiff: d,
        visibleHunks: d.hunks,
        hiddenHunkCount: 0,
        highlightedLines: EMPTY_HIGHLIGHT,
        comments,
        defaultCollapsed: false
      })
    }

    // Include comments on files outside git diff so no agent warning is ever hidden
    const orphanByFile = new Map<string, ReviewGuideComment[]>()
    for (const c of allComments) {
      if (coveredComments.has(c)) continue
      const norm = normalizeGuidePath(c.file)
      const arr = orphanByFile.get(norm)
      if (arr) arr.push(c)
      else orphanByFile.set(norm, [c])
    }
    for (const [file, comments] of orphanByFile) {
      entries.push({
        file,
        fileDiff: null,
        visibleHunks: [],
        hiddenHunkCount: 0,
        highlightedLines: EMPTY_HIGHLIGHT,
        comments,
        defaultCollapsed: false
      })
    }

    return entries
  }, [mode, activeStep, parsedDiffs, allComments])

  const scrollToFile = (filePath: string) => {
    setShowReviewNav(false)
    const jump = () => {
      if (typeof document === 'undefined') return
      const el = document.getElementById(fileCardDomId(filePath))
      el?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }

    if (mode === 'guided' && activeStep) {
      const inCurrentStep = activeStep.files.some((f) => {
        const d = parsedDiffs.find((x) => matchesDiffFile(x, f))
        return normalizeGuidePath(d ? d.path : f) === normalizeGuidePath(filePath)
      })
      if (inCurrentStep) {
        jump()
        return
      }
      const stepIdx = steps.findIndex((s) =>
        s.files.some((f) => {
          const d = parsedDiffs.find((x) => matchesDiffFile(x, f))
          return normalizeGuidePath(d ? d.path : f) === normalizeGuidePath(filePath)
        })
      )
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
  const activeStepFileSet = useMemo(() => {
    if (mode !== 'guided' || !activeStep) return new Set<string>()
    return new Set(
      activeStep.files.map((f) => {
        const d = parsedDiffs.find((x) => matchesDiffFile(x, f))
        return normalizeGuidePath(d ? d.path : f)
      })
    )
  }, [mode, activeStep, parsedDiffs])

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Review Guide: ${task.title}`}
      className="mobile-review-guide fixed inset-0 z-50 flex flex-col bg-neutral-50 text-neutral-900 dark:bg-neutral-950 dark:text-neutral-100"
    >
      {/* Top Toolbar */}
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
              value={activeArtifact?.name ?? ''}
              onChange={(e) => {
                setSelectedArtifactName(e.target.value)
                setActiveStepIndex(0)
              }}
            >
              {guideArtifacts.map((g) => (
                <option key={g.artifact.id} value={g.artifact.name}>
                  {g.artifact.name}
                </option>
              ))}
            </select>
          )}
        </div>

        {steps.length > 0 && (
          <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-medium text-indigo-700 dark:bg-indigo-950/70 dark:text-indigo-300">
            {reviewedStepCount} / {steps.length} steps
          </span>
        )}

        <button className="btn md:hidden" aria-controls="review-navigation" aria-expanded={showReviewNav} onClick={() => setShowReviewNav(!showReviewNav)}>Steps &amp; files</button>
        {/* Mode toggle: Guided vs All changes */}
        <div className="flex rounded-md border border-neutral-300 bg-neutral-100 p-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-800">
          <button
            type="button"
            onClick={() => setMode('guided')}
            disabled={!guide || steps.length === 0}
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
            onClick={() => setMode('all')}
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
            onClick={() => changeLayout('unified')}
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
            onClick={() => changeLayout('split')}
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
            onChange={(e) => setIgnoreWhitespace(e.target.checked)}
            className="accent-indigo-600"
          />
          Ignore whitespace
        </label>

        {mode === 'guided' && steps.length > 0 && (
          <div className="flex items-center gap-1">
            <button
              type="button"
              className="btn px-2 py-0.5 text-xs"
              disabled={clampedStepIdx === 0}
              title="Previous step ([)"
              onClick={() => selectStep(clampedStepIdx - 1)}
            >
              ← Prev
            </button>
            <button
              type="button"
              className="btn px-2 py-0.5 text-xs"
              disabled={clampedStepIdx >= steps.length - 1}
              title="Next step (])"
              onClick={() => selectStep(clampedStepIdx + 1)}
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
                onClick={() => setShowGeneralComposer((v) => !v)}
              >
                + PR comment
              </button>
              <button
                type="button"
                className="btn-primary px-2.5 py-1 text-xs"
                onClick={() => setShowReviewModal(true)}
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

      {/* Split Workspace */}
      <div className="relative flex min-h-0 flex-1">
        {/* Left Sidebar */}
        <aside id="review-navigation" className={`${showReviewNav ? 'flex' : 'hidden'} z-10 w-full shrink-0 flex-col overflow-y-auto border-r border-neutral-200 bg-white p-3 dark:border-neutral-800 dark:bg-neutral-900 max-md:absolute max-md:inset-0 md:flex md:w-80`}>
          <button className="btn mb-3 md:hidden" onClick={() => setShowReviewNav(false)}>Back to review</button>
          {guide?.summary && (
            <button
              type="button"
              onClick={() => {
                setShowSummary(true)
                setShowReviewNav(false)
                canvasRef.current?.scrollTo({ top: 0, behavior: 'smooth' })
              }}
              className="mb-3 flex items-center justify-between rounded-md border border-neutral-200 bg-neutral-50 px-3 py-2 text-left text-xs font-medium hover:border-indigo-300 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-indigo-700"
            >
              <span>📋 Overview & Summary</span>
              {totalCommentStats.total > 0 && (
                <span className="text-[11px] text-neutral-500">
                  {totalCommentStats.total} note{totalCommentStats.total === 1 ? '' : 's'}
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
                  {reviewedStepCount}/{steps.length}
                </span>
              </div>
              <div className="flex flex-col gap-1">
                {steps.map((step, i) => {
                  const isActive = mode === 'guided' && i === clampedStepIdx
                  const isDone = reviewedSteps.has(step.id)
                  const stats = countComments(step.comments)
                  return (
                    <div
                      key={step.id}
                      onClick={() => selectStep(i)}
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
                        onChange={() => toggleStepReviewed(step.id)}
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
              <span>Changed Files ({sidebarFiles.length})</span>
              <span className="font-mono text-[10px] normal-case">
                <span className="text-emerald-600 dark:text-emerald-400">+{diffTotals.additions}</span>{' '}
                <span className="text-rose-600 dark:text-rose-400">-{diffTotals.deletions}</span>
              </span>
            </div>
            {sidebarFiles.length === 0 ? (
              <p className="px-1 text-xs text-neutral-500">No changed files.</p>
            ) : (
              <div className="flex flex-col gap-0.5">
                {sidebarFiles.map((item) => {
                  const base = item.path.split('/').pop() ?? item.path
                  const dir = item.path.slice(0, Math.max(0, item.path.length - base.length))
                  const inStep = activeStepFileSet.has(item.path)
                  const isViewed = viewedFiles.has(item.path)
                  return (
                    <button
                      key={item.path}
                      type="button"
                      onClick={() => scrollToFile(item.path)}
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

        {/* Main Scrollable Review Canvas */}
        <main ref={canvasRef} className="min-w-0 flex-1 overflow-y-auto p-3 md:p-5">
          <div className="mx-auto flex max-w-6xl flex-col gap-4">
            {!guide ? (
              <div className="rounded-lg border border-neutral-200 bg-white p-6 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900">
                No valid review guide artifact found for this task.
              </div>
            ) : (
              <>
                {/* Overview Summary Card */}
                {guide.summary && (
                  <section className="rounded-lg border border-neutral-200 bg-white p-4 shadow-2xs dark:border-neutral-800 dark:bg-neutral-900">
                    <div className="flex items-center justify-between gap-2">
                      <button
                        type="button"
                        onClick={() => setShowSummary((s) => !s)}
                        className="flex items-center gap-2 text-left text-sm font-semibold"
                      >
                        <span className="text-xs text-neutral-500">{showSummary ? '▾' : '▸'}</span>
                        <span>Review Summary</span>
                      </button>
                      <div className="flex items-center gap-2 text-xs text-neutral-500">
                        <span>{steps.length} step{steps.length === 1 ? '' : 's'}</span>
                        <span>·</span>
                        <span>{diffTotals.files} changed file{diffTotals.files === 1 ? '' : 's'}</span>
                        {totalCommentStats.errors > 0 && (
                          <span className="rounded bg-rose-100 px-1.5 py-0.5 font-medium text-rose-800 dark:bg-rose-950 dark:text-rose-300">
                            {totalCommentStats.errors} issue{totalCommentStats.errors === 1 ? '' : 's'}
                          </span>
                        )}
                        {totalCommentStats.warnings > 0 && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                            {totalCommentStats.warnings} warning{totalCommentStats.warnings === 1 ? '' : 's'}
                          </span>
                        )}
                      </div>
                    </div>
                    {showSummary && (
                      <div className="mt-3 border-t border-neutral-200 pt-3 text-sm text-neutral-800 dark:border-neutral-800 dark:text-neutral-200">
                        <Markdown text={guide.summary} />
                      </div>
                    )}
                  </section>
                )}

                {/* Active Step Card (Guided mode) */}
                {mode === 'guided' && activeStep && (
                  <section className="rounded-lg border border-indigo-200 bg-white p-4 shadow-2xs dark:border-indigo-900/70 dark:bg-neutral-900">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div>
                        <div className="text-[11px] font-semibold tracking-wide text-indigo-600 uppercase dark:text-indigo-400">
                          Step {clampedStepIdx + 1} of {steps.length}
                        </div>
                        <h2 className="mt-0.5 text-base font-semibold text-neutral-900 dark:text-neutral-100">
                          {activeStep.title}
                        </h2>
                      </div>
                      <label className="flex cursor-pointer select-none items-center gap-2 rounded-md border border-neutral-300 bg-neutral-50 px-3 py-1.5 text-xs font-medium hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-950 dark:hover:bg-neutral-800">
                        <input
                          type="checkbox"
                          checked={reviewedSteps.has(activeStep.id)}
                          onChange={() => toggleStepReviewed(activeStep.id)}
                          className="accent-indigo-600"
                        />
                        Mark step reviewed
                      </label>
                    </div>

                    {activeStep.description && (
                      <div className="mt-3 text-sm leading-relaxed text-neutral-800 dark:text-neutral-200">
                        <Markdown text={activeStep.description} />
                      </div>
                    )}

                    {activeStep.files.length > 0 && (
                      <div className="mt-3 flex flex-wrap items-center gap-1.5 border-t border-neutral-200/80 pt-3 dark:border-neutral-800">
                        <span className="mr-1 text-xs font-medium text-neutral-500">Files:</span>
                        {activeStep.files.map((f) => {
                          const hunkRanges = activeStep.hunks.filter(
                            (h) => normalizeGuidePath(h.file) === normalizeGuidePath(f)
                          )
                          return (
                            <button
                              key={f}
                              type="button"
                              onClick={() => scrollToFile(f)}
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

                    {activeStep.hunks.length === 0 && activeStep.comments.length === 0 && (
                      <div className="mt-3 rounded-md border border-dashed border-indigo-300 bg-indigo-50/50 px-3 py-2 text-xs text-indigo-900 dark:border-indigo-800 dark:bg-indigo-950/30 dark:text-indigo-200">
                        ✓ Manual verification / checklist step — no specific diff hunks are highlighted.{activeStep.files.length > 0 ? ' Referenced files below are collapsed by default; click any header to inspect.' : ''}
                      </div>
                    )}
                  </section>
                )}

                {/* General PR Comment Composer */}
                {task.pr_number != null && showGeneralComposer && (
                  <section className="rounded-lg border border-emerald-200 bg-white p-4 shadow-2xs dark:border-emerald-900/70 dark:bg-neutral-900">
                    <div className="mb-2 flex items-center justify-between text-xs">
                      <span className="font-semibold text-neutral-900 dark:text-neutral-100">
                        Add General Comment on PR #{task.pr_number}
                      </span>
                      <span className="text-neutral-500">
                        Saved as an approved PR draft (post individually or via Post all in card)
                      </span>
                    </div>
                    <textarea
                      rows={3}
                      value={generalBody}
                      onChange={(e) => setGeneralBody(e.target.value)}
                      placeholder="Write a general comment for the PR…"
                      className="input w-full text-xs"
                    />
                    <div className="mt-2 flex justify-end gap-2">
                      <button
                        type="button"
                        className="btn px-2.5 py-1 text-xs"
                        onClick={() => {
                          setShowGeneralComposer(false)
                          setGeneralBody('')
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn-primary px-3 py-1 text-xs"
                        disabled={addingGeneral || !generalBody.trim()}
                        onClick={async () => {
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
                        }}
                      >
                        {addingGeneral ? 'Adding…' : 'Save PR comment'}
                      </button>
                    </div>
                  </section>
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
                  <footer className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-neutral-200 bg-white px-4 py-3 dark:border-neutral-800 dark:bg-neutral-900">
                    <button
                      type="button"
                      className="btn"
                      disabled={clampedStepIdx === 0}
                      onClick={() => selectStep(clampedStepIdx - 1)}
                    >
                      ← Previous step
                    </button>
                    <div className="text-xs text-neutral-500">
                      Step {clampedStepIdx + 1} of {steps.length} · Tip: use <kbd className="rounded border border-neutral-300 px-1 font-mono dark:border-neutral-700">[</kbd> and <kbd className="rounded border border-neutral-300 px-1 font-mono dark:border-neutral-700">]</kbd> to navigate
                    </div>
                    {clampedStepIdx < steps.length - 1 ? (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => {
                          if (!reviewedSteps.has(activeStep.id)) toggleStepReviewed(activeStep.id)
                          if (showSummary && clampedStepIdx === 0) setShowSummary(false)
                          selectStep(clampedStepIdx + 1)
                        }}
                      >
                        Mark reviewed & Next step →
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn-primary"
                        onClick={() => {
                          if (!reviewedSteps.has(activeStep.id)) toggleStepReviewed(activeStep.id)
                          if (onBack) onBack()
                          else onClose()
                        }}
                      >
                        {reviewedSteps.has(activeStep.id) ? '✓ Done reviewing' : '✓ Mark reviewed & Finish'}
                      </button>
                    )}
                  </footer>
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
