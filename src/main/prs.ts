import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  PrCheckStatus,
  PrComment,
  PrCommentDraft,
  PrCommentDraftKind,
  PrCommentDraftSide,
  PrCommentDraftStatus,
  PrDetails,
  PrDetailsComment,
  PrDetailsReview,
  PrInlineComment,
  PrReview,
  PrReviewDecision,
  PrReviewEvent,
  PrState,
  PrSummary,
  SubmitPrReviewInput,
  SubmitPrReviewResult,
  Task
} from '../shared/types'
import type { Db } from './db'
import type { Git } from './git'
import type { ExecResult } from './harnesses/types'

export const PR_COMMENTS_ARTIFACT = 'pr-comments.json'

export type GhRunner = (args: string[], cwd: string) => Promise<ExecResult>

export const MAX_DIFF_CHARS = 50_000
export const MAX_EVIDENCE_DIFF_CHARS = 1_000_000

const PR_LIST_FIELDS = [
  'number',
  'title',
  'author',
  'headRefName',
  'headRepositoryOwner',
  'isCrossRepository',
  'state',
  'statusCheckRollup',
  'reviewDecision',
  'updatedAt',
  'url'
].join(',')

const FAILING_CONCLUSIONS = new Set([
  'FAILURE',
  'TIMED_OUT',
  'CANCELLED',
  'ACTION_REQUIRED',
  'STARTUP_FAILURE'
])
const FAILING_STATES = new Set(['FAILURE', 'ERROR'])
const PENDING_STATES = new Set(['PENDING', 'EXPECTED'])

interface RawCheckItem {
  name?: string
  context?: string
  status?: string
  conclusion?: string | null
  state?: string
  detailsUrl?: string | null
  targetUrl?: string | null
}

interface RawPrItem {
  number: number
  title: string
  author?: { login?: string } | null
  headRefName: string
  headRepositoryOwner?: { login?: string } | null
  isCrossRepository: boolean
  state: PrState
  statusCheckRollup?: RawCheckItem[] | null
  reviewDecision?: PrReviewDecision | '' | null
  updatedAt: string
  url: string
}

/** Collapse GitHub `statusCheckRollup` entries into a single status. */
function summarizeChecks(rollup: RawCheckItem[] | null | undefined): PrCheckStatus {
  if (!rollup || rollup.length === 0) return 'none'
  let hasPending = false
  for (const item of rollup) {
    if (
      (item.conclusion && FAILING_CONCLUSIONS.has(item.conclusion)) ||
      (item.state && FAILING_STATES.has(item.state))
    ) {
      return 'failing'
    }
    if (
      (item.status !== undefined && item.status !== 'COMPLETED') ||
      (item.status === 'COMPLETED' && item.conclusion == null) ||
      (item.state && PENDING_STATES.has(item.state))
    ) {
      hasPending = true
    }
  }
  return hasPending ? 'pending' : 'passing'
}

function mapGhError(r: ExecResult): Error {
  const output = `${r.stderr}\n${r.stdout}`.trim()
  if (r.code === 127 || /not found|enoent/i.test(output)) {
    return new Error('GitHub CLI (gh) is not installed. Install it and run `gh auth login`.')
  }
  if (/not logged in|gh auth login|authentication|http 401/i.test(output)) {
    return new Error('GitHub CLI is not authenticated. Run `gh auth login` in your terminal.')
  }
  if (/none of the git remotes|no git remotes|not a git repository|could not resolve to a repository/i.test(output)) {
    return new Error('This repository has no GitHub remote configured.')
  }
  return new Error((r.stderr || r.stdout).trim() || 'Failed to list pull requests')
}

const PR_VIEW_FIELDS = [
  'title',
  'body',
  'url',
  'headRefName',
  'baseRefName',
  'files',
  'comments',
  'reviews',
  'statusCheckRollup',
  'isCrossRepository'
].join(',')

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

/** Only the fields the read-only details view needs. */
const PR_DETAILS_FIELDS = ['title', 'body', 'comments', 'reviews'].join(',')

