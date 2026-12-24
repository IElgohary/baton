import { Fragment, useMemo } from 'react'
import { targetForLine } from './comment-anchors'
import { CodeLine } from './CodeLine'
import { CommentCallout } from './CommentCallout'
import { buildUnifiedInlineSpans, tokenizeHunkLines } from './diff-render'
import type { HunkSectionProps } from './diff-types'
import { InlineCommentComposer } from './InlineCommentComposer'
import { PrDraftCallout } from './PrDraftCallout'
import { PrInlineCommentCallout } from './PrInlineCommentCallout'

export function UnifiedHunkSection({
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
}: HunkSectionProps) {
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
