import { countComments, findReviewGuideArtifacts } from '../../../shared/review/reviewGuide'
import { Pill } from '../ui/Pill'

export function GuideBanner({
  guide,
  onOpen,
  onGenerate,
  generating = false,
  error = null
}: {
  guide: NonNullable<ReturnType<typeof findReviewGuideArtifacts>[number]>
  onOpen?: (artifactName: string) => void
  onGenerate?: () => void
  generating?: boolean
  error?: string | null
}) {
  const stats = countComments(guide.guide.steps.flatMap((s) => s.comments))
  const steps = guide.guide.steps.length
  return (
    <div className="flex flex-col gap-2 rounded-md border border-indigo-200 bg-indigo-50/70 p-3 dark:border-indigo-900/80 dark:bg-indigo-950/35">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            <span>Review Guide</span>
            <Pill tone="neutral" label={`${steps} step${steps === 1 ? '' : 's'}`} />
            {stats.errors > 0 && <Pill tone="danger" label={`✕ ${stats.errors} issue${stats.errors === 1 ? '' : 's'}`} />}
            {stats.warnings > 0 && <Pill tone="attention" label={`⚠ ${stats.warnings} warning${stats.warnings === 1 ? '' : 's'}`} />}
            {stats.infos > 0 && <span className="text-xs font-normal text-neutral-500">{stats.infos} note{stats.infos === 1 ? '' : 's'}</span>}
          </div>
          <div className="mt-0.5 truncate text-xs text-neutral-500">{guide.artifact.name}: a step-by-step walkthrough with inline comments</div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onGenerate && (
            <button type="button" className="btn" disabled={generating} onClick={onGenerate}>
              {generating ? 'Generating…' : 'Regenerate'}
            </button>
          )}
          {onOpen && <button type="button" className="btn-primary" onClick={() => onOpen(guide.artifact.name)}>Open Review Guide</button>}
        </div>
      </div>
      {error && <div className="rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{error}</div>}
    </div>
  )
}

export function GenerateGuideBanner({
  prNumber,
  generating,
  error,
  onGenerate
}: {
  prNumber: number
  generating: boolean
  error: string | null
  onGenerate: () => void
}) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-neutral-200 bg-neutral-50/80 p-3 dark:border-neutral-800 dark:bg-neutral-900/60">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">Review Guide</div>
          <div className="mt-0.5 text-xs text-neutral-500">Generate a step-by-step walkthrough with inline comments for PR #{prNumber}.</div>
        </div>
        <button type="button" className="btn-primary shrink-0" disabled={generating} onClick={onGenerate}>
          {generating ? 'Generating…' : 'Generate review guide'}
        </button>
      </div>
      {error && <div className="rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{error}</div>}
    </div>
  )
}
