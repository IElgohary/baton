import { useState } from 'react'
import { parseUnifiedDiff, type DiffLine } from '../../shared/review/diff'

function formatDiffLine(line: DiffLine): string {
  const prefix = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' '
  return `${prefix}${line.content}`
}

export function DiffView({ diff, maxHeight = 'max-h-96' }: { diff: string; maxHeight?: string }) {
  const files = parseUnifiedDiff(diff)
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})

  const color = (l: string) =>
    l.startsWith('+++') || l.startsWith('---')
      ? 'text-neutral-500'
      : l.startsWith('+')
        ? 'bg-green-50/60 text-green-800 dark:bg-green-950/40 dark:text-green-300'
        : l.startsWith('-')
          ? 'bg-red-50/60 text-red-800 dark:bg-red-950/40 dark:text-red-300'
          : l.startsWith('@@')
            ? 'bg-blue-50/60 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300'
            : ''

  if (files.length === 0) {
    return (
      <pre className={`mt-2 ${maxHeight} overflow-auto rounded bg-neutral-50 p-2 text-xs dark:bg-neutral-950`}>
        {diff.split('\n').map((l, i) => (
          <div key={i} className={color(l)}>
            {l || ' '}
          </div>
        ))}
      </pre>
    )
  }

  return (
    <div className={`mt-2 ${maxHeight} space-y-2 overflow-auto`}>
      {files.map((f) => {
        const isCollapsed = Boolean(collapsed[f.path])
        return (
          <div key={f.path} className="overflow-hidden rounded border border-neutral-200 dark:border-neutral-800">
            <button
              type="button"
              onClick={() => setCollapsed((prev) => ({ ...prev, [f.path]: !prev[f.path] }))}
              className="flex w-full items-center justify-between bg-neutral-100 px-2.5 py-1.5 text-left font-mono text-xs font-medium text-neutral-800 hover:bg-neutral-200/70 dark:bg-neutral-900 dark:text-neutral-200 dark:hover:bg-neutral-800"
            >
              <span className="truncate">{f.path}</span>
              <span className="ml-2 shrink-0 text-[10px] text-neutral-500">{isCollapsed ? 'Show' : 'Hide'}</span>
            </button>
            {!isCollapsed && (
              <pre className="overflow-x-auto bg-neutral-50 p-2 font-mono text-xs dark:bg-neutral-950">
                {f.hunks.length > 0
                  ? f.hunks.map((h, hi) => (
                      <div key={hi} className={hi > 0 ? 'mt-2' : ''}>
                        <div className={color(h.header)}>{h.header}</div>
                        {h.lines.map((l, li) => {
                          const text = formatDiffLine(l)
                          return (
                            <div key={li} className={color(text)}>
                              {text || ' '}
                            </div>
                          )
                        })}
                      </div>
                    ))
                  : (
                      <div className="text-neutral-500">{f.binary ? 'Binary file' : `(${f.status})`}</div>
                    )}
              </pre>
            )}
          </div>
        )
      })}
    </div>
  )
}
