export type PrCommentDraftKind = 'general' | 'inline'

export type PrCommentDraftSide = 'LEFT' | 'RIGHT'

export type PrCommentDraftStatus = 'draft' | 'approved' | 'posted' | 'discarded'

export interface PrCommentDraft {
  id: string
  kind: PrCommentDraftKind
  path?: string
  line?: number
  side?: PrCommentDraftSide
  body: string
  status: PrCommentDraftStatus
  url?: string
  error?: string
}

export type PrReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'

export interface AddPrCommentInput {
  kind: PrCommentDraftKind
  path?: string
  line?: number
  side?: PrCommentDraftSide
  body: string
  status?: 'draft' | 'approved'
}

export interface SubmitPrReviewInput {
  event: PrReviewEvent
  body?: string
}

export interface SubmitPrReviewResult {
  url: string
  postedCount: number
}

export type PrState = 'OPEN' | 'CLOSED' | 'MERGED'

export type PrCheckStatus = 'pending' | 'passing' | 'failing' | 'none'

export type PrReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED'

export interface PrSummary {
  number: number
  title: string
  author: string
  headRefName: string
  headRepositoryOwner: string
  isCrossRepository: boolean
  state: PrState
  checks: PrCheckStatus
  reviewDecision: PrReviewDecision | null
  updatedAt: string
  url: string
}

/** An issue-style comment on a PR (from `gh pr view --json comments`). */
export interface PrComment {
  author: string
  body: string
}

/** A submitted review on a PR (from `gh pr view --json reviews`). */
export interface PrReview {
  author: string
  state: string
  body: string
}

/** A PR issue comment with the metadata the read-only details view shows. */
export interface PrDetailsComment extends PrComment {
  id?: string
  createdAt?: string
  url?: string
}

/** A PR review with the metadata the read-only details view shows. */
export interface PrDetailsReview extends PrReview {
  id?: string
  submittedAt?: string
}

/**
 * An inline PR review comment (from the REST pull comments endpoint). `line` is null once the comment is outdated;
 * `original_line` keeps where it was written.
 */
export interface PrInlineComment {
  id: number
  path: string
  line: number | null
  original_line: number | null
  side: 'LEFT' | 'RIGHT'
  author: string
  body: string
  created_at?: string
  updated_at?: string
  html_url?: string
  diff_hunk?: string
  commit_id?: string
  start_line?: number | null
  original_start_line?: number | null
  in_reply_to_id?: number | null
}

/** Everything the read-only PR details view shows. Fetching it never creates or changes a task. */
export interface PrDetails {
  title: string
  body: string
  comments: PrDetailsComment[]
  reviews: PrDetailsReview[]
  inlineComments: PrInlineComment[]
}
export type EvidencePart<T> = { available: true; value: T } | { available: false; reason: string }
export interface PrReviewEvidence {
  requestedNumber: number
  source: 'GitHub'
  identity: EvidencePart<{ number: number; url?: string }>
  metadata: { title: EvidencePart<string>; description: EvidencePart<string>; headRefName: EvidencePart<string>; baseRefName: EvidencePart<string>; headRefOid?: string }
  changedFiles: EvidencePart<string[]>
  diff: EvidencePart<string>
  diffTruncated: boolean
  checks: EvidencePart<Array<{ name?: string; status?: string; state?: string; conclusion?: string | null; url?: string }>>
  revision: { status: 'verified' | 'changed' | 'unverified'; headRefOid?: string; observedHeadRefOid?: string; reason?: string }
}
