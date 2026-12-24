import type { PrCommentDraft, PrCommentDraftKind, PrCommentDraftSide, PrCommentDraftStatus } from './types'

export const PR_COMMENTS_ARTIFACT = 'pr-comments.json'

export const PR_RULES_REMINDER = [
  '## Rules',
  '- Do not push to any remote (pushing stays a user action).',
  '- Never post comments, reviews, or anything to GitHub directly.',
  `- Only draft comments when the user asks. Save proposed comments as an artifact named \`${PR_COMMENTS_ARTIFACT}\` containing a JSON array of objects: \`{ "kind": "general" | "inline", "path"?: string, "line"?: number, "side"?: "LEFT" | "RIGHT", "body": string }\` (\`path\` and positive integer \`line\` are required for \`"inline"\`).`
].join('\n')

const VALID_KINDS = new Set<PrCommentDraftKind>(['general', 'inline'])
const VALID_SIDES = new Set<PrCommentDraftSide>(['LEFT', 'RIGHT'])
const VALID_STATUSES = new Set<PrCommentDraftStatus>(['draft', 'approved', 'posted', 'discarded'])

export const NEXT_PR_COMMENT_STATUS: Record<PrCommentDraftStatus, PrCommentDraftStatus[]> = {
  draft: ['approved', 'discarded'],
  approved: ['draft', 'posted', 'discarded'],
  discarded: ['draft'],
  posted: []
}

/** Parse and sanitize `pr-comments.json` proposals, dropping invalid rows. */
export function parsePrCommentDrafts(text: string, opts?: { forceDraftStatus?: boolean }): PrCommentDraft[] | null {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].at(-1)?.[1]
    if (!fenced) return null
    try {
      data = JSON.parse(fenced)
    } catch {
      return null
    }
  }
  if (!Array.isArray(data)) return null

  const drafts: PrCommentDraft[] = []
  for (const item of data) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const kind = typeof r.kind === 'string' && VALID_KINDS.has(r.kind as PrCommentDraftKind)
      ? (r.kind as PrCommentDraftKind)
      : null
    const body = typeof r.body === 'string' ? r.body.trim() : ''
    if (!kind || !body) continue

    let path: string | undefined
    let line: number | undefined
    if (kind === 'inline') {
      path = typeof r.path === 'string' ? r.path.trim() : ''
      line = typeof r.line === 'number' && Number.isInteger(r.line) && r.line > 0 ? r.line : undefined
      if (!path || line === undefined) continue
    }

    const side = typeof r.side === 'string' && VALID_SIDES.has(r.side as PrCommentDraftSide)
      ? (r.side as PrCommentDraftSide)
      : undefined
    const status = opts?.forceDraftStatus
      ? 'draft'
      : typeof r.status === 'string' && VALID_STATUSES.has(r.status as PrCommentDraftStatus)
        ? (r.status as PrCommentDraftStatus)
        : 'draft'
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : globalThis.crypto.randomUUID()
    const url = typeof r.url === 'string' && r.url.trim() ? r.url.trim() : undefined

    const draft: PrCommentDraft = { id, kind, body, status }
    if (path !== undefined) draft.path = path
    if (line !== undefined) draft.line = line
    if (side !== undefined) draft.side = side
    if (url !== undefined) draft.url = url
    drafts.push(draft)
  }

  return drafts.length > 0 ? drafts : null
}

/** Transition a draft comment's status, throwing if the transition is not allowed. */
export function transitionPrCommentDraft(draft: PrCommentDraft, to: PrCommentDraftStatus): PrCommentDraft {
  if (draft.status === to) return draft
  const allowed = NEXT_PR_COMMENT_STATUS[draft.status]
  if (!allowed.includes(to)) {
    throw new Error(`Cannot transition PR comment draft from '${draft.status}' to '${to}'`)
  }
  return { ...draft, status: to }
}

/** Apply a body edit and/or status transition to a single draft in the list. */
export function applyPrCommentDraftPatch(
  drafts: PrCommentDraft[],
  id: string,
  patch: { body?: string; status?: PrCommentDraftStatus }
): PrCommentDraft[] {
  const index = drafts.findIndex((d) => d.id === id)
  if (index === -1) throw new Error(`PR comment draft '${id}' not found`)

  let updated = drafts[index]
  if (patch.body !== undefined) {
    const trimmed = patch.body.trim()
    if (!trimmed) throw new Error('PR comment draft body cannot be empty')
    updated = { ...updated, body: trimmed }
  }
  if (patch.status !== undefined) {
    updated = transitionPrCommentDraft(updated, patch.status)
  }

  if (updated === drafts[index]) return drafts
  const next = drafts.slice()
  next[index] = { ...updated, error: undefined }
  return next
}
