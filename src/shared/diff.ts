import { normalizeGuidePath, type ReviewGuideComment, type ReviewGuideHunkRef, type ReviewGuideStep } from './reviewGuide'

export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed'
export type DiffLineKind = 'context' | 'add' | 'del'

export interface DiffLine {
  kind: DiffLineKind
  content: string
  oldLine: number | null
  newLine: number | null
  noNewline?: boolean
}

export interface DiffHunk {
  header: string
  context: string
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: DiffLine[]
}

export interface ParsedFileDiff {
  oldPath: string
  newPath: string
  /** Canonical repo-relative path (`newPath`, or `oldPath` for deleted files). */
  path: string
  status: FileStatus
  binary: boolean
  additions: number
  deletions: number
  hunks: DiffHunk[]
}

export interface InlineSpan {
  text: string
  changed: boolean
}

export interface SplitRow {
  left: DiffLine | null
  right: DiffLine | null
  leftSpans?: InlineSpan[]
  rightSpans?: InlineSpan[]
}

export interface StepFileView {
  file: string
  fileDiff: ParsedFileDiff | null
  visibleHunks: DiffHunk[]
  hiddenHunkCount: number
  defaultCollapsed: boolean
  highlightedLines: Set<DiffLine>
}

export interface AnchoredComments {
  byLine: Map<DiffLine, ReviewGuideComment[]>
  unanchored: ReviewGuideComment[]
}

/** Unquote git C-style quoted paths (`"a/foo\"bar"` -> `a/foo"bar`) and strip `a/` or `b/` prefix. */
function cleanDiffHeaderPath(raw: string, prefix: 'a/' | 'b/'): string {
  let s = raw.trim()
  if (s.startsWith('"') && s.endsWith('"') && s.length >= 2) {
    s = s.slice(1, -1).replace(/\\([\\'"abfnrtv]|[0-7]{3})/g, (_, esc: string) => {
      switch (esc) {
        case '\\': return '\\'
        case '"': return '"'
        case "'": return "'"
        case 'n': return '\n'
        case 'r': return '\r'
        case 't': return '\t'
        default:
          return /^[0-7]{3}$/.test(esc) ? String.fromCharCode(parseInt(esc, 8)) : esc
      }
    })
  }
  if (s === '/dev/null') return ''
  if (s.startsWith(prefix)) s = s.slice(prefix.length)
  return normalizeGuidePath(s)
}

function parseDiffGitLine(line: string): { oldPath: string; newPath: string } | null {
  if (!line.startsWith('diff --git ')) return null
  const rest = line.slice('diff --git '.length)
  // Quoted form: "a/..." "b/..."
  const quoted = rest.match(/^("(?:[^"\\]|\\.)*")\s+("(?:[^"\\]|\\.)*")$/)
  if (quoted) {
    return {
      oldPath: cleanDiffHeaderPath(quoted[1], 'a/'),
      newPath: cleanDiffHeaderPath(quoted[2], 'b/')
    }
  }
  // Unquoted form: a/<path> b/<path>. Often both paths match; try exact midpoint first when identical, else ` b/`.
  const bIdx = rest.indexOf(' b/')
  if (bIdx > 0) {
    return {
      oldPath: cleanDiffHeaderPath(rest.slice(0, bIdx), 'a/'),
      newPath: cleanDiffHeaderPath(rest.slice(bIdx + 1), 'b/')
    }
  }
  return null
}

/** Strip non-diff placeholders and footers appended by `git.ts`. */
function stripNonDiffText(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '(no changes)' || trimmed === '(no branch yet)') return ''
  return raw
    .replace(/\n?… \(diff truncated\)\s*$/, '')
    .replace(/(?:^|\n)New untracked files:\n[\s\S]*$/, '')
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

/** Parse standard `git diff` unified output into per-file diffs with hunks and exact line numbers. */
export function parseUnifiedDiff(raw: string): ParsedFileDiff[] {
  const cleaned = stripNonDiffText(raw)
  if (!cleaned.trim()) return []

  const rawLines = cleaned.replace(/\r\n/g, '\n').split('\n')
  const files: ParsedFileDiff[] = []
  let current: ParsedFileDiff | null = null
  let currentHunk: DiffHunk | null = null
  let oldCursor = 0
  let newCursor = 0

  const finalizeCurrent = () => {
    if (!current) return
    current.path = current.status === 'deleted' ? (current.oldPath || current.newPath) : (current.newPath || current.oldPath)
    if (current.path) files.push(current)
    current = null
    currentHunk = null
  }

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]

    if (line.startsWith('diff --git ')) {
      finalizeCurrent()
      const parsed = parseDiffGitLine(line)
      current = {
        oldPath: parsed?.oldPath ?? '',
        newPath: parsed?.newPath ?? '',
        path: parsed?.newPath || parsed?.oldPath || '',
        status: 'modified',
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: []
      }
      continue
    }

    if (!current) continue

    const hunkMatch = ! line.startsWith('+++') && !line.startsWith('---') ? line.match(HUNK_RE) : null
    if (hunkMatch) {
      const oldStart = Number(hunkMatch[1])
      const oldLines = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1
      const newStart = Number(hunkMatch[3])
      const newLines = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1
      currentHunk = {
        header: line,
        context: hunkMatch[5] ?? '',
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: []
      }
      current.hunks.push(currentHunk)
      oldCursor = oldStart
      newCursor = newStart
      continue
    }

    if (!currentHunk) {
      if (line.startsWith('new file mode ')) {
        current.status = 'added'
      } else if (line.startsWith('deleted file mode ')) {
        current.status = 'deleted'
      } else if (line.startsWith('rename from ')) {
        current.status = 'renamed'
        current.oldPath = cleanDiffHeaderPath(line.slice('rename from '.length), 'a/')
      } else if (line.startsWith('rename to ')) {
        current.status = 'renamed'
        current.newPath = cleanDiffHeaderPath(line.slice('rename to '.length), 'b/')
      } else if (line.startsWith('--- ')) {
        const rawOld = line.slice(4).split('\t')[0]
        if (rawOld.trim() === '/dev/null') current.status = 'added'
        else current.oldPath = cleanDiffHeaderPath(rawOld, 'a/')
      } else if (line.startsWith('+++ ')) {
        const rawNew = line.slice(4).split('\t')[0]
        if (rawNew.trim() === '/dev/null') current.status = 'deleted'
        else current.newPath = cleanDiffHeaderPath(rawNew, 'b/')
      } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        current.binary = true
      }
      continue
    }

    // Inside a hunk
    if (line.startsWith('\\ No newline at end of file')) {
      const prev = currentHunk.lines.at(-1)
      if (prev) prev.noNewline = true
      continue
    }

    const prefix = line[0]
    if (prefix === '+') {
      currentHunk.lines.push({
        kind: 'add',
        content: line.slice(1),
        oldLine: null,
        newLine: newCursor++
      })
      current.additions++
    } else if (prefix === '-') {
      currentHunk.lines.push({
        kind: 'del',
        content: line.slice(1),
        oldLine: oldCursor++,
        newLine: null
      })
      current.deletions++
    } else if (prefix === ' ') {
      currentHunk.lines.push({
        kind: 'context',
        content: line.slice(1),
        oldLine: oldCursor++,
        newLine: newCursor++
      })
    } else if (line === '' && i === rawLines.length - 1) {
      // Trailing newline at end of diff output
      continue
    } else if (line === '') {
      // Blank context line whose leading space was stripped
      currentHunk.lines.push({
        kind: 'context',
        content: '',
        oldLine: oldCursor++,
        newLine: newCursor++
      })
    }
  }

  finalizeCurrent()
  return files
}

