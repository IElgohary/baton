import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  anchorComments,
  inlineDiffSpans,
  matchesDiffFile,
  toSplitRows,
  type DiffHunk,
  type DiffLine,
  type FileStatus,
  type InlineSpan,
  type ParsedFileDiff
} from '../../shared/diff'
import { normalizeGuidePath, type CommentSeverity, type ReviewGuideComment } from '../../shared/reviewGuide'
import type { PrCommentDraft, PrCommentDraftSide, PrCommentDraftStatus, PrInlineComment } from '../../shared/types'
import {
  detectLanguage,
  ensureLanguageLoaded,
  highlightBlockSync,
  isLanguageReady,
  mergeTokensAndSpans,
  type HighlightToken
} from './highlight'
import { Markdown } from './Markdown'
import { draftLocation, draftSide, type PrDiffLocation } from './prDiffLocation'

export type DiffLayout = 'unified' | 'split'

export function fileCardDomId(filePath: string): string {
  return `diff-file-${filePath.replace(/[^a-zA-Z0-9_-]/g, '_')}`
}

const STATUS_META: Record<FileStatus, { label: string; title: string; cls: string }> = {
  modified: {
    label: 'M',
    title: 'Modified',
    cls: 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
  },
  added: {
    label: 'A',
    title: 'Added',
    cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
  },
  deleted: {
    label: 'D',
    title: 'Deleted',
    cls: 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300'
  },
  renamed: {
    label: 'R',
    title: 'Renamed',
    cls: 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300'
  }
}

const SEVERITY_STYLE: Record<
  CommentSeverity,
  { icon: string; label: string; box: string; badge: string }
> = {
  error: {
    icon: '✕',
    label: 'Issue',
    box: 'border-rose-300 bg-rose-50/95 text-rose-950 dark:border-rose-800/80 dark:bg-rose-950/50 dark:text-rose-100',
    badge: 'bg-rose-200/80 text-rose-900 dark:bg-rose-900/80 dark:text-rose-200'
  },
  warning: {
    icon: '⚠',
    label: 'Warning',
    box: 'border-amber-300 bg-amber-50/95 text-amber-950 dark:border-amber-800/80 dark:bg-amber-950/50 dark:text-amber-100',
    badge: 'bg-amber-200/80 text-amber-900 dark:bg-amber-900/80 dark:text-amber-200'
  },
  info: {
    icon: 'ℹ',
    label: 'Note',
    box: 'border-indigo-200 bg-indigo-50/85 text-neutral-900 dark:border-indigo-800/80 dark:bg-indigo-950/45 dark:text-neutral-100',
    badge: 'bg-indigo-200/75 text-indigo-900 dark:bg-indigo-900/80 dark:text-indigo-200'
  }
}