interface RawPrDetailsView {
  title?: string | null
  body?: string | null
  comments?: Array<{
    id?: string | number
    author?: { login?: string } | null
    body?: string | null
    createdAt?: string | null
    url?: string | null
  }> | null
  reviews?: Array<{
    id?: string | number
    author?: { login?: string } | null
    state?: string | null
    body?: string | null
    submittedAt?: string | null
  }> | null
}

interface RawInlineComment {
  id?: number | null
  path?: string | null
  line?: number | null
  original_line?: number | null
  side?: string | null
  user?: { login?: string } | null
  body?: string | null
  created_at?: string | null
  updated_at?: string | null
  html_url?: string | null
  diff_hunk?: string | null
  commit_id?: string | null
  start_line?: number | null
  original_start_line?: number | null
  in_reply_to_id?: number | null
}

const optionalText = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const optionalId = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined
const optionalNumber = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined)
const nullableNumber = (v: unknown): number | null => (typeof v === 'number' ? v : null)

/** Drop undefined values so optional metadata is absent rather than present-but-undefined. */
function omitUndefined<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T
}

/** Normalize one `gh pr view --json comments` entry, tolerating missing optional fields. */
function mapDetailsComment(raw: NonNullable<RawPrDetailsView['comments']>[number]): PrDetailsComment {
  return omitUndefined({
    author: raw.author?.login ?? '',
    body: raw.body ?? '',
    id: optionalId(raw.id),
    createdAt: optionalText(raw.createdAt),
    url: optionalText(raw.url)
  })
}

/** Normalize one `gh pr view --json reviews` entry, tolerating missing optional fields. */
function mapDetailsReview(raw: NonNullable<RawPrDetailsView['reviews']>[number]): PrDetailsReview {
  return omitUndefined({
    author: raw.author?.login ?? '',
    state: raw.state ?? '',
    body: raw.body ?? '',
    id: optionalId(raw.id),
    submittedAt: optionalText(raw.submittedAt)
  })
}

/** Normalize one inline comment from the REST pull comments endpoint, keeping both current and original lines. */
function mapInlineComment(raw: RawInlineComment): PrInlineComment {
  return omitUndefined({
    id: typeof raw.id === 'number' ? raw.id : 0,
    path: raw.path ?? '',
    line: nullableNumber(raw.line),
    original_line: nullableNumber(raw.original_line),
    side: raw.side === 'LEFT' ? 'LEFT' : 'RIGHT',
    author: raw.user?.login ?? '',
    body: raw.body ?? '',
    created_at: optionalText(raw.created_at),
    updated_at: optionalText(raw.updated_at),
    html_url: optionalText(raw.html_url),
    diff_hunk: optionalText(raw.diff_hunk),
    commit_id: optionalText(raw.commit_id),
    start_line: optionalNumber(raw.start_line),
    original_start_line: optionalNumber(raw.original_start_line),
    in_reply_to_id: optionalNumber(raw.in_reply_to_id)
  })
}

