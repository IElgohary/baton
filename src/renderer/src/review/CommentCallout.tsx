import type { ReviewGuideComment, CommentSeverity } from '../../../shared/review/reviewGuide'
import { Markdown } from '../ui/Markdown'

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
