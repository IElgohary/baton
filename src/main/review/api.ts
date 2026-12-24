import { isEffort } from '../../shared/harnesses/effort'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { normalizeGuidePath } from '../../shared/review/reviewGuide'
import type { AddPrCommentInput, PrCommentDraft, PrCommentDraftStatus, SubmitPrReviewInput } from '../../shared/review/types'
import type { BoardRepository } from '../board'
import type { Git } from '../platform/git'
import { bool, id, oneOf, opt, patch, shape, str, type Check } from '../platform/ipc-checks'
import type { Prs } from './prs'
import type { ReviewGuideOptions, ReviewGuides } from './reviewGuide'
import type { ReviewRepository } from './repository'

export interface ReviewApiDeps {
  db: Pick<BoardRepository, 'getBoard' | 'getTask'> & Pick<ReviewRepository, 'setPrCommentDrafts' | 'updatePrCommentDraft'>
  prs: Prs
  reviewGuides?: ReviewGuides
  git: Git
}

/** Pull requests of a board, their review guides, the comment drafts a reviewer writes, and a card's diff. */
export function createReviewApi(d: ReviewApiDeps) {
  return {
    listPrs: (boardId: number, opts?: { includeClosed?: boolean }) =>
      d.prs.list(d.db.getBoard(boardId).board.repo_path, opts),
    getPrContext: (boardId: number, number: number) => d.prs.getPrContext(boardId, number),
    getPrDetails: (taskId: number) => d.prs.getPrDetails(taskId),
    startReviewGuide: (boardId: number, number: number, opts: ReviewGuideOptions) => {
      if (!d.reviewGuides) throw new Error('Review guides are not configured')
      return d.reviewGuides.start(boardId, number, opts)
    },
    addPrCommentDraft(taskId: number, input: AddPrCommentInput): PrCommentDraft {
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      if (task.pr_number == null) throw new Error(`Task ${taskId} is not linked to a PR`)
      const body = input.body.trim()
      if (!body) throw new Error('PR comment body cannot be empty')
      if (input.kind !== 'general' && input.kind !== 'inline') {
        throw new Error(`Invalid PR comment kind "${String(input.kind)}"`)
      }
      let path: string | undefined
      let line: number | undefined
      let side: 'LEFT' | 'RIGHT' | undefined
      if (input.kind === 'inline') {
        path = typeof input.path === 'string' ? normalizeGuidePath(input.path) : ''
        line = typeof input.line === 'number' && Number.isInteger(input.line) && input.line > 0 ? input.line : undefined
        if (!path || line === undefined) throw new Error('Inline PR comment requires path and positive line number')
        side = input.side === 'LEFT' ? 'LEFT' : 'RIGHT'
      }
      const status = input.status === 'draft' ? 'draft' : 'approved'
      const draft: PrCommentDraft = {
        id: randomUUID(),
        kind: input.kind,
        ...(path !== undefined ? { path } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(side !== undefined ? { side } : {}),
        body,
        status
      }
      const next = [...(task.pr_comment_drafts ?? []), draft]
      d.db.setPrCommentDrafts(taskId, next)
      return draft
    },
    updatePrCommentDraft(
      taskId: number,
      draftId: string,
      patch: { body?: string; status?: PrCommentDraftStatus }
    ) {
      return d.db.updatePrCommentDraft(taskId, draftId, patch)
    },
    async postPrComment(taskId: number, draftId: string): Promise<void> {
      if (!d.prs) throw new Error('PRs not configured')
      await d.prs.postTaskComment(taskId, draftId)
    },
    async postAllPrComments(taskId: number): Promise<void> {
      if (!d.prs) throw new Error('PRs not configured')
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      const approved = (task.pr_comment_drafts ?? []).filter((draft) => draft.status === 'approved')
      for (const draft of approved) {
        await d.prs.postTaskComment(taskId, draft.id)
      }
    },
    async submitPrReview(taskId: number, input: SubmitPrReviewInput) {
      if (!d.prs) throw new Error('PRs not configured')
      return d.prs.submitTaskReview(taskId, input)
    },
    /** The task's changes: GitHub's PR diff for PR cards, otherwise the worktree vs the board's base branch. */
    async getChanges(id: number, ignoreWhitespace = false): Promise<string> {
      const opts = { ignoreWhitespace, maxChars: Infinity }
      const t = d.db.getTask(id)
      const { board } = d.db.getBoard(t.board_id)
      if (t.pr_number != null) return d.prs.getPrDiff(board.repo_path, t.pr_number, opts.maxChars)
      let diff: string
      const from = t.epic_base_sha ?? t.merge_base
      if (t.worktree_path && existsSync(t.worktree_path)) {
        // The card's recorded baseline is the worktree as prepared for it (base plus blocker context). Diffing from a
        // recomputed merge-base would let blocker branches or newer base commits leak into the card's own Changes.
        diff = await d.git.diff(t.worktree_path, board.base_branch, from ? { ...opts, from } : opts)
      } else if (!t.branch) {
        return '(no branch yet)'
      } else {
        // Once the branch is merged, base...branch is empty: diff from the recorded baseline instead (legacy cards without
        // one keep the old moving-merge-base fallback).
        diff = from
          ? await d.git.diffRange(board.repo_path, from, t.branch, opts)
          : await d.git.diffBranch(board.repo_path, board.base_branch, t.branch, opts)
      }
      return diff
    }
  }
}

export type ReviewApi = ReturnType<typeof createReviewApi>

export const reviewArgs: { [K in keyof ReviewApi]: Check[] } = {
  listPrs: [id, opt(patch({ includeClosed: bool }))],
  getPrContext: [id, id],
  getPrDetails: [id],
  startReviewGuide: [id, id, shape({ harness: str, model: str, effort: opt(isEffort) })],
  addPrCommentDraft: [
    id,
    (v) =>
      patch({ kind: oneOf('general', 'inline'), path: str, line: id, side: oneOf('LEFT', 'RIGHT'), body: str, status: oneOf('draft', 'approved') })(v) &&
      typeof (v as Record<string, unknown>).kind === 'string' &&
      typeof (v as Record<string, unknown>).body === 'string'
  ],
  updatePrCommentDraft: [id, str, patch({ body: str, status: oneOf('draft', 'approved', 'posted', 'discarded') })],
  postPrComment: [id, str],
  postAllPrComments: [id],
  submitPrReview: [
    id,
    (v) =>
      patch({ event: oneOf('APPROVE', 'REQUEST_CHANGES', 'COMMENT'), body: str })(v) &&
      typeof (v as Record<string, unknown>).event === 'string'
  ],
  getChanges: [id, opt(bool)]
}
