import { bounded } from '../../shared/review/reviewEvidence'
import { STOCK_REVIEW_PROMPT } from '../../shared/board/workflowTemplates'
import { REVIEW_SCOPE_CHECK, SCOPE_CHECK } from './epicContext'
import { type PrReviewEvidence } from '../../shared/review/types'
import { LEGACY_STOCK_REVIEW_PROMPT, PREVIOUS_STOCK_REVIEW_PROMPT } from '../platform/db/migrations'
import { type Column, type Task } from '../../shared/board/types'
export function needsCombinedCheckout(task: Task): boolean {
  return Boolean(task.uses_epic_context && !task.merge_base)
}

export function isReviewStage(column: Column): boolean {
  return column.review_role === 'review' || column.review_role === 'pr-review'
}

/** Full-auto work outside Review. A one-off session in a read-only stage (say, a question in Plan) is not the build. */
export function isBuildWork(column: Column, permission: 'read' | 'full'): boolean {
  return permission === 'full' && !isReviewStage(column) && column.trigger?.permission !== 'read'
}

export function reviewPrompt(column: Column, prompt: string): string {
  return isReviewStage(column) && (prompt === LEGACY_STOCK_REVIEW_PROMPT || prompt === PREVIOUS_STOCK_REVIEW_PROMPT)
    ? STOCK_REVIEW_PROMPT : prompt
}

/** PR reviews are about someone's PR and combined cards about the whole epic, so neither is held to one card's scope. */
export function scopeCheck(column: Column, task: Task): string {
  if (!column.trigger || column.review_role === 'pr-review' || task.uses_epic_context) return ''
  return isReviewStage(column) ? REVIEW_SCOPE_CHECK : SCOPE_CHECK
}

/** A PR review whose findings are its result. One with its own failure route still sends defects there. */
export const isPrReport = (column: Column) => column.review_role === 'pr-review' && !column.trigger?.onFailure

export const ASK_FOR_PR = 'Which pull request should I review? Reply with its number or its GitHub link.'

type PrReference = { number: number | null; repo: string | null; source: string; reason?: string }
/**
 * The PR a card is about, from its most authoritative source only: the linked PR, then PR URLs, then "PR 12", then
 * "#12", then a bare number. Weaker matches are ignored, so "Fix 2 bugs" never competes with the card's linked PR.
 */
export function prReferences(task: Task): PrReference[] {
  const urls = (text: string, linked: boolean): PrReference[] => {
    const source = linked ? 'linked PR URL' : 'card PR URL'
    const m = text.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i)
    if (!m) return linked ? [{ repo: null, number: null, source, reason: 'The linked PR URL is not a supported GitHub pull request URL.' }] : []
    const number = Number(m[2])
    return Number.isSafeInteger(number) && number > 0
      ? [{ repo: m[1].toLowerCase().replace(/\.git$/, ''), number, source }]
      : [{ repo: null, number: null, source, reason: 'PR URL must contain a positive safe integer number.' }]
  }
  if (task.pr_number != null && !(Number.isSafeInteger(task.pr_number) && task.pr_number > 0)) {
    return [{ number: null, repo: null, source: 'linked PR number', reason: 'The linked PR number is not a positive safe integer.' }]
  }
  const text = `${task.title}\n${task.description}`
  const numbers = (source: string, value: string, pattern: RegExp): PrReference[] =>
    [...value.matchAll(pattern)].map((m) => Number(m[1])).filter((n) => Number.isSafeInteger(n) && n > 0).map((number) => ({ number, repo: null, source }))
  const tiers: (() => PrReference[])[] = [
    () => [
      ...(task.pr_number != null ? [{ number: task.pr_number, repo: null, source: 'linked PR number' }] : []),
      ...(task.pr_url ? urls(task.pr_url, true) : [])
    ],
    () => [...text.matchAll(/https?:\/\/github\.com\/[^\s<>"')\]]+/gi)].flatMap((m) => urls(m[0].replace(/[.,;]+$/, ''), false)),
    () => numbers('card PR number', text, /\b(?:PR|pull request)(?:[ \t]+number)?[ \t:#]*(\d+)\b/gi),
    () => numbers('card number', text, /(?:^|[\s([])#(\d+)\b/g),
    () => [
      ...numbers('card title number', task.title, /(?:^|\s)(\d+)(?=\s|$|[:.,])/g),
      ...numbers('card description number', task.description, /^\s*(\d+)\s*$/g)
    ]
  ]
  for (const tier of tiers) {
    const found = tier()
    if (found.length) return found
  }
  return []
}

export function githubRepoFromRemote(remote: string): string | null {
  const match = remote.trim().match(/^(?:(?:https?|ssh):\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i)
  return match?.[1]?.toLowerCase() ?? null
}

export function boundReviewText(value: string, max: number, label: string): string {
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n\n[${label} truncated; ${value.length - max} characters omitted.]`
}

export function renderPrEvidence(e: PrReviewEvidence): string {
  const part = <T,>(name: string, value: { available: true; value: T } | { available: false; reason: string }, render: (v: T) => string, cap = 8_000) =>
    value.available ? `### ${name}\n${boundReviewText(render(value.value), cap, `GitHub ${name.toLowerCase()}`)}` : `### ${name}\nUnavailable: ${value.reason}`
  return [
    `Source: GitHub PR #${e.requestedNumber}`,
    part('Identity', e.identity, (v) => `PR #${v.number}${v.url ? ` — ${v.url}` : ''}`),
    `### Metadata\n${(['title', 'description', 'headRefName', 'baseRefName'] as const).map((key) => {
      const labels = { title: 'Title', description: 'Description', headRefName: 'Head branch', baseRefName: 'Base branch' }
      const field = e.metadata[key]
      return field.available ? `${labels[key]}: ${boundReviewText(field.value || (key === 'description' ? '(empty)' : ''), key === 'description' ? 4_000 : 512, labels[key])}` : `${labels[key]} unavailable: ${bounded(field.reason, 512)}`
    }).join('\n')}`,
    part('Changed files', e.changedFiles, (v) => v.length ? v.map((f) => `- ${f}`).join('\n') : '(none)', 5_000),
    part('Checks', e.checks, (v) => v.length ? v.map((c) => `- ${c.name ?? '(unnamed)'}: ${c.conclusion ?? c.state ?? c.status ?? 'unknown'}${c.url ? ` — ${c.url}` : ''}`).join('\n') : '(no checks reported)', 5_000),
    part('Diff', e.diff, (v) => v || '(empty diff)', 18_000),
    `Head revision: ${e.revision.status}${e.revision.headRefOid ? ` (${e.revision.headRefOid})` : ''}${e.revision.observedHeadRefOid ? `; observed ${e.revision.observedHeadRefOid}` : ''}${e.revision.reason ? `; ${e.revision.reason}` : ''}`,
    `Freshness: ${e.revision.status === 'verified' ? 'head unchanged during evidence collection' : e.revision.status === 'changed' ? 'stale; head changed during evidence collection' : 'unknown; head revision could not be verified'}`,
    e.diffTruncated ? 'Notice: GitHub diff was truncated by the collector.' : ''
  ].filter(Boolean).join('\n\n')
}
