import { useEffect, useMemo, useRef, useState } from 'react'
import type { Column } from '../../../shared/board/types'
import type { Artifact } from '../../../shared/execution/types'
import { countComments, parseReviewGuide } from '../../../shared/review/reviewGuide'
import { Markdown } from '../ui/Markdown'

export function ArtifactView({
  artifact,
  column,
  focused = false,
  focusNonce = 0,
  onOpenReviewGuide,
  openFile
}: {
  artifact: Artifact
  column?: Column
  focused?: boolean
  focusNonce?: number
  onOpenReviewGuide?: (artifactName: string) => void
  /** Opens a local file linked in the artifact (e.g. a test report). */
  openFile?: (path: string) => void
}) {
  const html = /\.html?$/i.test(artifact.name)
  const markdown = /\.(md|markdown)$/i.test(artifact.name)
  const guide = useMemo(() => (html ? null : parseReviewGuide(artifact.content)), [html, artifact.content])
  const [raw, setRaw] = useState(false)
  const [shown, setShown] = useState(focused)
  const boxRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (focused) {
      setShown(true)
      boxRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [focused, focusNonce])
  const guideStats = useMemo(
    () => (guide ? countComments(guide.steps.flatMap((s) => s.comments)) : null),
    [guide]
  )
  return (
    <details ref={boxRef} open={shown} onToggle={(e) => setShown(e.currentTarget.open)}
      className={`mb-2 overflow-hidden rounded-md border ${focused ? 'border-indigo-400 ring-1 ring-indigo-400/50 dark:border-indigo-600' : 'border-neutral-200 dark:border-neutral-800'}`}>
      <summary className="cursor-pointer px-3 py-2 text-sm">
        📎 <b>{artifact.name}</b>
        {guide && guideStats && (
          <span className="ml-2 rounded bg-indigo-100 px-1.5 py-0.5 text-[11px] font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
            {guide.steps.length} step{guide.steps.length === 1 ? '' : 's'} · {guideStats.total} comment{guideStats.total === 1 ? '' : 's'}
          </span>
        )}
        <span className="ml-2 text-xs text-neutral-500">{column?.name ?? ''} · {artifact.updated_at} UTC</span>
        {guide && onOpenReviewGuide && (
          <button
            type="button"
            className="ml-3 text-xs font-medium text-indigo-600 underline dark:text-indigo-400"
            onClick={(e) => {
              e.preventDefault()
              onOpenReviewGuide(artifact.name)
            }}
          >
            Open in Review Viewer
          </button>
        )}
        <button className="ml-3 text-xs underline" onClick={(e) => { e.preventDefault(); navigator.clipboard.writeText(artifact.content) }}>Copy</button>
        {(markdown || guide) && (
          <button className="ml-3 text-xs underline" onClick={(e) => { e.preventDefault(); setRaw((r) => !r) }}>
            {raw ? 'Preview' : 'Raw'}
          </button>
        )}
      </summary>
      {html
        ? <iframe sandbox="" srcDoc={artifact.content} className="h-96 w-full border-t border-neutral-200 bg-white dark:border-neutral-800" />
        : guide && !raw
          ? (
            <div className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-900 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100">
              {guide.summary && <Markdown text={guide.summary} className="mb-2 text-xs" />}
              {guide.steps.length > 0 && (
                <ol className="list-decimal space-y-1 pl-5 text-xs">
                  {guide.steps.map((s) => (
                    <li key={s.id}>
                      <span className="font-medium">{s.title}</span>
                      {s.files.length > 0 && <span className="ml-1.5 text-neutral-500">({s.files.length} file{s.files.length === 1 ? '' : 's'})</span>}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )
          : markdown && !raw
            ? <div className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-900 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100"><Markdown text={artifact.content} openFile={openFile} /></div>
            : <pre className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-xs whitespace-pre-wrap dark:border-neutral-800 dark:bg-neutral-950">{artifact.content}</pre>}
    </details>
  )
}