export function CommentCallout({ comment }: { comment: ReviewGuideComment }) {
  const s = SEVERITY_STYLE[comment.severity]
  const lineRange =
    comment.endLine && comment.endLine > comment.line
      ? `Lines ${comment.line}–${comment.endLine}`
      : `Line ${comment.line}`

  return (
    <div className={`my-1.5 rounded-md border px-3 py-2 font-sans text-xs whitespace-normal shadow-2xs ${s.box}`}>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <span className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${s.badge}`}>
          <span aria-hidden="true">{s.icon}</span>
          {s.label}
        </span>
        <span className="font-mono text-[11px] opacity-75">{lineRange}</span>
        {comment.author && (
          <span className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] font-medium dark:bg-white/10">
            @{comment.author}
          </span>
        )}
      </div>
      <Markdown text={comment.body} className="text-xs leading-relaxed" />
    </div>
  )
}

interface InlineDraftTarget {
  line: number
  side: PrCommentDraftSide
}

/** A line the diff should reveal: used by "Go to file" to expand, scroll to and highlight it. */
export type DiffLineTarget = InlineDraftTarget

/** A requested jump, with a request id so repeating the same jump scrolls again. */
export interface DiffNavigationTarget extends PrDiffLocation {
  requestId: number
}

function targetForLine(line: DiffLine): InlineDraftTarget | null {
  if (line.kind === 'del') {
    return line.oldLine !== null ? { line: line.oldLine, side: 'LEFT' } : null
  }
  return line.newLine !== null ? { line: line.newLine, side: 'RIGHT' } : null
}

/**
 * Find the diff line a comment on `side` at `line` belongs to. LEFT prefers a deletion line (its `oldLine` is the
 * commented line), RIGHT prefers an addition line (its `newLine` is). Context lines work for both sides.
 */
function lineForSide(
  lines: readonly DiffLine[],
  line: number,
  side: PrCommentDraftSide
): DiffLine | undefined {
  if (side === 'LEFT') {
    return lines.find((l) => l.oldLine === line && l.kind === 'del') ?? lines.find((l) => l.oldLine === line)
  }
  return lines.find((l) => l.newLine === line && l.kind === 'add') ?? lines.find((l) => l.newLine === line)
}

function pushTo<T>(map: Map<DiffLine, T[]>, line: DiffLine, item: T): void {
  const list = map.get(line)
  if (list) list.push(item)
  else map.set(line, [item])
}

function hunksContainLine(hunks: readonly DiffHunk[], target: DiffLineTarget): boolean {
  return hunks.some((h) =>
    h.lines.some((l) => (target.side === 'LEFT' ? l.oldLine : l.newLine) === target.line)
  )
}

/** Drafts with no line, or a line outside the visible hunks, stay in `unanchored` so nothing is hidden. */
function anchorPrDrafts(
  visibleHunks: readonly DiffHunk[],
  drafts: readonly PrCommentDraft[]
): { byLine: Map<DiffLine, PrCommentDraft[]>; unanchored: PrCommentDraft[] } {
  const byLine = new Map<DiffLine, PrCommentDraft[]>()
  const unanchored: PrCommentDraft[] = []
  const allLines = visibleHunks.flatMap((h) => h.lines)

  for (const draft of drafts) {
    const target =
      draft.line == null ? undefined : lineForSide(allLines, draft.line, draftSide(draft))
    if (target) pushTo(byLine, target, draft)
    else unanchored.push(draft)
  }
  return { byLine, unanchored }
}

/**
 * Anchor GitHub inline review comments by file, line and side. An outdated comment (`line === null`) falls back to
 * `original_line`; anything that still cannot be placed stays in `unanchored`.
 */
function anchorPrInlineComments(
  visibleHunks: readonly DiffHunk[],
  comments: readonly PrInlineComment[]
): { byLine: Map<DiffLine, PrInlineComment[]>; unanchored: PrInlineComment[] } {
  const byLine = new Map<DiffLine, PrInlineComment[]>()
  const unanchored: PrInlineComment[] = []
  const allLines = visibleHunks.flatMap((h) => h.lines)

  for (const comment of comments) {
    const line = comment.line ?? comment.original_line
    const target = line == null ? undefined : lineForSide(allLines, line, prInlineCommentSide(comment))
    if (target) pushTo(byLine, target, comment)
    else unanchored.push(comment)
  }
  return { byLine, unanchored }
}

function prInlineCommentSide(comment: PrInlineComment): PrCommentDraftSide {
  return comment.side === 'LEFT' ? 'LEFT' : 'RIGHT'
}

/** Where a comment was written, and whether GitHub no longer tracks it to the current diff. */
function prInlineCommentLine(comment: PrInlineComment): number | null {
  return comment.line ?? comment.original_line
}

function prInlineCommentIsOutdated(comment: PrInlineComment): boolean {
  return comment.line == null && comment.original_line != null
}

const DRAFT_STATUS_BADGE: Record<PrCommentDraftStatus, string> = {
  draft: 'bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-200',
  approved: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300',
  posted: 'bg-blue-100 text-blue-800 dark:bg-blue-900/60 dark:text-blue-300',
  discarded: 'bg-red-100 text-red-800 dark:bg-red-900/60 dark:text-red-300'
}

function PrDraftCallout({
  draft,
  onUpdate,
  onPost,
  onOpenExternal,
  onGoToFile
}: {
  draft: PrCommentDraft
  onUpdate?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPost?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  onGoToFile?: (location: PrDiffLocation) => void
}) {
  const [editing, setEditing] = useState(false)
  const [body, setBody] = useState(draft.body)
  const [busy, setBusy] = useState(false)
  const location = draftLocation(draft)

  const saveEdit = async () => {
    const trimmed = body.trim()
    if (!trimmed || !onUpdate) return
    setBusy(true)
    try {
      await onUpdate(draft.id, { body: trimmed })
      setEditing(false)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      data-diff-callout="pr-draft"
      data-draft-id={draft.id}
      data-draft-status={draft.status}
      data-side={draftSide(draft)}
      data-line={draft.line ?? undefined}
      className="my-1.5 rounded-md border border-emerald-300 bg-emerald-50/85 px-3 py-2 font-sans text-xs whitespace-normal text-neutral-900 shadow-2xs dark:border-emerald-800/80 dark:bg-emerald-950/40 dark:text-neutral-100"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-emerald-200/80 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-emerald-950 uppercase dark:bg-emerald-900/80 dark:text-emerald-200">
            PR Comment
          </span>
          {draft.line != null && (
            <span className="font-mono text-[11px] opacity-75">
              Line {draft.line} ({draftSide(draft)})
            </span>
          )}
          <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${DRAFT_STATUS_BADGE[draft.status]}`}>
            {draft.status}
          </span>
        </div>

        {!editing && (
          <div className="flex items-center gap-1.5">
            {onGoToFile && location && (
              <button
                type="button"
                data-go-to-file=""
                title={`Go to ${location.path}:${location.line}`}
                onClick={() => onGoToFile(location)}
                className="rounded border border-emerald-300 px-2 py-0.5 text-[11px] text-emerald-800 hover:bg-emerald-100 dark:border-emerald-700 dark:text-emerald-300 dark:hover:bg-emerald-950"
              >
                Go to file
              </button>
            )}
            {draft.status !== 'posted' && onUpdate && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setBody(draft.body)
                    setEditing(true)
                  }}
                  className="rounded border border-neutral-300 bg-white px-2 py-0.5 text-[11px] text-neutral-700 hover:bg-neutral-100 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-300"
                >
                  Edit
                </button>
                {draft.status === 'draft' && (
                  <button
                    type="button"
                    onClick={() => void onUpdate(draft.id, { status: 'approved' })}
                    className="rounded bg-emerald-600 px-2 py-0.5 text-[11px] text-white hover:bg-emerald-700"
                  >
                    Approve
                  </button>
                )}
                {draft.status === 'approved' && onPost && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true)
                      try {
                        await onPost(draft.id)
                      } finally {
                        setBusy(false)
                      }
                    }}
                    className="rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white hover:bg-blue-700 disabled:opacity-50"
                  >
                    {busy ? 'Posting…' : 'Post'}
                  </button>
                )}
                {(draft.status === 'draft' || draft.status === 'approved') && (
                  <button
                    type="button"
                    onClick={() => void onUpdate(draft.id, { status: 'discarded' })}
                    className="rounded bg-rose-600 px-2 py-0.5 text-[11px] text-white hover:bg-rose-700"
                  >
                    Discard
                  </button>
                )}
              </>
            )}
            {draft.status === 'posted' && draft.url && onOpenExternal && (
              <button
                type="button"
                onClick={() => onOpenExternal(draft.url!)}
                className="rounded border border-blue-300 px-2 py-0.5 text-[11px] text-blue-700 hover:bg-blue-50 dark:border-blue-700 dark:text-blue-300 dark:hover:bg-blue-950"
              >
                View on GitHub
              </button>
            )}
          </div>
        )}
      </div>

      {draft.error && (
        <p className="mb-1.5 rounded bg-red-50 px-2 py-1 text-[11px] text-red-700 dark:bg-red-950/60 dark:text-red-300">
          {draft.error}
        </p>
      )}

      {editing ? (
        <div className="space-y-1.5">
          <textarea
            value={body}
            onChange={(e) => setBody(e.target.value)}
            rows={3}
            className="input w-full text-xs"
          />
          <div className="flex justify-end gap-1.5">
            <button type="button" className="btn px-2 py-0.5 text-[11px]" onClick={() => setEditing(false)}>
              Cancel
            </button>
            <button
              type="button"
              disabled={busy || !body.trim()}
              onClick={() => void saveEdit()}
              className="btn-primary px-2 py-0.5 text-[11px]"
            >
              Save
            </button>
          </div>
        </div>
      ) : (
        <Markdown text={draft.body} className="text-xs leading-relaxed" />
      )}
    </div>
  )
}

/**
 * A GitHub inline review comment, rendered read-only at its line. Drafts get the editable `PrDraftCallout`; this is
 * someone else's comment, so the only action is opening it on GitHub.
 */
function PrInlineCommentCallout({
  comment,
  onOpenExternal
}: {
  comment: PrInlineComment
  onOpenExternal?: (url: string) => void
}) {
  const line = prInlineCommentLine(comment)
  const side = prInlineCommentSide(comment)
  const outdated = prInlineCommentIsOutdated(comment)

  return (
    <div
      data-diff-callout="github-inline-comment"
      data-comment-id={comment.id}
      data-side={side}
      data-line={line ?? undefined}
      data-outdated={outdated ? 'true' : undefined}
      className="my-1.5 rounded-md border border-indigo-300 bg-indigo-50/85 px-3 py-2 font-sans text-xs whitespace-normal text-neutral-900 shadow-2xs dark:border-indigo-800/80 dark:bg-indigo-950/40 dark:text-neutral-100"
    >
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="rounded bg-indigo-200/80 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-indigo-950 uppercase dark:bg-indigo-900/80 dark:text-indigo-200">
            Review comment
          </span>
          {comment.author && (
            <span className="rounded bg-black/5 px-1.5 py-0.5 text-[11px] font-medium dark:bg-white/10">
              @{comment.author}
            </span>
          )}
          {line != null && (
            <span className="font-mono text-[11px] opacity-75">
              Line {line} ({side})
            </span>
          )}
          {outdated && (
            <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px] font-medium text-amber-900 dark:bg-amber-900/70 dark:text-amber-200">
              Outdated
            </span>
          )}
        </div>
        {comment.html_url && onOpenExternal && (
          <button
            type="button"
            onClick={() => onOpenExternal(comment.html_url!)}
            className="rounded border border-indigo-300 px-2 py-0.5 text-[11px] text-indigo-700 hover:bg-indigo-100 dark:border-indigo-700 dark:text-indigo-300 dark:hover:bg-indigo-950"
          >
            View on GitHub
          </button>
        )}
      </div>
      {comment.body.trim() ? (
        <Markdown text={comment.body} className="text-xs leading-relaxed" />
      ) : (
        <p className="text-xs opacity-75">No comment text.</p>
      )}
    </div>
  )
}