function mergeSpans(spans: InlineSpan[]): InlineSpan[] {
  const merged: InlineSpan[] = []
  for (const s of spans) {
    if (!s.text) continue
    const last = merged.at(-1)
    if (last && last.changed === s.changed) last.text += s.text
    else merged.push({ ...s })
  }
  return merged
}

/** Compute word/token-level intra-line diff spans for a modified pair of lines. */
export function inlineDiffSpans(oldStr: string, newStr: string): { left: InlineSpan[]; right: InlineSpan[] } {
  if (oldStr === newStr) {
    return {
      left: oldStr ? [{ text: oldStr, changed: false }] : [],
      right: newStr ? [{ text: newStr, changed: false }] : []
    }
  }

  const oldTokens = oldStr.match(/\s+|\w+|[^\s\w]/g) ?? []
  const newTokens = newStr.match(/\s+|\w+|[^\s\w]/g) ?? []

  let prefix = 0
  const minLen = Math.min(oldTokens.length, newTokens.length)
  while (prefix < minLen && oldTokens[prefix] === newTokens[prefix]) prefix++

  let oldEnd = oldTokens.length
  let newEnd = newTokens.length
  while (oldEnd > prefix && newEnd > prefix && oldTokens[oldEnd - 1] === newTokens[newEnd - 1]) {
    oldEnd--
    newEnd--
  }

  const prefixText = oldTokens.slice(0, prefix).join('')
  const suffixText = oldTokens.slice(oldEnd).join('')
  const midOld = oldTokens.slice(prefix, oldEnd)
  const midNew = newTokens.slice(prefix, newEnd)

  const leftRaw: InlineSpan[] = []
  const rightRaw: InlineSpan[] = []
  if (prefixText) {
    leftRaw.push({ text: prefixText, changed: false })
    rightRaw.push({ text: prefixText, changed: false })
  }

  const m = midOld.length
  const n = midNew.length
  if (m === 0 && n > 0) {
    rightRaw.push({ text: midNew.join(''), changed: true })
  } else if (n === 0 && m > 0) {
    leftRaw.push({ text: midOld.join(''), changed: true })
  } else if (m * n <= 2500) {
    // Token-level LCS DP
    const dp = new Uint16Array((m + 1) * (n + 1))
    const width = n + 1
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i * width + j] =
          midOld[i] === midNew[j]
            ? dp[(i + 1) * width + (j + 1)] + 1
            : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)])
      }
    }
    let i = 0
    let j = 0
    while (i < m && j < n) {
      if (midOld[i] === midNew[j]) {
        leftRaw.push({ text: midOld[i], changed: false })
        rightRaw.push({ text: midNew[j], changed: false })
        i++
        j++
      } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
        leftRaw.push({ text: midOld[i++], changed: true })
      } else {
        rightRaw.push({ text: midNew[j++], changed: true })
      }
    }
    while (i < m) leftRaw.push({ text: midOld[i++], changed: true })
    while (j < n) rightRaw.push({ text: midNew[j++], changed: true })
  } else {
    leftRaw.push({ text: midOld.join(''), changed: true })
    rightRaw.push({ text: midNew.join(''), changed: true })
  }

  if (suffixText) {
    leftRaw.push({ text: suffixText, changed: false })
    rightRaw.push({ text: suffixText, changed: false })
  }

  return {
    left: mergeSpans(leftRaw),
    right: mergeSpans(rightRaw)
  }
}

