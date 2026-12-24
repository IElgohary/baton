import { Fragment, type CSSProperties } from 'react'
import type { DiffLine, InlineSpan } from '../../../shared/review/diff'
import { mergeTokensAndSpans, type HighlightToken } from './highlight'

export function CodeLine({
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