function InlineCommentComposer({
  file,
  target,
  onSubmit,
  onCancel
}: {
  file: string
  target: InlineDraftTarget
  onSubmit: (body: string) => Promise<void>
  onCancel: () => void
}) {
  const [body, setBody] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const submit = async () => {
    const trimmed = body.trim()
    if (!trimmed || saving) return
    setSaving(true)
    setError(null)
    try {
      await onSubmit(trimmed)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
      setSaving(false)
    }
  }

  return (
    <div className="my-1.5 rounded-md border border-indigo-300 bg-white p-2.5 font-sans text-xs whitespace-normal shadow-xs dark:border-indigo-700 dark:bg-neutral-900">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-neutral-500 dark:text-neutral-400">
        <span className="font-mono">
          {file}:{target.line} {target.side === 'LEFT' ? '(LEFT)' : ''}
        </span>
        <span>Added as approved PR comment (posted on Post or Finalize Review)</span>
      </div>
      <textarea
        autoFocus
        rows={3}
        value={body}
        onChange={(e) => setBody(e.target.value)}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            void submit()
          } else if (e.key === 'Escape') {
            e.preventDefault()
            onCancel()
          }
        }}
        placeholder="Write an inline PR review comment…"
        className="input w-full text-xs"
      />
      {error && <p className="mt-1 text-[11px] text-red-600 dark:text-red-400">{error}</p>}
      <div className="mt-2 flex justify-end gap-1.5">
        <button type="button" className="btn px-2 py-0.5 text-[11px]" onClick={onCancel} disabled={saving}>
          Cancel
        </button>
        <button
          type="button"
          className="btn-primary px-2.5 py-0.5 text-[11px]"
          disabled={saving || !body.trim()}
          onClick={() => void submit()}
        >
          {saving ? 'Adding…' : 'Add comment'}
        </button>
      </div>
    </div>
  )
}

function splitDirAndBase(path: string): { dir: string; base: string } {
  const idx = path.lastIndexOf('/')
  if (idx < 0) return { dir: '', base: path }
  return { dir: path.slice(0, idx + 1), base: path.slice(idx + 1) }
}

function buildUnifiedInlineSpans(lines: readonly DiffLine[]): Map<DiffLine, InlineSpan[]> {
  const map = new Map<DiffLine, InlineSpan[]>()
  let i = 0
  while (i < lines.length) {
    if (lines[i].kind === 'context') {
      i++
      continue
    }
    const dels: DiffLine[] = []
    const adds: DiffLine[] = []
    while (i < lines.length && lines[i].kind === 'del') dels.push(lines[i++])
    while (i < lines.length && lines[i].kind === 'add') adds.push(lines[i++])
    const pairs = Math.min(dels.length, adds.length)
    for (let k = 0; k < pairs; k++) {
      const spans = inlineDiffSpans(dels[k].content, adds[k].content)
      map.set(dels[k], spans.left)
      map.set(adds[k], spans.right)
    }
  }
  return map
}

function CodeLine({
  line,
  tokens,
  inlineSpans
}: {
  line: DiffLine
  tokens?: readonly HighlightToken[]
  inlineSpans?: readonly InlineSpan[]
}) {
  const segments = mergeTokensAndSpans(tokens, line.content, inlineSpans)
  const changedCls =
    line.kind === 'add'
      ? 'rounded-[2px] bg-emerald-300/50 dark:bg-emerald-500/30'
      : line.kind === 'del'
        ? 'rounded-[2px] bg-rose-300/50 dark:bg-rose-500/30'
        : ''

  return (
    <>
      {segments.length === 0 ? (
        ' '
      ) : (
        segments.map((seg, i) => {
          const hasColor = Boolean(seg.light || seg.dark)
          const style = hasColor
            ? ({
                ...(seg.light ? { '--shiki-light': seg.light } : {}),
                ...(seg.dark ? { '--shiki-dark': seg.dark } : {})
              } as CSSProperties)
            : undefined
          const cls = [hasColor ? 'shiki-token' : '', seg.changed ? changedCls : ''].filter(Boolean).join(' ')
          return cls || style ? (
            <span key={i} className={cls || undefined} style={style}>
              {seg.text}
            </span>
          ) : (
            <Fragment key={i}>{seg.text}</Fragment>
          )
        })
      )}
      {line.noNewline && (
        <span className="ml-2 select-none rounded bg-neutral-200/80 px-1 py-0.5 font-sans text-[10px] text-neutral-600 dark:bg-neutral-800 dark:text-neutral-400">
          no newline at EOF
        </span>
      )}
    </>
  )
}

function tokenizeHunkLines(langPath: string, hunk: DiffHunk, readyTick: number): Map<DiffLine, HighlightToken[]> {
  void readyTick
  const map = new Map<DiffLine, HighlightToken[]>()
  const lang = detectLanguage(langPath)
  if (!lang || !isLanguageReady(lang)) return map

  // Tokenize old-side and new-side streams separately so deleted lines don't corrupt multi-line state of added lines
  const oldLines = hunk.lines.filter((l) => l.kind !== 'add')
  const newLines = hunk.lines.filter((l) => l.kind !== 'del')

  const oldTokens = highlightBlockSync(lang, oldLines.map((l) => l.content))
  if (oldTokens) {
    oldLines.forEach((line, idx) => {
      if (oldTokens[idx]) map.set(line, oldTokens[idx])
    })
  }

  const newTokens = highlightBlockSync(lang, newLines.map((l) => l.content))
  if (newTokens) {
    newLines.forEach((line, idx) => {
      if (newTokens[idx]) map.set(line, newTokens[idx])
    })
  }

  return map
}

