import { useState } from 'react'
import type { PrCommentDraft, PrReviewEvent, SubmitPrReviewResult } from '../../../shared/review/types'
import { call, type Act } from '../app/api'
import { Modal } from '../ui/Modal'

const EVENTS: { value: PrReviewEvent; label: string; hint: string; buttonClass: string }[] = [
  {
    value: 'COMMENT',
    label: 'Comment',
    hint: 'Submit general feedback without explicit approval.',
    buttonClass: 'bg-blue-600 text-white hover:bg-blue-700'
  },
  {
    value: 'APPROVE',
    label: 'Approve',
    hint: 'Submit feedback and approve merging these changes.',
    buttonClass: 'bg-emerald-600 text-white hover:bg-emerald-700'
  },
  {
    value: 'REQUEST_CHANGES',
    label: 'Request changes',
    hint: 'Submit feedback that must be addressed before merging.',
    buttonClass: 'bg-rose-600 text-white hover:bg-rose-700'
  }
]

interface FormProps {
  taskId: number
  prUrl?: string | null
  drafts: readonly PrCommentDraft[]
  act: Act
  onClose: () => void
}

export function PrReviewForm({ taskId, prUrl, drafts, act, onClose }: FormProps) {
  const [event, setEvent] = useState<PrReviewEvent>('COMMENT')
  const [body, setBody] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<SubmitPrReviewResult | null>(null)

  const approvedInline = drafts.filter((d) => d.status === 'approved' && d.kind === 'inline' && d.path && d.line != null)
  const unapprovedInline = drafts.filter((d) => d.status === 'draft' && d.kind === 'inline')
  const selectedMeta = EVENTS.find((e) => e.value === event)!

  const needsBody = (event === 'REQUEST_CHANGES' || event === 'COMMENT') && approvedInline.length === 0
  const canSubmit = !submitting && (!needsBody || body.trim().length > 0)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!canSubmit) return
    setSubmitting(true)
    setError(null)
    try {
      const res = await call('submitPrReview', taskId, { event, body: body.trim() })
      setResult(res)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  if (result) {
    return (
      <div className="space-y-4 text-sm">
        <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3 text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-200">
          <div className="font-semibold">Review submitted to GitHub</div>
          <p className="mt-1 text-xs">
            Submitted as <span className="font-mono font-medium">{event}</span>
            {result.postedCount > 0 ? ` with ${result.postedCount} inline comment${result.postedCount === 1 ? '' : 's'}` : ''}.
          </p>
        </div>
        <div className="flex justify-end gap-2">
          {(result.url || prUrl) && (
            <button
              type="button"
              className="btn"
              onClick={() => void act(call('openExternal', result.url || prUrl!))}
            >
              View on GitHub
            </button>
          )}
          <button type="button" className="btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    )
  }

  return (
    <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
      <div className="space-y-2">
        <span className="label">Review decision</span>
        <div className="grid gap-2">
          {EVENTS.map((opt) => (
            <label
              key={opt.value}
              className={`flex cursor-pointer items-start gap-2.5 rounded-md border p-2.5 text-xs transition-colors ${
                event === opt.value
                  ? 'border-indigo-500 bg-indigo-50/70 dark:border-indigo-500 dark:bg-indigo-950/35'
                  : 'border-neutral-200 hover:bg-neutral-50 dark:border-neutral-800 dark:hover:bg-neutral-900/60'
              }`}
            >
              <input
                type="radio"
                name="review-event"
                value={opt.value}
                checked={event === opt.value}
                onChange={() => setEvent(opt.value)}
                className="mt-0.5 accent-indigo-600"
              />
              <div>
                <div className="font-semibold text-neutral-900 dark:text-neutral-100">{opt.label}</div>
                <div className="text-neutral-500 dark:text-neutral-400">{opt.hint}</div>
              </div>
            </label>
          ))}
        </div>
      </div>

      <div>
        <label className="label">
          Review summary {needsBody ? '(required when no inline comments are attached)' : '(optional)'}
          <textarea
            rows={4}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={
              event === 'APPROVE'
                ? 'Leave an optional note…'
                : event === 'REQUEST_CHANGES'
                  ? 'Describe what changes are requested…'
                  : 'Leave a review comment…'
            }
            className="input mt-1 w-full"
          />
        </label>
      </div>

      {approvedInline.length > 0 && (
        <div className="rounded-md border border-indigo-200 bg-indigo-50/60 px-3 py-2 text-xs text-indigo-950 dark:border-indigo-900/70 dark:bg-indigo-950/35 dark:text-indigo-200">
          Includes <span className="font-semibold">{approvedInline.length}</span> approved inline comment
          {approvedInline.length === 1 ? '' : 's'} (submitted together in this review).
        </div>
      )}

      {unapprovedInline.length > 0 && (
        <div className="rounded-md border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          {unapprovedInline.length} unapproved inline draft{unapprovedInline.length === 1 ? '' : 's'} will not be included unless approved first.
        </div>
      )}

      {error && (
        <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs whitespace-pre-wrap text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-200">
          {error}
        </div>
      )}

      <div className="flex justify-end gap-2">
        <button type="button" className="btn" onClick={onClose} disabled={submitting}>
          Cancel
        </button>
        <button
          type="submit"
          disabled={!canSubmit}
          className={`rounded-md px-3 py-1.5 text-sm font-medium disabled:opacity-50 ${selectedMeta.buttonClass}`}
        >
          {submitting ? 'Submitting…' : `Submit ${selectedMeta.label}`}
        </button>
      </div>
    </form>
  )
}

interface ModalProps extends FormProps {
  prNumber: number
}

export function PrReviewModal({ taskId, prNumber, prUrl, drafts, act, onClose }: ModalProps) {
  return (
    <Modal title={`Finalize Review — PR #${prNumber}`} onClose={onClose}>
      <PrReviewForm taskId={taskId} prUrl={prUrl} drafts={drafts} act={act} onClose={onClose} />
    </Modal>
  )
}