/** Pair consecutive `del` and `add` runs into aligned left/right rows for Split diff mode. */
export function toSplitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.kind === 'context') {
      rows.push({ left: line, right: line })
      i++
      continue
    }

    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++])
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++])

    const count = Math.max(dels.length, adds.length)
    for (let k = 0; k < count; k++) {
      const left = dels[k] ?? null
      const right = adds[k] ?? null
      if (left && right) {
        const spans = inlineDiffSpans(left.content, right.content)
        rows.push({ left, right, leftSpans: spans.left, rightSpans: spans.right })
      } else {
        rows.push({ left, right })
      }
    }
  }
  return rows
}

/** True if `fileDiff` corresponds to the normalized guide file path (including renamed/deleted paths). */
export function matchesDiffFile(fileDiff: ParsedFileDiff, targetFile: string): boolean {
  const target = normalizeGuidePath(targetFile)
  if (!target) return false
  return (
    normalizeGuidePath(fileDiff.path) === target ||
    normalizeGuidePath(fileDiff.newPath) === target ||
    normalizeGuidePath(fileDiff.oldPath) === target
  )
}

function hunkContainsComment(hunk: DiffHunk, comments: readonly ReviewGuideComment[]): boolean {
  if (comments.length === 0) return false
  return hunk.lines.some((l) =>
    comments.some((c) => l.newLine === c.line || l.oldLine === c.line)
  )
}

function hunkMatchesRefByNew(hunk: DiffHunk, ref: ReviewGuideHunkRef): boolean {
  if (hunk.lines.some((l) => l.newLine !== null && l.newLine >= ref.startLine && l.newLine <= ref.endLine)) {
    return true
  }
  if (hunk.newLines > 0) {
    const hunkEnd = hunk.newStart + hunk.newLines - 1
    return hunk.newStart <= ref.endLine && hunkEnd >= ref.startLine
  }
  return false
}

function hunkMatchesRefByOld(hunk: DiffHunk, ref: ReviewGuideHunkRef): boolean {
  if (hunk.lines.some((l) => l.oldLine !== null && l.oldLine >= ref.startLine && l.oldLine <= ref.endLine)) {
    return true
  }
  if (hunk.oldLines > 0) {
    const hunkEnd = hunk.oldStart + hunk.oldLines - 1
    return hunk.oldStart <= ref.endLine && hunkEnd >= ref.startLine
  }
  return false
}

function collectHighlightedLines(
  fileDiff: ParsedFileDiff,
  refs: readonly ReviewGuideHunkRef[]
): { highlightedLines: Set<DiffLine>; matchedHunks: Set<DiffHunk> } {
  const highlightedLines = new Set<DiffLine>()
  const matchedHunks = new Set<DiffHunk>()
  if (refs.length === 0) return { highlightedLines, matchedHunks }

  for (const ref of refs) {
    const useOldOnly = fileDiff.status === 'deleted'
    const newMatches = useOldOnly ? [] : fileDiff.hunks.filter((h) => hunkMatchesRefByNew(h, ref))

    if (newMatches.length > 0) {
      for (const hunk of newMatches) {
        matchedHunks.add(hunk)
        let cursor = hunk.newStart
        for (const line of hunk.lines) {
          if (line.newLine !== null) {
            cursor = line.newLine
            if (cursor >= ref.startLine && cursor <= ref.endLine) highlightedLines.add(line)
            cursor++
          } else if (cursor >= ref.startLine && cursor <= ref.endLine) {
            // Deleted line inside the active new-file range
            highlightedLines.add(line)
          }
        }
      }
    } else {
      // Deleted file or old-line reference fallback
      for (const hunk of fileDiff.hunks) {
        if (!hunkMatchesRefByOld(hunk, ref)) continue
        matchedHunks.add(hunk)
        for (const line of hunk.lines) {
          if (line.oldLine !== null && line.oldLine >= ref.startLine && line.oldLine <= ref.endLine) {
            highlightedLines.add(line)
          }
        }
      }
    }
  }

  return { highlightedLines, matchedHunks }
}