function UnifiedHunkSection({
  filePath,
  hunk,
  highlightedLines,
  navLine,
  commentsByLine,
  draftsByLine,
  prCommentsByLine,
  composing,
  onStartCompose,
  onSubmitCompose,
  onCancelCompose,
  onUpdatePrDraft,
  onPostPrDraft,
  onOpenExternal,
  onGoToFile,
  readyTick
}: {
  filePath: string
  hunk: DiffHunk
  highlightedLines: ReadonlySet<DiffLine>
  navLine: DiffLineTarget | null
  commentsByLine: ReadonlyMap<DiffLine, ReviewGuideComment[]>
  draftsByLine: ReadonlyMap<DiffLine, PrCommentDraft[]>
  prCommentsByLine: ReadonlyMap<DiffLine, PrInlineComment[]>
  composing: InlineDraftTarget | null
  onStartCompose?: (target: InlineDraftTarget) => void
  onSubmitCompose?: (target: InlineDraftTarget, body: string) => Promise<void>
  onCancelCompose?: () => void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  onGoToFile?: (location: PrDiffLocation) => void
  readyTick: number
}) {
  const tokenMap = useMemo(() => tokenizeHunkLines(filePath, hunk, readyTick), [filePath, hunk, readyTick])
  const inlineSpansMap = useMemo(() => buildUnifiedInlineSpans(hunk.lines), [hunk.lines])

  return (
    <>
      <tr className="border-y border-neutral-200/80 bg-indigo-50/50 text-[11px] text-indigo-700 dark:border-neutral-800 dark:bg-indigo-950/25 dark:text-indigo-300">
        <td colSpan={3} className="w-28 select-none px-2 py-1 text-right font-mono opacity-75">
          @@
        </td>
        <td className="px-3 py-1 font-mono whitespace-pre">
          {hunk.header}
        </td>
      </tr>
      {hunk.lines.map((line, idx) => {
        const highlighted = highlightedLines.has(line)
        const lineComments = commentsByLine.get(line)
        const lineDrafts = draftsByLine.get(line)
        const linePrComments = prCommentsByLine.get(line)
        const target = targetForLine(line)
        const isComposing =
          Boolean(composing && target && composing.line === target.line && composing.side === target.side)
        const rowBg =
          line.kind === 'add'
            ? 'bg-emerald-50/80 dark:bg-emerald-950/30'
            : line.kind === 'del'
              ? 'bg-rose-50/80 dark:bg-rose-950/30'
              : highlighted
                ? 'bg-indigo-50/45 dark:bg-indigo-950/20'
                : 'bg-white dark:bg-neutral-900'
        const gutterBg =
          line.kind === 'add'
            ? 'bg-emerald-100/70 text-emerald-800/80 dark:bg-emerald-950/60 dark:text-emerald-300/70'
            : line.kind === 'del'
              ? 'bg-rose-100/70 text-rose-800/80 dark:bg-rose-950/60 dark:text-rose-300/70'
              : highlighted
                ? 'bg-indigo-100/50 text-indigo-700 dark:bg-indigo-950/45 dark:text-indigo-300'
                : 'bg-neutral-50 text-neutral-400 dark:bg-neutral-950/60 dark:text-neutral-500'
        const marker = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
        const markerColor =
          line.kind === 'add'
            ? 'text-emerald-700 dark:text-emerald-400'
            : line.kind === 'del'
              ? 'text-rose-700 dark:text-rose-400'
              : 'text-neutral-400'
        const isNavLine = Boolean(
          navLine &&
            (navLine.side === 'LEFT' ? line.oldLine === navLine.line : line.newLine === navLine.line)
        )

        return (
          <Fragment key={idx}>
            <tr
              className={`group ${rowBg} leading-5 ${isNavLine ? 'ring-2 ring-inset ring-amber-400 dark:ring-amber-500' : ''}`}
              data-diff-old-line={line.oldLine ?? undefined}
              data-diff-new-line={line.newLine ?? undefined}
              data-nav-highlight={isNavLine ? 'true' : undefined}
            >
              <td
                className={`w-12 select-none border-r border-neutral-200/70 px-2 text-right font-mono text-[11px] dark:border-neutral-800/80 ${gutterBg} ${highlighted ? 'border-l-[3px] border-l-indigo-500' : ''}`}
              >
                {line.oldLine ?? ''}
              </td>
              <td
                className={`w-12 select-none border-r border-neutral-200/70 px-2 text-right font-mono text-[11px] dark:border-neutral-800/80 ${gutterBg}`}
              >
                {line.newLine ?? ''}
              </td>
              <td className={`w-6 select-none text-center font-mono text-xs ${markerColor}`}>
                {onStartCompose && target ? (
                  <>
                    <span className="hidden md:inline group-hover:hidden">{marker}</span>
                    <button
                      type="button"
                      onClick={() => onStartCompose(target)}
                      title={`Add PR comment on line ${target.line}`}
                      aria-label={`Add PR comment on ${filePath} line ${target.line}`}
                      className="inline-flex h-6 w-6 md:hidden md:h-4 md:w-4 items-center justify-center rounded bg-indigo-600 text-[11px] font-bold text-white group-hover:inline-flex hover:bg-indigo-700"
                    >
                      +
                    </button>
                  </>
                ) : (
                  marker
                )}
              </td>
              <td className="px-2 font-mono text-xs whitespace-pre text-neutral-900 dark:text-neutral-100">
                <CodeLine line={line} tokens={tokenMap.get(line)} inlineSpans={inlineSpansMap.get(line)} />
              </td>
            </tr>
            {((lineComments && lineComments.length > 0) ||
              (lineDrafts && lineDrafts.length > 0) ||
              (linePrComments && linePrComments.length > 0) ||
              isComposing) && (
              <tr
                data-diff-anchor="line"
                data-file={filePath}
                className="bg-neutral-50/70 dark:bg-neutral-950/60"
              >
                <td colSpan={4} className="border-y border-neutral-200/70 px-4 py-1 dark:border-neutral-800">
                  {lineComments?.map((c) => (
                    <CommentCallout key={c.id} comment={c} />
                  ))}
                  {linePrComments?.map((c) => (
                    <PrInlineCommentCallout key={c.id} comment={c} onOpenExternal={onOpenExternal} />
                  ))}
                  {lineDrafts?.map((d) => (
                    <PrDraftCallout
                      key={d.id}
                      draft={d}
                      onUpdate={onUpdatePrDraft}
                      onPost={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                    />
                  ))}
                  {isComposing && composing && onSubmitCompose && onCancelCompose && (
                    <InlineCommentComposer
                      file={filePath}
                      target={composing}
                      onSubmit={(body) => onSubmitCompose(composing, body)}
                      onCancel={onCancelCompose}
                    />
                  )}
                </td>
              </tr>
            )}
          </Fragment>
        )
      })}
    </>
  )
}

function SplitHunkSection({
  filePath,
  hunk,
  highlightedLines,
  navLine,
  commentsByLine,
  draftsByLine,
  prCommentsByLine,
  composing,
  onStartCompose,
  onSubmitCompose,
  onCancelCompose,
  onUpdatePrDraft,
  onPostPrDraft,
  onOpenExternal,
  onGoToFile,
  readyTick
}: {
  filePath: string
  hunk: DiffHunk
  highlightedLines: ReadonlySet<DiffLine>
  navLine: DiffLineTarget | null
  commentsByLine: ReadonlyMap<DiffLine, ReviewGuideComment[]>
  draftsByLine: ReadonlyMap<DiffLine, PrCommentDraft[]>
  prCommentsByLine: ReadonlyMap<DiffLine, PrInlineComment[]>
  composing: InlineDraftTarget | null
  onStartCompose?: (target: InlineDraftTarget) => void
  onSubmitCompose?: (target: InlineDraftTarget, body: string) => Promise<void>
  onCancelCompose?: () => void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  onGoToFile?: (location: PrDiffLocation) => void
  readyTick: number
}) {
  const tokenMap = useMemo(() => tokenizeHunkLines(filePath, hunk, readyTick), [filePath, hunk, readyTick])
  const rows = useMemo(() => toSplitRows(hunk.lines), [hunk.lines])

  return (
    <>
      <tr className="border-y border-neutral-200/80 bg-indigo-50/50 text-[11px] text-indigo-700 dark:border-neutral-800 dark:bg-indigo-950/25 dark:text-indigo-300">
        <td colSpan={6} className="px-3 py-1 font-mono whitespace-pre">
          {hunk.header}
        </td>
      </tr>
      {rows.map((row, idx) => {
        const leftHi = row.left ? highlightedLines.has(row.left) : false
        const rightHi = row.right ? highlightedLines.has(row.right) : false

        const isSharedContext = row.left !== null && row.left === row.right
        const sharedComments = isSharedContext ? commentsByLine.get(row.left!) : undefined
        const leftComments = !isSharedContext && row.left ? commentsByLine.get(row.left) : undefined
        const rightComments = !isSharedContext && row.right ? commentsByLine.get(row.right) : undefined

        const sharedDrafts = isSharedContext ? draftsByLine.get(row.left!) : undefined
        // Side-aware content: LEFT goes in the old column, RIGHT (and side-less drafts) in the new one, even on
        // context lines where both columns show the same DiffLine.
        const leftDrafts = isSharedContext
          ? (sharedDrafts ?? []).filter((d) => draftSide(d) === 'LEFT')
          : row.left
            ? draftsByLine.get(row.left)
            : undefined
        const rightDrafts = isSharedContext
          ? (sharedDrafts ?? []).filter((d) => draftSide(d) === 'RIGHT')
          : row.right
            ? draftsByLine.get(row.right)
            : undefined

        const sharedPrComments = isSharedContext ? prCommentsByLine.get(row.left!) : undefined
        const leftPrComments = isSharedContext
          ? (sharedPrComments ?? []).filter((c) => prInlineCommentSide(c) === 'LEFT')
          : row.left
            ? prCommentsByLine.get(row.left)
            : undefined
        const rightPrComments = isSharedContext
          ? (sharedPrComments ?? []).filter((c) => prInlineCommentSide(c) === 'RIGHT')
          : row.right
            ? prCommentsByLine.get(row.right)
            : undefined

        const leftTarget = row.left ? targetForLine(row.left) : null
        const rightTarget = row.right ? targetForLine(row.right) : null
        const isComposingLeft = Boolean(
          !isSharedContext && composing && leftTarget && composing.line === leftTarget.line && composing.side === leftTarget.side
        )
        const isComposingRight = Boolean(
          composing && rightTarget && composing.line === rightTarget.line && composing.side === rightTarget.side
        )

        const leftBg = !row.left
          ? 'bg-neutral-100/70 dark:bg-neutral-950/70'
          : row.left.kind === 'del'
            ? 'bg-rose-50/80 dark:bg-rose-950/30'
            : leftHi
              ? 'bg-indigo-50/45 dark:bg-indigo-950/20'
              : 'bg-white dark:bg-neutral-900'

        const rightBg = !row.right
          ? 'bg-neutral-100/70 dark:bg-neutral-950/70'
          : row.right.kind === 'add'
            ? 'bg-emerald-50/80 dark:bg-emerald-950/30'
            : rightHi
              ? 'bg-indigo-50/45 dark:bg-indigo-950/20'
              : 'bg-white dark:bg-neutral-900'

        const leftGutter = !row.left
          ? 'bg-neutral-100/80 dark:bg-neutral-950/80'
          : row.left.kind === 'del'
            ? 'bg-rose-100/70 text-rose-800/80 dark:bg-rose-950/60 dark:text-rose-300/70'
            : leftHi
              ? 'bg-indigo-100/50 text-indigo-700 dark:bg-indigo-950/45 dark:text-indigo-300'
              : 'bg-neutral-50 text-neutral-400 dark:bg-neutral-950/60 dark:text-neutral-500'

        const rightGutter = !row.right
          ? 'bg-neutral-100/80 dark:bg-neutral-950/80'
          : row.right.kind === 'add'
            ? 'bg-emerald-100/70 text-emerald-800/80 dark:bg-emerald-950/60 dark:text-emerald-300/70'
            : rightHi
              ? 'bg-indigo-100/50 text-indigo-700 dark:bg-indigo-950/45 dark:text-indigo-300'
              : 'bg-neutral-50 text-neutral-400 dark:bg-neutral-950/60 dark:text-neutral-500'

        const leftMarker = row.left ? (row.left.kind === 'del' ? '-' : ' ') : ''
        const rightMarker = row.right ? (row.right.kind === 'add' ? '+' : ' ') : ''
        const leftNavLine = Boolean(navLine?.side === 'LEFT' && row.left && row.left.oldLine === navLine.line)
        const rightNavLine = Boolean(navLine?.side === 'RIGHT' && row.right && row.right.newLine === navLine.line)
        const navHighlight = 'ring-2 ring-inset ring-amber-400 dark:ring-amber-500'

        return (
          <Fragment key={idx}>
            <tr
              className="group leading-5"
              data-diff-old-line={row.left?.oldLine ?? undefined}
              data-diff-new-line={row.right?.newLine ?? undefined}
              data-nav-highlight={leftNavLine || rightNavLine ? 'true' : undefined}
            >
              {/* Left (old) side */}
              <td
                className={`w-11 select-none border-r border-neutral-200/70 px-1.5 text-right font-mono text-[11px] dark:border-neutral-800/80 ${leftGutter} ${leftHi ? 'border-l-[3px] border-l-indigo-500' : ''}`}
              >
                {row.left?.oldLine ?? ''}
              </td>
              <td className={`w-5 select-none text-center font-mono text-xs ${leftBg} ${row.left?.kind === 'del' ? 'text-rose-700 dark:text-rose-400' : 'text-neutral-400'}`}>
                {onStartCompose && leftTarget ? (
                  <>
                    <span className="hidden md:inline group-hover:hidden">{leftMarker}</span>
                    <button
                      type="button"
                      onClick={() => onStartCompose(leftTarget)}
                      title={`Add PR comment on line ${leftTarget.line}`}
                      className="inline-flex h-6 w-6 md:hidden md:h-4 md:w-4 items-center justify-center rounded bg-indigo-600 text-[11px] font-bold text-white group-hover:inline-flex hover:bg-indigo-700"
                    >
                      +
                    </button>
                  </>
                ) : (
                  leftMarker
                )}
              </td>
              <td className={`overflow-x-auto border-r border-neutral-200 px-2 font-mono text-xs whitespace-pre text-neutral-900 dark:border-neutral-800 dark:text-neutral-100 ${leftBg} ${leftNavLine ? navHighlight : ''}`}>
                {row.left ? (
                  <CodeLine line={row.left} tokens={tokenMap.get(row.left)} inlineSpans={row.leftSpans} />
                ) : (
                  ' '
                )}
              </td>

              {/* Right (new) side */}
              <td
                className={`w-11 select-none border-r border-neutral-200/70 px-1.5 text-right font-mono text-[11px] dark:border-neutral-800/80 ${rightGutter} ${rightHi ? 'border-l-[3px] border-l-indigo-500' : ''}`}
              >
                {row.right?.newLine ?? ''}
              </td>
              <td className={`w-5 select-none text-center font-mono text-xs ${rightBg} ${row.right?.kind === 'add' ? 'text-emerald-700 dark:text-emerald-400' : 'text-neutral-400'}`}>
                {onStartCompose && rightTarget ? (
                  <>
                    <span className="hidden md:inline group-hover:hidden">{rightMarker}</span>
                    <button
                      type="button"
                      onClick={() => onStartCompose(rightTarget)}
                      title={`Add PR comment on line ${rightTarget.line}`}
                      className="inline-flex h-6 w-6 md:hidden md:h-4 md:w-4 items-center justify-center rounded bg-indigo-600 text-[11px] font-bold text-white group-hover:inline-flex hover:bg-indigo-700"
                    >
                      +
                    </button>
                  </>
                ) : (
                  rightMarker
                )}
              </td>
              <td className={`overflow-x-auto px-2 font-mono text-xs whitespace-pre text-neutral-900 dark:text-neutral-100 ${rightBg} ${rightNavLine ? navHighlight : ''}`}>
                {row.right ? (
                  <CodeLine line={row.right} tokens={tokenMap.get(row.right)} inlineSpans={row.rightSpans} />
                ) : (
                  ' '
                )}
              </td>
            </tr>

            {((sharedComments && sharedComments.length > 0) || (isSharedContext && isComposingRight)) && (
              <tr className="bg-neutral-50/70 dark:bg-neutral-950/60">
                <td colSpan={6} className="border-y border-neutral-200/70 px-4 py-1 dark:border-neutral-800">
                  {sharedComments?.map((c) => (
                    <CommentCallout key={c.id} comment={c} />
                  ))}
                  {isSharedContext && isComposingRight && composing && onSubmitCompose && onCancelCompose && (
                    <InlineCommentComposer
                      file={filePath}
                      target={composing}
                      onSubmit={(body) => onSubmitCompose(composing, body)}
                      onCancel={onCancelCompose}
                    />
                  )}
                </td>
              </tr>
            )}

            {((leftComments && leftComments.length > 0) ||
              (rightComments && rightComments.length > 0) ||
              (leftDrafts && leftDrafts.length > 0) ||
              (rightDrafts && rightDrafts.length > 0) ||
              (leftPrComments && leftPrComments.length > 0) ||
              (rightPrComments && rightPrComments.length > 0) ||
              isComposingLeft ||
              (!isSharedContext && isComposingRight)) && (
              <tr
                data-diff-anchor="line"
                data-file={filePath}
                className="bg-neutral-50/70 dark:bg-neutral-950/60"
              >
                <td
                  data-side="LEFT"
                  colSpan={3}
                  className="border-y border-r border-neutral-200/70 px-3 py-1 align-top dark:border-neutral-800"
                >
                  {leftComments?.map((c) => (
                    <CommentCallout key={c.id} comment={c} />
                  ))}
                  {leftPrComments?.map((c) => (
                    <PrInlineCommentCallout key={c.id} comment={c} onOpenExternal={onOpenExternal} />
                  ))}
                  {leftDrafts?.map((d) => (
                    <PrDraftCallout
                      key={d.id}
                      draft={d}
                      onUpdate={onUpdatePrDraft}
                      onPost={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                    />
                  ))}
                  {isComposingLeft && composing && onSubmitCompose && onCancelCompose && (
                    <InlineCommentComposer
                      file={filePath}
                      target={composing}
                      onSubmit={(body) => onSubmitCompose(composing, body)}
                      onCancel={onCancelCompose}
                    />
                  )}
                </td>
                <td
                  data-side="RIGHT"
                  colSpan={3}
                  className="border-y border-neutral-200/70 px-3 py-1 align-top dark:border-neutral-800"
                >
                  {rightComments?.map((c) => (
                    <CommentCallout key={c.id} comment={c} />
                  ))}
                  {rightPrComments?.map((c) => (
                    <PrInlineCommentCallout key={c.id} comment={c} onOpenExternal={onOpenExternal} />
                  ))}
                  {rightDrafts?.map((d) => (
                    <PrDraftCallout
                      key={d.id}
                      draft={d}
                      onUpdate={onUpdatePrDraft}
                      onPost={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                    />
                  ))}
                  {!isSharedContext && isComposingRight && composing && onSubmitCompose && onCancelCompose && (
                    <InlineCommentComposer
                      file={filePath}
                      target={composing}
                      onSubmit={(body) => onSubmitCompose(composing, body)}
                      onCancel={onCancelCompose}
                    />
                  )}
                </td>
              </tr>
            )}
          </Fragment>
        )
      })}
    </>
  )
}

export interface FileDiffCardProps {
  file: string
  fileDiff: ParsedFileDiff | null
  visibleHunks: readonly DiffHunk[]
  hiddenHunkCount: number
  highlightedLines: ReadonlySet<DiffLine>
  comments: readonly ReviewGuideComment[]
  prDrafts?: readonly PrCommentDraft[]
  prInlineComments?: readonly PrInlineComment[]
  layout: DiffLayout
  defaultCollapsed?: boolean
  viewed: boolean
  onToggleViewed: () => void
  onAddPrComment?: (input: { path: string; line: number; side: PrCommentDraftSide; body: string }) => Promise<void> | void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  onGoToFile?: (location: PrDiffLocation) => void
  /** A requested jump from outside the diff; only the card that covers its path reacts. */
  navigationTarget?: DiffNavigationTarget | null
}

export function FileDiffCard({
  file,
  fileDiff,
  visibleHunks,
  hiddenHunkCount,
  highlightedLines,
  comments,
  prDrafts = [],
  prInlineComments = [],
  layout,
  defaultCollapsed = false,
  viewed,
  onToggleViewed,
  onAddPrComment,
  onUpdatePrDraft,
  onPostPrDraft,
  onOpenExternal,
  onGoToFile,
  navigationTarget
}: FileDiffCardProps) {
  const [collapsed, setCollapsed] = useState(defaultCollapsed)
  const [showAllHunks, setShowAllHunks] = useState(false)
  const [readyTick, setReadyTick] = useState(0)
  const [composing, setComposing] = useState<InlineDraftTarget | null>(null)
  const [navLine, setNavLine] = useState<DiffLineTarget | null>(null)
  const cardRef = useRef<HTMLElement>(null)
  const handledNavigation = useRef<number | null>(null)

  useEffect(() => {
    setCollapsed(defaultCollapsed)
    setShowAllHunks(false)
    setComposing(null)
  }, [file, defaultCollapsed])

  const coversNavigationTarget = useMemo(() => {
    if (!navigationTarget) return false
    return fileDiff
      ? matchesDiffFile(fileDiff, navigationTarget.path)
      : normalizeGuidePath(navigationTarget.path) === normalizeGuidePath(file)
  }, [navigationTarget, fileDiff, file])

  // A "Go to file" request expands this card (and every hunk, if the line is hidden) and marks the line.
  useEffect(() => {
    if (!navigationTarget || !coversNavigationTarget) {
      handledNavigation.current = navigationTarget?.requestId ?? null
      setNavLine(null)
      return
    }
    if (handledNavigation.current === navigationTarget.requestId) return
    handledNavigation.current = navigationTarget.requestId
    const target: DiffLineTarget = { line: navigationTarget.line, side: navigationTarget.side }
    setCollapsed(false)
    setNavLine(target)
    if (!hunksContainLine(visibleHunks, target)) setShowAllHunks(true)
  }, [navigationTarget, coversNavigationTarget, visibleHunks])

  // The target line is only in the DOM once the card is expanded, so scroll after that render lands.
  useEffect(() => {
    if (!navLine) return
    const side = navLine.side === 'LEFT' ? 'old' : 'new'
    const line = cardRef.current?.querySelector(`[data-diff-${side}-line="${navLine.line}"]`)
    const scroller = line instanceof HTMLElement ? line : cardRef.current
    scroller?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }, [navLine, collapsed, showAllHunks])

  useEffect(() => {
    const lang = detectLanguage(file)
    if (!lang || isLanguageReady(lang)) return
    let cancelled = false
    ensureLanguageLoaded(lang).then(() => {
      if (!cancelled) setReadyTick((n) => n + 1)
    }).catch(() => {})
    return () => {
      cancelled = true
    }
  }, [file])

  const displayedHunks = showAllHunks && fileDiff ? fileDiff.hunks : visibleHunks
  const { byLine, unanchored } = useMemo(
    () => anchorComments(displayedHunks, comments),
    [displayedHunks, comments]
  )
  const filePrDrafts = useMemo(
    () =>
      prDrafts.filter(
        (d) =>
          d.kind === 'inline' &&
          d.path &&
          d.status !== 'discarded' &&
          (fileDiff ? matchesDiffFile(fileDiff, d.path) : normalizeGuidePath(d.path) === normalizeGuidePath(file))
      ),
    [prDrafts, fileDiff, file]
  )
  const { byLine: draftsByLine, unanchored: unanchoredDrafts } = useMemo(
    () => anchorPrDrafts(displayedHunks, filePrDrafts),
    [displayedHunks, filePrDrafts]
  )
  const filePrInlineComments = useMemo(
    () =>
      prInlineComments.filter((c) =>
        c.path
          ? fileDiff
            ? matchesDiffFile(fileDiff, c.path)
            : normalizeGuidePath(c.path) === normalizeGuidePath(file)
          : false
      ),
    [prInlineComments, fileDiff, file]
  )
  const { byLine: prCommentsByLine, unanchored: unanchoredPrComments } = useMemo(
    () => anchorPrInlineComments(displayedHunks, filePrInlineComments),
    [displayedHunks, filePrInlineComments]
  )

  const handleSubmitCompose = onAddPrComment
    ? async (target: InlineDraftTarget, body: string) => {
        await onAddPrComment({ path: file, line: target.line, side: target.side, body })
        setComposing(null)
      }
    : undefined

  const statusMeta = fileDiff ? STATUS_META[fileDiff.status] : null
  const { dir, base } = splitDirAndBase(file)
  const warningCount = comments.filter((c) => c.severity === 'warning' || c.severity === 'error').length

  return (
    <section
      ref={cardRef}
      id={fileCardDomId(file)}
      className="overflow-hidden rounded-lg border border-neutral-200 bg-white shadow-2xs dark:border-neutral-800 dark:bg-neutral-900"
    >
      <header className="sticky top-0 z-10 flex flex-wrap items-center gap-2 border-b border-neutral-200 bg-neutral-100/95 px-3 py-2 backdrop-blur-xs dark:border-neutral-800 dark:bg-neutral-900/95">
        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          aria-label={collapsed ? `Expand ${file}` : `Collapse ${file}`}
          className="rounded px-1.5 py-0.5 text-xs text-neutral-500 hover:bg-neutral-200 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
        >
          {collapsed ? '▸' : '▾'}
        </button>

        {statusMeta && (
          <span
            title={statusMeta.title}
            className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-bold ${statusMeta.cls}`}
          >
            {statusMeta.label}
          </span>
        )}

        <div className="min-w-0 flex-1 truncate font-mono text-xs" title={file}>
          {dir && <span className="text-neutral-500 dark:text-neutral-400">{dir}</span>}
          <span className="font-semibold text-neutral-900 dark:text-neutral-100">{base}</span>
          {fileDiff?.status === 'renamed' && fileDiff.oldPath && fileDiff.oldPath !== fileDiff.newPath && (
            <span className="ml-2 text-[11px] text-neutral-500">← {fileDiff.oldPath}</span>
          )}
        </div>

        {fileDiff && !fileDiff.binary && (
          <span className="flex items-center gap-1.5 font-mono text-xs">
            <span className="text-emerald-600 dark:text-emerald-400">+{fileDiff.additions}</span>
            <span className="text-rose-600 dark:text-rose-400">-{fileDiff.deletions}</span>
          </span>
        )}

        {comments.length > 0 && (
          <span
            className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
              warningCount > 0
                ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                : 'bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300'
            }`}
          >
            {warningCount > 0 ? `⚠ ${warningCount}` : `💬 ${comments.length}`}
          </span>
        )}

        {hiddenHunkCount > 0 && (
          <button
            type="button"
            onClick={() => {
              setShowAllHunks((s) => !s)
              if (collapsed) setCollapsed(false)
            }}
            className="rounded border border-indigo-300 bg-indigo-50 px-2 py-0.5 text-xs font-medium text-indigo-700 hover:bg-indigo-100 dark:border-indigo-800 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60"
          >
            {showAllHunks ? 'Focus step hunks' : `Show ${hiddenHunkCount} other hunk${hiddenHunkCount === 1 ? '' : 's'}`}
          </button>
        )}

        {filePrDrafts.length > 0 && (
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300">
            PR: {filePrDrafts.length}
          </span>
        )}

        {filePrInlineComments.length > 0 && (
          <span className="rounded-full bg-indigo-100 px-2 py-0.5 text-[11px] font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
            Review: {filePrInlineComments.length}
          </span>
        )}

        <label className="ml-1 flex cursor-pointer select-none items-center gap-1.5 rounded border border-neutral-300 bg-white px-2 py-0.5 text-xs text-neutral-700 hover:bg-neutral-50 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-300">
          <input
            type="checkbox"
            checked={viewed}
            onChange={() => {
              const nextViewed = !viewed
              onToggleViewed()
              if (nextViewed) setCollapsed(true)
            }}
            className="accent-indigo-600"
          />
          Viewed
        </label>
      </header>

      {!collapsed && (
        <div>
          {(unanchored.length > 0 || unanchoredDrafts.length > 0 || unanchoredPrComments.length > 0) && (
            <div
              data-diff-anchor="file"
              data-file={file}
              className="border-b border-neutral-200 bg-neutral-50/80 px-4 py-2 dark:border-neutral-800 dark:bg-neutral-950/60"
            >
              {unanchored.map((c) => (
                <CommentCallout key={c.id} comment={c} />
              ))}
              {unanchoredPrComments.map((c) => (
                <PrInlineCommentCallout key={c.id} comment={c} onOpenExternal={onOpenExternal} />
              ))}
              {unanchoredDrafts.map((d) => (
                <PrDraftCallout
                  key={d.id}
                  draft={d}
                  onUpdate={onUpdatePrDraft}
                  onPost={onPostPrDraft}
                  onOpenExternal={onOpenExternal}
                  onGoToFile={onGoToFile}
                />
              ))}
            </div>
          )}

          {!fileDiff ? (
            <div className="px-4 py-4 text-xs text-neutral-500">
              No diff changes recorded for this file against base.
            </div>
          ) : fileDiff.binary ? (
            <div className="px-4 py-4 text-xs text-neutral-500">
              Binary file changed.
            </div>
          ) : displayedHunks.length === 0 ? (
            <div className="flex items-center justify-between px-4 py-4 text-xs text-neutral-500">
              <span>No hunks match this step’s line range in the current diff view.</span>
              {hiddenHunkCount > 0 && !showAllHunks && (
                <button
                  type="button"
                  onClick={() => setShowAllHunks(true)}
                  className="text-indigo-600 underline dark:text-indigo-400"
                >
                  Show all {hiddenHunkCount} hunk{hiddenHunkCount === 1 ? '' : 's'}
                </button>
              )}
            </div>
          ) : layout === 'unified' ? (
            <div className="overflow-x-auto">
              <table className="w-full border-collapse">
                <tbody>
                  {displayedHunks.map((hunk, i) => (
                    <UnifiedHunkSection
                      key={i}
                      filePath={file}
                      hunk={hunk}
                      highlightedLines={highlightedLines}
                      navLine={navLine}
                      commentsByLine={byLine}
                      draftsByLine={draftsByLine}
                      prCommentsByLine={prCommentsByLine}
                      composing={composing}
                      onStartCompose={onAddPrComment ? (t) => setComposing(t) : undefined}
                      onSubmitCompose={handleSubmitCompose}
                      onCancelCompose={() => setComposing(null)}
                      onUpdatePrDraft={onUpdatePrDraft}
                      onPostPrDraft={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                      readyTick={readyTick}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[780px] table-fixed border-collapse">
                <colgroup>
                  <col className="w-11" />
                  <col className="w-5" />
                  <col />
                  <col className="w-11" />
                  <col className="w-5" />
                  <col />
                </colgroup>
                <tbody>
                  {displayedHunks.map((hunk, i) => (
                    <SplitHunkSection
                      key={i}
                      filePath={file}
                      hunk={hunk}
                      highlightedLines={highlightedLines}
                      navLine={navLine}
                      commentsByLine={byLine}
                      draftsByLine={draftsByLine}
                      prCommentsByLine={prCommentsByLine}
                      composing={composing}
                      onStartCompose={onAddPrComment ? (t) => setComposing(t) : undefined}
                      onSubmitCompose={handleSubmitCompose}
                      onCancelCompose={() => setComposing(null)}
                      onUpdatePrDraft={onUpdatePrDraft}
                      onPostPrDraft={onPostPrDraft}
                      onOpenExternal={onOpenExternal}
                      onGoToFile={onGoToFile}
                      readyTick={readyTick}
                    />
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  )
}

export interface DiffViewerEntry {
  file: string
  fileDiff: ParsedFileDiff | null
  visibleHunks: readonly DiffHunk[]
  hiddenHunkCount: number
  highlightedLines: ReadonlySet<DiffLine>
  comments: readonly ReviewGuideComment[]
  defaultCollapsed?: boolean
}

const NO_HIGHLIGHTED_LINES: ReadonlySet<DiffLine> = new Set<DiffLine>()

function entryCoversFile(entry: DiffViewerEntry, filePath: string): boolean {
  return entry.fileDiff
    ? matchesDiffFile(entry.fileDiff, filePath)
    : normalizeGuidePath(entry.file) === normalizeGuidePath(filePath)
}

/**
 * PR comments can outlive the local diff (or point at a file this step didn't touch). Add a comment-only card for
 * those paths so their fallback area stays visible instead of the comment silently disappearing.
 */
function commentOnlyEntries(
  entries: readonly DiffViewerEntry[],
  prDrafts: readonly PrCommentDraft[],
  prInlineComments: readonly PrInlineComment[]
): DiffViewerEntry[] {
  const paths: string[] = []
  const addPath = (path: string | undefined) => {
    if (!path) return
    const normalized = normalizeGuidePath(path)
    if (!normalized) return
    if (entries.some((e) => entryCoversFile(e, path))) return
    if (paths.some((p) => normalizeGuidePath(p) === normalized)) return
    paths.push(path)
  }

  for (const comment of prInlineComments) addPath(comment.path)
  for (const draft of prDrafts) {
    if (draft.kind === 'inline' && draft.status !== 'discarded') addPath(draft.path)
  }

  return paths.map((file) => ({
    file,
    fileDiff: null,
    visibleHunks: [],
    hiddenHunkCount: 0,
    highlightedLines: NO_HIGHLIGHTED_LINES,
    comments: [],
    defaultCollapsed: false
  }))
}

export function DiffViewer({
  entries,
  layout,
  viewedFiles,
  onToggleViewed,
  prDrafts = [],
  prInlineComments = [],
  onAddPrComment,
  onUpdatePrDraft,
  onPostPrDraft,
  onOpenExternal,
  onGoToFile,
  navigationTarget = null
}: {
  entries: readonly DiffViewerEntry[]
  layout: DiffLayout
  viewedFiles: ReadonlySet<string>
  onToggleViewed: (file: string) => void
  prDrafts?: readonly PrCommentDraft[]
  prInlineComments?: readonly PrInlineComment[]
  onAddPrComment?: (input: { path: string; line: number; side: PrCommentDraftSide; body: string }) => Promise<void> | void
  onUpdatePrDraft?: (draftId: string, patch: { body?: string; status?: PrCommentDraftStatus }) => Promise<void> | void
  onPostPrDraft?: (draftId: string) => Promise<void> | void
  onOpenExternal?: (url: string) => void
  /** Jump from a PR draft callout to its file and line. */
  onGoToFile?: (location: PrDiffLocation) => void
  /** Reveals (and highlights) a requested file/line, for example from the Overview drafts panel. */
  navigationTarget?: DiffNavigationTarget | null
}) {
  const allEntries = useMemo(
    () => [...entries, ...commentOnlyEntries(entries, prDrafts, prInlineComments)],
    [entries, prDrafts, prInlineComments]
  )

  if (allEntries.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-neutral-300 bg-white/60 p-6 text-center text-sm text-neutral-500 dark:border-neutral-800 dark:bg-neutral-900/40">
        No changed files to display for this view.
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-4">
      {allEntries.map((entry) => (
        <FileDiffCard
          key={entry.file}
          file={entry.file}
          fileDiff={entry.fileDiff}
          visibleHunks={entry.visibleHunks}
          hiddenHunkCount={entry.hiddenHunkCount}
          highlightedLines={entry.highlightedLines}
          comments={entry.comments}
          prDrafts={prDrafts}
          prInlineComments={prInlineComments}
          layout={layout}
          defaultCollapsed={entry.defaultCollapsed}
          viewed={viewedFiles.has(entry.file)}
          onToggleViewed={() => onToggleViewed(entry.file)}
          onAddPrComment={onAddPrComment}
          onUpdatePrDraft={onUpdatePrDraft}
          onPostPrDraft={onPostPrDraft}
          onOpenExternal={onOpenExternal}
          onGoToFile={onGoToFile}
          navigationTarget={navigationTarget}
        />
      ))}
    </div>
  )
}
