import { useState } from 'react'
import type { PrCommentDraft, PrCommentDraftKind, PrCommentDraftSide, PrCommentDraftStatus } from '../../../shared/review/types'
import { call, type Act } from '../app/api'
import { PrReviewForm } from './PrReviewModal'
import { draftLocation, type PrDiffLocation } from './prDiffLocation'

interface Props {
  taskId: number
  prNumber?: number | null
  prUrl?: string | null
  drafts: PrCommentDraft[]
  act: Act
  /** Jump to an inline draft's file and line in the Changes diff. */
  onGoToFile?: (location: PrDiffLocation) => void
}

const STATUS_STYLES: Record<PrCommentDraftStatus, string> = {
  draft: 'bg-zinc-200 text-zinc-800 dark:bg-zinc-700 dark:text-zinc-200',
  approved: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300',
  posted: 'bg-blue-100 text-blue-800 dark:bg-blue-900/50 dark:text-blue-300',
  discarded: 'bg-red-100 text-red-800 dark:bg-red-900/50 dark:text-red-300'
}

export function PrCommentDraftsPanel({ taskId, prNumber, prUrl, drafts, act, onGoToFile }: Props) {
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editBody, setEditBody] = useState('')
  const [postingId, setPostingId] = useState<string | null>(null)
  const [postingAll, setPostingAll] = useState(false)
  const [showAdd, setShowAdd] = useState(false)
  const [addKind, setAddKind] = useState<PrCommentDraftKind>('general')
  const [addPath, setAddPath] = useState('')
  const [addLine, setAddLine] = useState('')
  const [addSide, setAddSide] = useState<PrCommentDraftSide>('RIGHT')
  const [addBody, setAddBody] = useState('')
  const [adding, setAdding] = useState(false)
  const [showFinalize, setShowFinalize] = useState(false)

  const hasApproved = drafts.some((d) => d.status === 'approved')

  const submitAdd = async (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = addBody.trim()
    if (!trimmed) return
    const lineNum = Number(addLine)
    if (addKind === 'inline' && (!addPath.trim() || !Number.isInteger(lineNum) || lineNum <= 0)) return
    setAdding(true)
    try {
      const saved = await act(
        call('addPrCommentDraft', taskId, {
          kind: addKind,
          ...(addKind === 'inline' ? { path: addPath.trim(), line: lineNum, side: addSide } : {}),
          body: trimmed,
          status: 'approved'
        })
      )
      if (saved) {
        setAddBody('')
        setAddPath('')
        setAddLine('')
        setShowAdd(false)
      }
    } finally {
      setAdding(false)
    }
  }

  const postOne = async (draftId: string) => {
    setPostingId(draftId)
    try {
      await act(call('postPrComment', taskId, draftId))
    } finally {
      setPostingId(null)
    }
  }

  const postAll = async () => {
    setPostingAll(true)
    try {
      await act(call('postAllPrComments', taskId))
    } finally {
      setPostingAll(false)
    }
  }

  const startEdit = (draft: PrCommentDraft) => {
    setEditingId(draft.id)
    setEditBody(draft.body)
  }

  const cancelEdit = () => {
    setEditingId(null)
    setEditBody('')
  }

  const saveEdit = async (draftId: string) => {
    const trimmed = editBody.trim()
    if (!trimmed) return
    await act(call('updatePrCommentDraft', taskId, draftId, { body: trimmed }))
    setEditingId(null)
    setEditBody('')
  }

  const setStatus = (draftId: string, status: PrCommentDraftStatus) => {
    void act(call('updatePrCommentDraft', taskId, draftId, { status }))
  }

  return (
    <div
      data-pr-comment-drafts-panel=""
      className="rounded-lg border border-zinc-200 bg-zinc-50 p-3 dark:border-zinc-700 dark:bg-zinc-800/50"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-xs font-semibold uppercase tracking-wide text-zinc-600 dark:text-zinc-300">
          PR Comment Drafts ({drafts.length})
        </h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {prNumber != null && (
            <>
              <button
                type="button"
                onClick={() => setShowAdd((v) => !v)}
                className="rounded border border-zinc-300 bg-white px-2 py-0.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-100 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                + Add comment
              </button>
              <button
                type="button"
                onClick={() => setShowFinalize((v) => !v)}
                className="rounded bg-indigo-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-indigo-700"
              >
                {showFinalize ? 'Hide review' : 'Finalize review'}
              </button>
            </>
          )}
          {hasApproved && (
            <button
              type="button"
              onClick={() => void postAll()}
              disabled={postingAll || postingId !== null}
              className="rounded bg-blue-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-blue-700 disabled:opacity-50"
            >
              {postingAll ? 'Posting…' : 'Post all approved'}
            </button>
          )}
        </div>
      </div>

      {showAdd && prNumber != null && (
        <form
          onSubmit={(e) => void submitAdd(e)}
          className="mb-3 space-y-2 rounded border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
        >
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={addKind}
              onChange={(e) => setAddKind(e.target.value as PrCommentDraftKind)}
              className="rounded border border-zinc-300 bg-transparent px-1.5 py-0.5 text-xs dark:border-zinc-600"
            >
              <option value="general">General PR comment</option>
              <option value="inline">Inline diff comment</option>
            </select>
            {addKind === 'inline' && (
              <>
                <input
                  type="text"
                  value={addPath}
                  onChange={(e) => setAddPath(e.target.value)}
                  placeholder="path/to/file.ts"
                  className="min-w-0 flex-1 rounded border border-zinc-300 bg-transparent px-2 py-0.5 font-mono text-xs dark:border-zinc-600"
                />
                <input
                  type="number"
                  min={1}
                  value={addLine}
                  onChange={(e) => setAddLine(e.target.value)}
                  placeholder="Line"
                  className="w-20 rounded border border-zinc-300 bg-transparent px-2 py-0.5 font-mono text-xs dark:border-zinc-600"
                />
                <select
                  value={addSide}
                  onChange={(e) => setAddSide(e.target.value as PrCommentDraftSide)}
                  className="rounded border border-zinc-300 bg-transparent px-1.5 py-0.5 text-xs dark:border-zinc-600"
                >
                  <option value="RIGHT">RIGHT</option>
                  <option value="LEFT">LEFT</option>
                </select>
              </>
            )}
          </div>
          <textarea
            rows={3}
            value={addBody}
            onChange={(e) => setAddBody(e.target.value)}
            placeholder="Write a PR comment…"
            className="w-full rounded border border-zinc-300 bg-white p-1.5 text-xs text-zinc-900 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100"
          />
          <div className="flex justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setShowAdd(false)}
              className="rounded border border-zinc-300 px-2 py-0.5 text-[11px] text-zinc-700 dark:border-zinc-600 dark:text-zinc-300"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={
                adding ||
                !addBody.trim() ||
                (addKind === 'inline' && (!addPath.trim() || !Number.isInteger(Number(addLine)) || Number(addLine) <= 0))
              }
              className="rounded bg-emerald-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {adding ? 'Saving…' : 'Save comment'}
            </button>
          </div>
        </form>
      )}

      {showFinalize && prNumber != null && (
        <div className="mb-3 rounded border border-indigo-200 bg-white p-3 dark:border-indigo-900/70 dark:bg-zinc-900">
          <PrReviewForm
            taskId={taskId}
            prUrl={prUrl}
            drafts={drafts}
            act={act}
            onClose={() => setShowFinalize(false)}
          />
        </div>
      )}

      {drafts.length === 0 ? (
        <p className="text-xs text-zinc-500 dark:text-zinc-400">
          No comment drafts yet. Add one above or in the Review Guide diff, or ask the agent to draft PR comments.
        </p>
      ) : (
        <div className="space-y-2">
          {drafts.map((draft) => {
            const isEditing = editingId === draft.id
            const canApprove = draft.status === 'draft'
            const canDiscard = draft.status === 'draft' || draft.status === 'approved'
            const isPosted = draft.status === 'posted'
            const location = draftLocation(draft)

            return (
              <div
                key={draft.id}
                className="rounded border border-zinc-200 bg-white p-2.5 text-xs dark:border-zinc-700 dark:bg-zinc-900"
              >
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-zinc-100 px-1.5 py-0.5 font-mono text-[11px] text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300">
                      {draft.kind}
                    </span>
                    {draft.kind === 'inline' && draft.path && (
                      <span className="font-mono text-[11px] text-zinc-600 dark:text-zinc-400">
                        {draft.path}:{draft.line}
                        {draft.side ? ` (${draft.side})` : ''}
                      </span>
                    )}
                    <span className={`rounded px-1.5 py-0.5 text-[11px] font-medium ${STATUS_STYLES[draft.status]}`}>
                      {draft.status}
                    </span>
                    {onGoToFile && location && (
                      <button
                        type="button"
                        data-go-to-file=""
                        onClick={() => onGoToFile(location)}
                        className="rounded border border-zinc-300 px-2 py-0.5 text-[11px] text-zinc-700 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      >
                        Go to file
                      </button>
                    )}
                  </div>

                  {!isPosted && !isEditing && (
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => startEdit(draft)}
                        className="rounded border border-zinc-300 px-2 py-0.5 text-[11px] text-zinc-700 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      >
                        Edit
                      </button>
                      {canApprove && (
                        <button
                          type="button"
                          onClick={() => setStatus(draft.id, 'approved')}
                          className="rounded bg-emerald-600 px-2 py-0.5 text-[11px] text-white hover:bg-emerald-700"
                        >
                          Approve
                        </button>
                      )}
                      {draft.status === 'approved' && (
                        <button
                          type="button"
                          onClick={() => void postOne(draft.id)}
                          disabled={postingAll || postingId === draft.id}
                          className="rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white hover:bg-blue-700 disabled:opacity-50"
                        >
                          {postingId === draft.id ? 'Posting…' : 'Post'}
                        </button>
                      )}
                      {canDiscard && (
                        <button
                          type="button"
                          onClick={() => setStatus(draft.id, 'discarded')}
                          className="rounded bg-red-600 px-2 py-0.5 text-[11px] text-white hover:bg-red-700"
                        >
                          Discard
                        </button>
                      )}
                    </div>
                  )}
                  {isPosted && draft.url && (
                    <button
                      type="button"
                      onClick={() => void act(call('openExternal', draft.url!))}
                      className="rounded border border-blue-300 px-2 py-0.5 text-[11px] text-blue-700 hover:bg-blue-50 dark:border-blue-700 dark:text-blue-300 dark:hover:bg-blue-950"
                    >
                      View on GitHub
                    </button>
                  )}
                </div>

                {draft.error && (
                  <p className="mb-1.5 rounded bg-red-50 px-2 py-1 text-[11px] text-red-700 dark:bg-red-950/50 dark:text-red-300">
                    {draft.error}
                  </p>
                )}

                {isEditing ? (
                  <div className="space-y-1.5">
                    <textarea
                      value={editBody}
                      onChange={(e) => setEditBody(e.target.value)}
                      rows={3}
                      className="w-full rounded border border-zinc-300 bg-white p-1.5 text-xs text-zinc-900 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100"
                    />
                    <div className="flex justify-end gap-1.5">
                      <button
                        type="button"
                        onClick={cancelEdit}
                        className="rounded border border-zinc-300 px-2 py-0.5 text-[11px] text-zinc-700 hover:bg-zinc-100 dark:border-zinc-600 dark:text-zinc-300 dark:hover:bg-zinc-800"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        onClick={() => void saveEdit(draft.id)}
                        disabled={!editBody.trim()}
                        className="rounded bg-blue-600 px-2 py-0.5 text-[11px] text-white hover:bg-blue-700 disabled:opacity-50"
                      >
                        Save
                      </button>
                    </div>
                  </div>
                ) : (
                  <p className="whitespace-pre-wrap text-zinc-800 dark:text-zinc-200">{draft.body}</p>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
