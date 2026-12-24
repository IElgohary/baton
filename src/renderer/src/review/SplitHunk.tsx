import { Fragment, useMemo } from 'react'
import { toSplitRows } from '../../../shared/review/diff'
import { draftSide } from './prDiffLocation'
import { prInlineCommentSide, targetForLine } from './comment-anchors'
import { CodeLine } from './CodeLine'
import { CommentCallout } from './CommentCallout'
import { tokenizeHunkLines } from './diff-render'
import type { HunkSectionProps } from './diff-types'
import { InlineCommentComposer } from './InlineCommentComposer'
import { PrDraftCallout } from './PrDraftCallout'
import { PrInlineCommentCallout } from './PrInlineCommentCallout'

export function SplitHunkSection({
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
