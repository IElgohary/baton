import { useState } from 'react'
import type { InlineDraftTarget } from './diff-types'

export function InlineCommentComposer({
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
