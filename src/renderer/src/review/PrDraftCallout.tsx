import { useState } from 'react'
import type { PrCommentDraft, PrCommentDraftStatus } from '../../../shared/review/types'
import { Markdown } from '../ui/Markdown'
import { draftLocation, draftSide, type PrDiffLocation } from './prDiffLocation'

const DRAFT_STATUS_BADGE: Record<PrCommentDraftStatus, string> = {
  draft: 'bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-200',
  approved: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300',
  posted: 'bg-blue-100 text-blue-800 dark:bg-blue-900/60 dark:text-blue-300',
  discarded: 'bg-red-100 text-red-800 dark:bg-red-900/60 dark:text-red-300'
}

export function PrDraftCallout({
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