/** Parse a JSON array response, tolerating malformed/empty output instead of crashing the view. */
function parseJsonArray<T>(text: string): T[] {
  try {
    const parsed = JSON.parse(text) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export interface PrContext {
  number: number
  title: string
  body: string
  headRefName: string
  baseRefName: string
  files: string[]
  comments: PrComment[]
  reviews: PrReview[]
  checks: PrCheckStatus
  diff: string
  diffTruncated: boolean
}

export interface PrContextResult {
  task: Task
  context?: PrContext
  seedPrompt?: string
  reused: boolean
}

export const PR_RULES_REMINDER = [
  '## Rules',
  '- Do not push to any remote (pushing stays a user action).',
  '- Never post comments, reviews, or anything to GitHub directly.',
  `- Only draft comments when the user asks. Save proposed comments as an artifact named \`${PR_COMMENTS_ARTIFACT}\` containing a JSON array of objects: \`{ "kind": "general" | "inline", "path"?: string, "line"?: number, "side"?: "LEFT" | "RIGHT", "body": string }\` (\`path\` and positive integer \`line\` are required for \`"inline"\`).`
].join('\n')

/** Pure seed-prompt builder rendering PR title, description, changed files, diff, review comments, and CI status. */
export function buildPrSeedPrompt(ctx: PrContext): string {
  const filesSection = ctx.files.length > 0 ? ctx.files.map((f) => `- ${f}`).join('\n') : '(none)'
  const commentLines: string[] = []
  for (const c of ctx.comments) {
    if (c.body.trim()) commentLines.push(`- **${c.author || 'unknown'}**: ${c.body.trim()}`)
  }
  for (const r of ctx.reviews) {
    const body = r.body.trim()
    if (body || r.state) {
      commentLines.push(`- **${r.author || 'unknown'}** (${r.state || 'REVIEW'}): ${body || '(no comment)'}`)
    }
  }
  const commentsSection = commentLines.length > 0 ? commentLines.join('\n') : '(none)'

  return [
    `# PR #${ctx.number}: ${ctx.title}`,
    `Branch: \`${ctx.headRefName}\` -> \`${ctx.baseRefName}\``,
    '',
    '## Description',
    ctx.body.trim() || '(no description)',
    '',
    '## CI Status',
    ctx.checks,
    '',
    '## Changed Files',
    filesSection,
    '',
    '## Review Comments',
    commentsSection,
    '',
    '## Diff',
    '```diff',
    ctx.diff || '(empty diff)',
    '```',
    '',
    PR_RULES_REMINDER
  ].join('\n')
}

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
    const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : randomUUID()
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

export function createPrs(d: {
  gh: GhRunner
  ghDiff?: (args: string[], cwd: string) => Promise<ExecResult & { truncated: boolean }>
  db?: Pick<Db, 'getBoard' | 'findTaskByPr' | 'findTaskByBranch' | 'createTask' | 'setTaskState' | 'getTask'> &
    Partial<Pick<Db, 'setPrCommentDrafts'>>
  git?: Pick<Git, 'fetchPrHead' | 'ensureWorktree'> & Partial<Pick<Git, 'hasRef' | 'fetchBranch'>>
  worktreeRoot?: string
}) {
  const prBaseCache = new Map<string, string>()
  const fetchedBaseRefs = new Set<string>()

  async function getPrBaseBranch(repoPath: string, prNumber: number): Promise<string | null> {
    const key = `${repoPath}#${prNumber}`
    const cached = prBaseCache.get(key)
    if (cached) return cached
    const r = await d.gh(['pr', 'view', String(prNumber), '--json', 'baseRefName'], repoPath)
    if (r.code !== 0) return null
    try {
      const parsed = JSON.parse(r.stdout) as { baseRefName?: string }
      const baseRefName = typeof parsed.baseRefName === 'string' ? parsed.baseRefName.trim() : ''
      if (!baseRefName) return null
      prBaseCache.set(key, baseRefName)
      return baseRefName
    } catch {
      return null
    }
  }

  /** The PR as gh reports it now: title, body, files, reviews, comments, checks and diff. */
  async function loadContext(repoPath: string, number: number) {
    const viewRes = await d.gh(['pr', 'view', String(number), '--json', PR_VIEW_FIELDS], repoPath)
    if (viewRes.code !== 0) throw mapGhError(viewRes)

    const raw = JSON.parse(viewRes.stdout) as {
      title: string
      body?: string | null
      url?: string
      headRefName: string
      baseRefName: string
      files?: Array<{ path?: string }> | null
      comments?: Array<{ author?: { login?: string } | null; body?: string | null }> | null
      reviews?: Array<{ author?: { login?: string } | null; state?: string | null; body?: string | null }> | null
      statusCheckRollup?: RawCheckItem[] | null
      isCrossRepository?: boolean
    }

    if (raw.isCrossRepository) {
      throw new Error("Fork PRs aren't supported yet")
    }

    const diffRes = await d.gh(['pr', 'diff', String(number)], repoPath)
    if (diffRes.code !== 0) throw mapGhError(diffRes)

    const rawDiff = diffRes.stdout
    const diffTruncated = rawDiff.length > MAX_DIFF_CHARS
    const diff = diffTruncated
      ? `${rawDiff.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated: showing first ${MAX_DIFF_CHARS} of ${rawDiff.length} characters]`
      : rawDiff

    const context: PrContext = {
      number,
      title: raw.title,
      body: raw.body ?? '',
      headRefName: raw.headRefName,
      baseRefName: raw.baseRefName,
      files: (raw.files ?? []).map((f) => f.path ?? '').filter(Boolean),
      comments: (raw.comments ?? []).map((c) => ({ author: c.author?.login ?? '', body: c.body ?? '' })),
      reviews: (raw.reviews ?? []).map((r) => ({
        author: r.author?.login ?? '',
        state: r.state ?? '',
        body: r.body ?? ''
      })),
      checks: summarizeChecks(raw.statusCheckRollup),
      diff,
      diffTruncated
    }
    return { raw, context }
  }

  return {
    /** Collect read-only GitHub review evidence while preserving each independently available component. */
    async collectReviewEvidence(repoPath: string, number: number): Promise<PrReviewEvidence> {
      const unavailable = (reason: string) => ({ available: false as const, reason })
      const evidence: PrReviewEvidence = {
        requestedNumber: number,
        source: 'GitHub',
        identity: unavailable('PR metadata was unavailable.'),
        metadata: { title: unavailable('PR title was unavailable.'), description: unavailable('PR description was unavailable.'), headRefName: unavailable('PR head branch was unavailable.'), baseRefName: unavailable('PR base branch was unavailable.') },
        changedFiles: unavailable('Changed files were unavailable.'),
        diff: unavailable('Diff was unavailable.'),
        diffTruncated: false,
        checks: unavailable('Check results were unavailable.'),
        revision: { status: 'unverified', reason: 'The PR head revision could not be verified.' }
      }
      if (!Number.isSafeInteger(number) || number <= 0) {
        evidence.identity = unavailable(`Invalid PR number ${String(number)}; a positive integer is required.`)
        evidence.metadata = { title: unavailable('PR title was not requested because the PR number is invalid.'), description: unavailable('PR description was not requested because the PR number is invalid.'), headRefName: unavailable('PR head branch was not requested because the PR number is invalid.'), baseRefName: unavailable('PR base branch was not requested because the PR number is invalid.') }
        evidence.changedFiles = unavailable('Changed files were not requested because the PR number is invalid.')
        evidence.diff = unavailable('Diff was not requested because the PR number is invalid.')
        evidence.checks = unavailable('Check results were not requested because the PR number is invalid.')
        evidence.revision = { status: 'unverified', reason: 'The PR number is invalid.' }
        return evidence
      }
      let initialHead: string | undefined
      let initialFailure: string | undefined
      try {
        const r = await d.gh(['pr', 'view', String(number), '--json', 'number,title,body,url,headRefName,baseRefName,headRefOid,files,statusCheckRollup'], repoPath)
        if (r.code !== 0) throw mapGhError(r)
        const raw = JSON.parse(r.stdout) as Record<string, unknown>
        const validNumber = typeof raw.number === 'number' ? raw.number : undefined
        const url = optionalText(raw.url)
        if (validNumber !== undefined && Number.isSafeInteger(validNumber) && validNumber > 0) {
          evidence.identity = { available: true, value: { number: validNumber, ...(url ? { url } : {}) } }
        } else evidence.identity = unavailable('GitHub response was missing a usable PR number.')
        const title = typeof raw.title === 'string' ? raw.title : undefined
        const description = typeof raw.body === 'string' ? raw.body : raw.body === null ? '' : undefined
        const headRefName = typeof raw.headRefName === 'string' ? raw.headRefName : undefined
        const baseRefName = typeof raw.baseRefName === 'string' ? raw.baseRefName : undefined
        initialHead = typeof raw.headRefOid === 'string' && raw.headRefOid.trim() ? raw.headRefOid : undefined
        evidence.metadata = {
          title: title !== undefined ? { available: true, value: title } : unavailable('GitHub response was missing a valid title.'),
          description: description !== undefined ? { available: true, value: description } : unavailable('GitHub response was missing a valid description.'),
          headRefName: headRefName !== undefined ? { available: true, value: headRefName } : unavailable('GitHub response was missing a valid head branch name.'),
          baseRefName: baseRefName !== undefined ? { available: true, value: baseRefName } : unavailable('GitHub response was missing a valid base branch name.'),
          ...(initialHead ? { headRefOid: initialHead } : {})
        }
        if (Array.isArray(raw.files) && raw.files.every((f) => f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string')) {
          evidence.changedFiles = { available: true, value: (raw.files as Array<{ path: string }>).map((f) => f.path) }
        } else evidence.changedFiles = unavailable('GitHub response was missing a valid changed files list.')
        if (Array.isArray(raw.statusCheckRollup) && raw.statusCheckRollup.every((c) => c && typeof c === 'object')) {
          evidence.checks = { available: true, value: (raw.statusCheckRollup as RawCheckItem[]).map((c) => omitUndefined({
            name: optionalText(c.name) ?? optionalText(c.context), status: optionalText(c.status), state: optionalText(c.state),
            conclusion: c.conclusion === null || typeof c.conclusion === 'string' ? c.conclusion : undefined,
            url: optionalText(c.detailsUrl) ?? optionalText(c.targetUrl)
          })) }
        } else evidence.checks = unavailable('GitHub response was missing a valid statusCheckRollup.')
      } catch (err) {
        initialFailure = err instanceof Error ? err.message : String(err)
        evidence.identity = unavailable(`PR identity unavailable: ${initialFailure}`)
        evidence.metadata = { title: unavailable(`PR title unavailable: ${initialFailure}`), description: unavailable(`PR description unavailable: ${initialFailure}`), headRefName: unavailable(`PR head branch unavailable: ${initialFailure}`), baseRefName: unavailable(`PR base branch unavailable: ${initialFailure}`) }
        evidence.changedFiles = unavailable(`Changed files unavailable: ${initialFailure}`)
        evidence.checks = unavailable(`Check results unavailable: ${initialFailure}`)
      }
      try {
        const r = d.ghDiff ? await d.ghDiff(['pr', 'diff', String(number)], repoPath) : { ...(await d.gh(['pr', 'diff', String(number)], repoPath)), truncated: false }
        if (r.code !== 0) throw mapGhError(r)
        evidence.diffTruncated = r.truncated || r.stdout.length > MAX_EVIDENCE_DIFF_CHARS
        evidence.diff = { available: true, value: evidence.diffTruncated
          ? `${r.stdout.slice(0, MAX_EVIDENCE_DIFF_CHARS)}\n\n... [diff truncated: showing first ${MAX_EVIDENCE_DIFF_CHARS} characters]`
          : r.stdout }
      } catch (err) {
        evidence.diff = unavailable(`Diff unavailable: ${err instanceof Error ? err.message : String(err)}`)
      }
      let observedHead: string | undefined
      let revisionFailure: string | undefined
      try {
        const r = await d.gh(['pr', 'view', String(number), '--json', 'headRefOid'], repoPath)
        if (r.code !== 0) throw mapGhError(r)
        const raw = JSON.parse(r.stdout) as { headRefOid?: unknown }
        observedHead = typeof raw.headRefOid === 'string' && raw.headRefOid.trim() ? raw.headRefOid : undefined
        if (!observedHead) revisionFailure = 'GitHub response did not include a usable headRefOid.'
      } catch (err) { revisionFailure = err instanceof Error ? err.message : String(err) }
      if (initialHead && observedHead) {
        evidence.revision = initialHead === observedHead
          ? { status: 'verified', headRefOid: initialHead }
          : { status: 'changed', headRefOid: initialHead, observedHeadRefOid: observedHead, reason: 'PR head changed during evidence collection.' }
      } else {
        evidence.revision = { status: 'unverified', ...(initialHead ? { headRefOid: initialHead } : {}), ...(observedHead ? { observedHeadRefOid: observedHead } : {}), reason: revisionFailure ?? (initialFailure ?? 'A usable head revision was missing from the initial metadata response.') }
      }
      return evidence
    },
    async list(repoPath: string, opts: { includeClosed?: boolean } = {}): Promise<PrSummary[]> {
      const state = opts.includeClosed ? 'all' : 'open'
      const r = await d.gh(['pr', 'list', '--state', state, '--json', PR_LIST_FIELDS], repoPath)
      if (r.code !== 0) throw mapGhError(r)

      const raw = JSON.parse(r.stdout) as RawPrItem[]
      return raw.map((item) => ({
        number: item.number,
        title: item.title,
        author: item.author?.login ?? '',
        headRefName: item.headRefName,
        headRepositoryOwner: item.headRepositoryOwner?.login ?? '',
        isCrossRepository: Boolean(item.isCrossRepository),
        state: item.state,
        checks: summarizeChecks(item.statusCheckRollup),
        reviewDecision: item.reviewDecision || null,
        updatedAt: item.updatedAt,
        url: item.url
      }))
    },

    /** Fresh context for a PR (e.g. a review guide on a card that already exists). */
    async prContext(boardId: number, number: number): Promise<PrContext> {
      if (!d.db) throw new Error('DB is required for prContext')
      return (await loadContext(d.db.getBoard(boardId).board.repo_path, number)).context
    },

    async getPrContext(boardId: number, number: number): Promise<PrContextResult> {
      if (!d.db || !d.git) throw new Error('DB and Git helpers are required for getPrContext')

      const existing = d.db.findTaskByPr(boardId, number)
      if (existing) {
        return { task: existing, reused: true }
      }

      const { board, columns } = d.db.getBoard(boardId)
      const repoPath = board.repo_path
      if (columns.length === 0) throw new Error('Board has no columns')

      const { raw, context } = await loadContext(repoPath, number)

      // The card may predate the PR link (e.g. an opened PR the card never recorded), so a branch match
      // is the same card. Reuse it rather than fetching into a branch that is still checked out in its worktree.
      const byBranch = d.db.findTaskByBranch(boardId, raw.headRefName)
      if (byBranch) {
        if (byBranch.pr_number !== number || byBranch.pr_url !== (raw.url || null)) {
          d.db.setTaskState(byBranch.id, { pr_number: number, pr_url: raw.url || null })
        }
        return { task: d.db.getTask(byBranch.id), reused: true }
      }

      const seedPrompt = buildPrSeedPrompt(context)

      if (raw.baseRefName) {
        prBaseCache.set(`${repoPath}#${number}`, raw.baseRefName)
        const fetchKey = `${repoPath}#${raw.baseRefName}`
        if (!fetchedBaseRefs.has(fetchKey) && d.git.fetchBranch) {
          fetchedBaseRefs.add(fetchKey)
          await d.git.fetchBranch(repoPath, raw.baseRefName).catch(() => false)
        }
      }

      await d.git.fetchPrHead(repoPath, number, raw.headRefName)

      const taskId = d.db.createTask(boardId, columns[0].id, raw.title, seedPrompt)
      const taskNumber = String(d.db.getTask(taskId).number)
      const worktreePath = d.worktreeRoot
        ? join(d.worktreeRoot, String(boardId), taskNumber)
        : join(repoPath, '.baton', 'worktrees', String(boardId), taskNumber)

      await d.git.ensureWorktree(repoPath, raw.baseRefName, raw.headRefName, worktreePath)
      d.db.setTaskState(taskId, {
        branch: raw.headRefName,
        worktree_path: worktreePath,
        pr_number: number,
        pr_url: raw.url || null
      })

      return {
        task: d.db.getTask(taskId),
        context,
        seedPrompt,
        reused: false
      }
    },

    /**
     * Read-only PR metadata, reviews and inline comments for a card already linked to a PR. Unlike getPrContext it
     * never creates a task, touches a worktree, or changes anything on GitHub.
     */
    async getPrDetails(taskId: number): Promise<PrDetails> {
      if (!d.db) throw new Error('db is required for getPrDetails')
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      if (task.pr_number == null) throw new Error(`Task ${taskId} is not linked to a PR`)
      const board = d.db.getBoard(task.board_id)
      if (!board) throw new Error(`Board ${task.board_id} not found`)

      const repoPath = board.board.repo_path
      const number = task.pr_number

      const viewRes = await d.gh(['pr', 'view', String(number), '--json', PR_DETAILS_FIELDS], repoPath)
      if (viewRes.code !== 0) throw mapGhError(viewRes)

      let view: RawPrDetailsView = {}
      try {
        view = JSON.parse(viewRes.stdout) as RawPrDetailsView
      } catch {
        view = {}
      }

      const inlineRes = await d.gh(
        ['api', `repos/{owner}/{repo}/pulls/${number}/comments`],
        repoPath
      )
      if (inlineRes.code !== 0) throw mapGhError(inlineRes)

      return {
        title: view.title ?? '',
        body: view.body ?? '',
        comments: (view.comments ?? []).map(mapDetailsComment),
        reviews: (view.reviews ?? []).map(mapDetailsReview),
        inlineComments: parseJsonArray<RawInlineComment>(inlineRes.stdout).map(mapInlineComment)
      }
    },

    async postComment(repoPath: string, prNumber: number, draft: PrCommentDraft): Promise<string> {
      if (draft.status !== 'approved') {
        throw new Error(`Cannot post PR comment draft with status '${draft.status}' (must be 'approved')`)
      }

      if (draft.kind === 'general') {
        const r = await d.gh(['pr', 'comment', String(prNumber), '--body', draft.body], repoPath)
        if (r.code !== 0) throw mapGhError(r)
        return r.stdout.trim()
      }

      if (!draft.path || draft.line == null) {
        throw new Error('Inline PR comment draft requires path and line')
      }

      const viewRes = await d.gh(['pr', 'view', String(prNumber), '--json', 'headRefOid'], repoPath)
      if (viewRes.code !== 0) throw mapGhError(viewRes)
      const headSha = (JSON.parse(viewRes.stdout) as { headRefOid: string }).headRefOid
      if (!headSha) throw new Error('Could not determine PR head SHA')

      const r = await d.gh(
        [
          'api',
          `repos/{owner}/{repo}/pulls/${prNumber}/comments`,
          '-f',
          `body=${draft.body}`,
          '-f',
          `commit_id=${headSha}`,
          '-f',
          `path=${draft.path}`,
          '-F',
          `line=${draft.line}`,
          '-f',
          `side=${draft.side ?? 'RIGHT'}`
        ],
        repoPath
      )
      if (r.code !== 0) throw mapGhError(r)
      const parsed = JSON.parse(r.stdout) as { html_url?: string }
      return parsed.html_url ?? ''
    },

    async postTaskComment(taskId: number, draftId: string): Promise<void> {
      if (!d.db) throw new Error('db is required for postTaskComment')
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      if (task.pr_number == null) throw new Error(`Task ${taskId} is not linked to a PR`)
      const board = d.db.getBoard(task.board_id)
      if (!board) throw new Error(`Board ${task.board_id} not found`)

      const drafts: PrCommentDraft[] = task.pr_comment_drafts ?? []
      const index = drafts.findIndex((item) => item.id === draftId)
      if (index === -1) throw new Error(`PR comment draft '${draftId}' not found`)
      const draft = drafts[index]
      if (draft.status !== 'approved') {
        throw new Error(`Cannot post PR comment draft with status '${draft.status}' (must be 'approved')`)
      }

      const next = drafts.slice()
      try {
        const htmlUrl = await this.postComment(board.board.repo_path, task.pr_number, draft)
        next[index] = { ...draft, status: 'posted', url: htmlUrl || undefined, error: undefined }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        next[index] = { ...draft, status: 'approved', error: message }
      }
      d.db.setPrCommentDrafts?.(taskId, next)
    },

    /** Resolve the git ref (`origin/<base>` or `<base>`) for a PR's base branch so diffs match the PR on GitHub. */
    async resolvePrBaseRef(repoPath: string, prNumber: number): Promise<string | null> {
      const baseBranch = await getPrBaseBranch(repoPath, prNumber)
      if (!baseBranch) return null
      const fetchKey = `${repoPath}#${baseBranch}`
      if (!fetchedBaseRefs.has(fetchKey) && d.git?.fetchBranch) {
        fetchedBaseRefs.add(fetchKey)
        await d.git.fetchBranch(repoPath, baseBranch).catch(() => false)
      }
      if (d.git?.hasRef) {
        if (await d.git.hasRef(repoPath, `refs/remotes/origin/${baseBranch}`)) return `origin/${baseBranch}`
        if (await d.git.hasRef(repoPath, `refs/heads/${baseBranch}`)) return baseBranch
      }
      return null
    },

    /** Fetch the PR's unified diff directly via `gh pr diff`; GitHub errors surface to the caller. */
    async getPrDiff(repoPath: string, prNumber: number, maxChars = 1_000_000): Promise<string> {
      const r = await d.gh(['pr', 'diff', String(prNumber)], repoPath)
      if (r.code !== 0) throw mapGhError(r)
      return r.stdout.length > maxChars ? r.stdout.slice(0, maxChars) + '\n… (diff truncated)' : r.stdout || '(no changes)'
    },

    /** Submit a PR review (APPROVE, REQUEST_CHANGES, or COMMENT) on GitHub, bundling any approved inline comments. */
    async submitReview(
      repoPath: string,
      prNumber: number,
      input: SubmitPrReviewInput,
      inlineComments: PrCommentDraft[] = []
    ): Promise<string> {
      const validEvents: PrReviewEvent[] = ['APPROVE', 'REQUEST_CHANGES', 'COMMENT']
      if (!validEvents.includes(input.event)) {
        throw new Error(`Invalid review event "${String(input.event)}"`)
      }
      const body = (input.body ?? '').trim()
      if ((input.event === 'REQUEST_CHANGES' || input.event === 'COMMENT') && !body && inlineComments.length === 0) {
        throw new Error('A review comment or inline comment is required when requesting changes or commenting')
      }

      if (inlineComments.length === 0) {
        const flag =
          input.event === 'APPROVE'
            ? '--approve'
            : input.event === 'REQUEST_CHANGES'
              ? '--request-changes'
              : '--comment'
        const args = ['pr', 'review', String(prNumber), flag]
        if (body) args.push('--body', body)
        const r = await d.gh(args, repoPath)
        if (r.code !== 0) throw mapGhError(r)
        return r.stdout.trim()
      }

      const viewRes = await d.gh(['pr', 'view', String(prNumber), '--json', 'headRefOid'], repoPath)
      if (viewRes.code !== 0) throw mapGhError(viewRes)
      const headSha = (JSON.parse(viewRes.stdout) as { headRefOid: string }).headRefOid
      if (!headSha) throw new Error('Could not determine PR head SHA')

      const payload = {
        commit_id: headSha,
        event: input.event,
        ...(body ? { body } : {}),
        comments: inlineComments.map((c) => ({
          path: c.path!,
          line: c.line!,
          side: c.side ?? 'RIGHT',
          body: c.body
        }))
      }

      const tmpDir = mkdtempSync(join(tmpdir(), 'baton-pr-review-'))
      const payloadFile = join(tmpDir, 'review.json')
      try {
        writeFileSync(payloadFile, JSON.stringify(payload), 'utf8')
        const r = await d.gh(
          ['api', `repos/{owner}/{repo}/pulls/${prNumber}/reviews`, '--method', 'POST', '--input', payloadFile],
          repoPath
        )
        if (r.code !== 0) throw mapGhError(r)
        const parsed = JSON.parse(r.stdout || '{}') as { html_url?: string }
        return parsed.html_url ?? ''
      } finally {
        rmSync(tmpDir, { recursive: true, force: true })
      }
    },

    async submitTaskReview(taskId: number, input: SubmitPrReviewInput): Promise<SubmitPrReviewResult> {
      if (!d.db) throw new Error('db is required for submitTaskReview')
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      if (task.pr_number == null) throw new Error(`Task ${taskId} is not linked to a PR`)
      const board = d.db.getBoard(task.board_id)
      if (!board) throw new Error(`Board ${task.board_id} not found`)

      const drafts: PrCommentDraft[] = task.pr_comment_drafts ?? []
      const approvedInline = drafts.filter(
        (item) => item.status === 'approved' && item.kind === 'inline' && Boolean(item.path) && item.line != null
      )

      const url = await this.submitReview(board.board.repo_path, task.pr_number, input, approvedInline)
      const resolvedUrl = url || task.pr_url || ''
      if (approvedInline.length > 0) {
        const postedIds = new Set(approvedInline.map((c) => c.id))
        const next = drafts.map((item) =>
          postedIds.has(item.id)
            ? { ...item, status: 'posted' as const, url: resolvedUrl || undefined, error: undefined }
            : item
        )
        d.db.setPrCommentDrafts?.(taskId, next)
      }
      return { url: resolvedUrl, postedCount: approvedInline.length }
    }
  }
}

export type Prs = ReturnType<typeof createPrs>