/**
 * Compute how a file diff should be shown for a given `ReviewGuideStep`:
 * - Filters hunks when `step.hunks` targets this file (keeping hunks that overlap `step.hunks` or contain a comment).
 * - Shows all hunks when the file is in `step.files` without hunk ranges and the step has other hunks/comments.
 * - Collapses referenced files by default when the step has neither hunks nor comments (checklist/manual verification step).
 */
export function resolveStepFileView(fileDiff: ParsedFileDiff | null, step: ReviewGuideStep, fallbackFile = ''): StepFileView {
  const file = fileDiff?.path || normalizeGuidePath(fallbackFile)
  const defaultCollapsed = step.hunks.length === 0 && step.comments.length === 0
  if (!fileDiff) {
    return {
      file,
      fileDiff: null,
      visibleHunks: [],
      hiddenHunkCount: 0,
      defaultCollapsed,
      highlightedLines: new Set()
    }
  }

  const fileRefs = step.hunks.filter((h) => matchesDiffFile(fileDiff, h.file))
  const fileComments = step.comments.filter((c) => matchesDiffFile(fileDiff, c.file))
  const { highlightedLines, matchedHunks } = collectHighlightedLines(fileDiff, fileRefs)

  if (fileRefs.length > 0) {
    const visibleHunks = fileDiff.hunks.filter(
      (h) => matchedHunks.has(h) || hunkContainsComment(h, fileComments)
    )
    return {
      file: fileDiff.path,
      fileDiff,
      visibleHunks,
      hiddenHunkCount: fileDiff.hunks.length - visibleHunks.length,
      defaultCollapsed: false,
      highlightedLines
    }
  }

  return {
    file: fileDiff.path,
    fileDiff,
    visibleHunks: fileDiff.hunks,
    hiddenHunkCount: 0,
    defaultCollapsed,
    highlightedLines
  }
}

/**
 * Anchor comments to lines in `visibleHunks` (`newLine === comment.line`, falling back to `oldLine === comment.line`).
 * Comments outside `visibleHunks` are returned in `unanchored` so nothing is ever hidden.
 */
export function anchorComments(
  visibleHunks: readonly DiffHunk[],
  comments: readonly ReviewGuideComment[]
): AnchoredComments {
  const byLine = new Map<DiffLine, ReviewGuideComment[]>()
  const unanchored: ReviewGuideComment[] = []

  const allLines = visibleHunks.flatMap((h) => h.lines)

  for (const comment of comments) {
    const target =
      allLines.find((l) => l.newLine === comment.line) ??
      allLines.find((l) => l.oldLine === comment.line)
    if (target) {
      const list = byLine.get(target)
      if (list) list.push(comment)
      else byLine.set(target, [comment])
    } else {
      unanchored.push(comment)
    }
  }

  return { byLine, unanchored }
}

export type LineDiffKind = 'unchanged' | 'added' | 'removed'

export interface LineDiffEntry {
  kind: LineDiffKind
  text: string
}

function splitDiffLines(text: string): string[] {
  if (text === '') return []
  return text.replace(/\r\n/g, '\n').split('\n')
}

/**
 * Computes a deterministic LCS-based line diff between two raw strings.
 * Returns ordered unchanged, removed, and added lines.
 */
export function diffLines(a: string, b: string): LineDiffEntry[] {
  const linesA = splitDiffLines(a)
  const linesB = splitDiffLines(b)
  const m = linesA.length
  const n = linesB.length

  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] =
        linesA[i] === linesB[j]
          ? 1 + dp[i + 1][j + 1]
          : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const result: LineDiffEntry[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (linesA[i] === linesB[j]) {
      result.push({ kind: 'unchanged', text: linesA[i] })
      i++
      j++
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      result.push({ kind: 'removed', text: linesA[i] })
      i++
    } else {
      result.push({ kind: 'added', text: linesB[j] })
      j++
    }
  }
  while (i < m) {
    result.push({ kind: 'removed', text: linesA[i++] })
  }
  while (j < n) {
    result.push({ kind: 'added', text: linesB[j++] })
  }
  return result
}
