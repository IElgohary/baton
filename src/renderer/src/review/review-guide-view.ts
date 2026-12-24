import { matchesDiffFile, resolveStepFileView, type DiffLine, type ParsedFileDiff } from '../../../shared/review/diff'
import { normalizeGuidePath, type ReviewGuideComment, type ReviewGuideStep } from '../../../shared/review/reviewGuide'
import type { DiffViewerEntry } from './diff-types'

/** Guided walks the steps one at a time; All changes shows every changed file. */
export type ReviewMode = 'guided' | 'all'

/** A file in the sidebar: a changed file, or a file a step mentions that is not in the diff. */
export interface SidebarFile {
  path: string
  diff: ParsedFileDiff | null
  commentCount: number
  warningCount: number
}

const EMPTY_HIGHLIGHT = new Set<DiffLine>()

export function summarizeDiff(parsedDiffs: readonly ParsedFileDiff[]): { files: number; additions: number; deletions: number } {
  let additions = 0
  let deletions = 0
  for (const f of parsedDiffs) {
    additions += f.additions
    deletions += f.deletions
  }
  return { files: parsedDiffs.length, additions, deletions }
}

/** Every changed file, then any file a step names that is not in the diff. */
export function sidebarFiles(
  parsedDiffs: readonly ParsedFileDiff[],
  steps: readonly ReviewGuideStep[],
  allComments: readonly ReviewGuideComment[]
): SidebarFile[] {
  const seen = new Set<string>()
  const list: SidebarFile[] = []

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
}

/** Whether any file a step lists is the file at `filePath` (a listed file is matched to its diff entry first). */
export function stepTouchesFile(files: readonly string[], parsedDiffs: readonly ParsedFileDiff[], filePath: string): boolean {
  return files.some((f) => {
    const d = parsedDiffs.find((x) => matchesDiffFile(x, f))
    return normalizeGuidePath(d ? d.path : f) === normalizeGuidePath(filePath)
  })
}

/** The index of the first step that lists `filePath`, or -1. */
export function stepIndexForFile(steps: readonly ReviewGuideStep[], parsedDiffs: readonly ParsedFileDiff[], filePath: string): number {
  return steps.findIndex((s) => stepTouchesFile(s.files, parsedDiffs, filePath))
}

/** The normalized paths of the files the active step lists, for the sidebar highlight. */
export function activeStepFileSet(
  mode: ReviewMode,
  activeStep: ReviewGuideStep | null,
  parsedDiffs: readonly ParsedFileDiff[]
): Set<string> {
  if (mode !== 'guided' || !activeStep) return new Set<string>()
  return new Set(
    activeStep.files.map((f) => {
      const d = parsedDiffs.find((x) => matchesDiffFile(x, f))
      return normalizeGuidePath(d ? d.path : f)
    })
  )
}

function guidedEntries(activeStep: ReviewGuideStep, parsedDiffs: readonly ParsedFileDiff[]): DiffViewerEntry[] {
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

/** Every changed file, plus any guide file without a diff that carries comments, so no agent warning is hidden. */
function allChangesEntries(parsedDiffs: readonly ParsedFileDiff[], allComments: readonly ReviewGuideComment[]): DiffViewerEntry[] {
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
}

/** The diff cards for the current view: the active step's files in guided mode, otherwise all changes. */
export function reviewDiffEntries(
  mode: ReviewMode,
  activeStep: ReviewGuideStep | null,
  parsedDiffs: readonly ParsedFileDiff[],
  allComments: readonly ReviewGuideComment[]
): DiffViewerEntry[] {
  if (mode === 'guided' && activeStep) return guidedEntries(activeStep, parsedDiffs)
  return allChangesEntries(parsedDiffs, allComments)
}
