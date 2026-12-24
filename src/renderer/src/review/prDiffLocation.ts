import type { PrCommentDraft, PrCommentDraftSide } from '../../../shared/review/types'

/** A line in the Changes diff that a PR comment points at, used to jump from a draft to its code. */
export interface PrDiffLocation {
  path: string
  line: number
  side: PrCommentDraftSide
}

/** A draft without an explicit side is anchored like a RIGHT comment, matching how drafts are created. */
export function draftSide(draft: Pick<PrCommentDraft, 'side'>): PrCommentDraftSide {
  return draft.side === 'LEFT' ? 'LEFT' : 'RIGHT'
}

/** Where an inline draft lives, or null when it is a general comment or has no usable anchor. */
export function draftLocation(draft: PrCommentDraft): PrDiffLocation | null {
  if (draft.kind !== 'inline') return null
  const path = draft.path?.trim()
  if (!path || draft.line == null || !Number.isInteger(draft.line) || draft.line <= 0) return null
  return { path, line: draft.line, side: draftSide(draft) }
}
