/** The composer for a general PR comment: saved as an approved draft, posted later with the rest of the review. */
export function GeneralCommentComposer({
  prNumber,
  body,
  saving,
  onBodyChange,
  onCancel,
  onSave
}: {
  prNumber: number
  body: string
  saving: boolean
  onBodyChange: (body: string) => void
  onCancel: () => void
  onSave: () => Promise<void>
}) {
  return (
                  <section className="rounded-lg border border-emerald-200 bg-white p-4 shadow-2xs dark:border-emerald-900/70 dark:bg-neutral-900">
                    <div className="mb-2 flex items-center justify-between text-xs">
                      <span className="font-semibold text-neutral-900 dark:text-neutral-100">
                        Add General Comment on PR #{prNumber}
                      </span>
                      <span className="text-neutral-500">
                        Saved as an approved PR draft (post individually or via Post all in card)
                      </span>
                    </div>
                    <textarea
                      rows={3}
                      value={body}
                      onChange={(e) => onBodyChange(e.target.value)}
                      placeholder="Write a general comment for the PR…"
                      className="input w-full text-xs"
                    />
                    <div className="mt-2 flex justify-end gap-2">
                      <button
                        type="button"
                        className="btn px-2.5 py-1 text-xs"
                        onClick={onCancel}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn-primary px-3 py-1 text-xs"
                        disabled={saving || !body.trim()}
                        onClick={() => void onSave()}
                      >
                        {saving ? 'Adding…' : 'Save PR comment'}
                      </button>
                    </div>
                  </section>
  )
}
