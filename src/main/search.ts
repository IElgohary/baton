import type { SessionEvent } from '../shared/types'
import { PR_RULES_REMINDER } from './prs'
import { CONTINUE_PROMPT } from './session'

export const MARK_START = '\u0001'
export const MARK_END = '\u0002'

const ARTIFACT_BLOCK = /<artifact\s+name\s*=\s*"[^"]+"\s*>\n?[\s\S]*?\n?<\/artifact>/g
const PROTOCOL_MARKER = '\n\n---\nHow this session works (you are running inside a kanban app, not a chat):'
const RERUN_PREFIX = 'Run this step again on the current state of the worktree.\n\n'
const READ_ONLY_NOTE = /\n\n\(Read-only session:[\s\S]*?\)\s*$/
const BLOCKER_NOTE = /\n\n(?:Merging the branch |Note: the changes from the finished task )[\s\S]*$/

const stripSentinels = (s: string) => s.replace(/[\u0001\u0002]/g, '')

function stripBoilerplate(raw: string): string {
  let s = raw
  const protoIdx = s.indexOf(PROTOCOL_MARKER)
  if (protoIdx >= 0) s = s.slice(0, protoIdx)
  s = s.replace(READ_ONLY_NOTE, '')
  s = s.replace(BLOCKER_NOTE, '')
  const prIdx = s.indexOf(`\n\n${PR_RULES_REMINDER}`)
  if (prIdx >= 0) s = s.slice(0, prIdx)
  return s.trim()
}

/**
 * Extract only human-authored prompt text from a `user` event, dropping automatic column templates
 * (which inline task title/description, `{{diff}}`, `{{artifacts}}`, and protocol boilerplate) and `CONTINUE_PROMPT`.
 */
export function cleanUserEventText(raw: string): string {
  if (!raw || raw === CONTINUE_PROMPT || raw.startsWith(RERUN_PREFIX)) return ''

  const followUp = '\n\nFollow-up from user:\n'
  const followIdx = raw.indexOf(followUp)
  if (followIdx >= 0) return stripBoilerplate(raw.slice(followIdx + followUp.length))

  const instruction = '\n\nInstruction from the user:\n'
  const instrIdx = raw.indexOf(instruction)
  if (instrIdx >= 0) return stripBoilerplate(raw.slice(instrIdx + instruction.length))

  if (raw.includes('\n\nYou asked the user: ')) {
    const answer = '\nTheir answer: '
    const ansIdx = raw.indexOf(answer)
    if (ansIdx >= 0) return stripBoilerplate(raw.slice(ansIdx + answer.length))
  }

  const msg = '\n\nMessage from the user:\n'
  const msgIdx = raw.indexOf(msg)
  if (msgIdx >= 0) return stripBoilerplate(raw.slice(msgIdx + msg.length))

  // Automatic first turn of a column trigger or PR seed prompt.
  if (raw.includes(PROTOCOL_MARKER)) return ''

  return stripBoilerplate(raw)
}

/** Strip `<artifact>…</artifact>` bodies (indexed separately) and session outcome markers. */
export function cleanAssistantText(raw: string): string {
  let s = raw.replace(ARTIFACT_BLOCK, '').trim()
  s = s.replace(/[`*_\s]+$/, '')
  if (s.endsWith('[DONE]')) s = s.slice(0, -6).trim()
  else {
    const inconclusive = s.lastIndexOf('[INCONCLUSIVE]')
    if (inconclusive >= 0) s = [s.slice(0, inconclusive).trim(), s.slice(inconclusive + 14).trim()].filter(Boolean).join('\n')
    else {
    const f = s.lastIndexOf('[FAILED]')
    if (f >= 0 && !s.slice(f).includes('\n')) {
      s = [s.slice(0, f).trim(), s.slice(f + 8).trim()].filter(Boolean).join('\n')
    } else {
      const q = s.lastIndexOf('[QUESTION]')
      if (q >= 0) {
        s = [s.slice(0, q).trim(), s.slice(q + 10).replace(/^[\s:*`_]+/, '').trim()].filter(Boolean).join('\n')
      }
    }
    }
  }
  return s.replace(/[`*_\s]+$/, '').trim()
}

/**
 * Fold a run's `SessionEvent` stream into clean human ↔ agent conversation text for FTS indexing:
 * merges streamed `text` chunks across tool calls, keeps user answers/follow-ups, questions, and summary,
 * and drops raw `tool` outputs, `thinking`, `<artifact>` bodies, and protocol boilerplate.
 */
export function buildRunSearchText(
  events: readonly SessionEvent[],
  summary?: string | null,
  question?: string | null
): string {
  const parts: string[] = []
  let turnText = ''

  const pushUnique = (text: string) => {
    const t = stripSentinels(text).trim()
    if (!t) return
    if (parts.length > 0 && parts[parts.length - 1].includes(t)) return
    parts.push(t)
  }

  const flushTurn = (extra?: string) => {
    let combined = turnText
    turnText = ''
    const ext = extra?.trim() ?? ''
    if (ext && !combined.trimEnd().endsWith(ext)) {
      combined = combined ? `${combined}\n${ext}` : ext
    }
    const cleaned = cleanAssistantText(combined)
    if (cleaned) pushUnique(cleaned)
  }

  for (const e of events) {
    if (e.kind === 'user') {
      if (turnText) flushTurn()
      const u = cleanUserEventText(e.text)
      if (u) pushUnique(u)
    } else if (e.kind === 'text') {
      turnText += e.text
    } else if (e.kind === 'turn_end') {
      flushTurn(e.response)
      if (!e.ok && e.error) pushUnique(e.error)
    } else if (e.kind === 'question') {
      if (turnText) flushTurn()
      pushUnique(e.text)
    }
  }
  if (turnText) flushTurn()

  if (question?.trim() && !parts.some((p) => p.includes(question.trim()))) {
    pushUnique(question)
  }
  if (summary?.trim()) {
    const cleanedSummary = cleanAssistantText(summary)
    if (cleanedSummary && !parts.some((p) => p.includes(cleanedSummary))) {
      pushUnique(cleanedSummary)
    }
  }

  return parts.join('\n\n')
}

export interface ParsedSearchQuery {
  raw: string
  terms: string[]
  /** Terms with length >= 3, usable with SQLite FTS5 `trigram` `MATCH`. */
  ftsTerms: string[]
  /** Terms with length 1..2, matched via `LIKE` fallback. */
  shortTerms: string[]
  /** Positive integer when the query looks like `#42` or `42` (matches task id / PR number / epic id). */
  exactId: number | null
}

export function parseSearchQuery(query: string): ParsedSearchQuery {
  const raw = stripSentinels(query).trim()
  if (!raw) return { raw: '', terms: [], ftsTerms: [], shortTerms: [], exactId: null }

  const idMatch = /^#?(\d+)$/.exec(raw)
  const parsedId = idMatch ? Number(idMatch[1]) : NaN
  const exactId = Number.isSafeInteger(parsedId) && parsedId > 0 ? parsedId : null

  const seen = new Set<string>()
  const terms: string[] = []
  for (const m of raw.matchAll(/"([^"]+)"|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? '').trim()
    if (!t) continue
    const lower = t.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      terms.push(t)
    }
  }

  // If the user typed `#42`, also allow matching `42` in text highlights when exactId matched,
  // while keeping `#42` as a 3-char trigram term for text search unless `#` was the only prefix on a 1-2 digit number.
  return {
    raw,
    terms,
    ftsTerms: terms.filter((t) => t.length >= 3),
    shortTerms: terms.filter((t) => t.length > 0 && t.length < 3),
    exactId
  }
}

/** Escape a term as an FTS5 phrase literal (`"foo""bar"`). */
export const toFtsPhrase = (term: string) => `"${term.replace(/"/g, '""')}"`

/** Escape `%`, `_`, and `\` for SQLite `LIKE ? ESCAPE '\'`. */
export const toLikeContains = (term: string) => `%${term.toLowerCase().replace(/[\\%_]/g, '\\$&')}%`

/**
 * Wrap all case-insensitive occurrences of `terms` in `MARK_START` / `MARK_END`,
 * merging overlapping spans so markers never nest.
 */
export function highlightTerms(rawText: string, terms: readonly string[]): { text: string; matched: boolean; matchedCount: number } {
  const clean = stripSentinels(rawText)
  if (!clean || terms.length === 0) return { text: clean, matched: false, matchedCount: 0 }

  const lower = clean.toLowerCase()
  const spans: [number, number][] = []
  let matchedCount = 0

  for (const term of terms) {
    const needle = term.toLowerCase()
    if (!needle) continue
    let found = false
    let pos = 0
    while (pos <= lower.length - needle.length) {
      const idx = lower.indexOf(needle, pos)
      if (idx < 0) break
      spans.push([idx, idx + needle.length])
      found = true
      pos = idx + Math.max(1, needle.length)
    }
    if (found) matchedCount++
  }

  if (spans.length === 0) return { text: clean, matched: false, matchedCount: 0 }

  spans.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: [number, number][] = [spans[0]]
  for (let i = 1; i < spans.length; i++) {
    const prev = merged[merged.length - 1]
    const cur = spans[i]
    if (cur[0] <= prev[1]) prev[1] = Math.max(prev[1], cur[1])
    else merged.push(cur)
  }

  let out = ''
  let cursor = 0
  for (const [start, end] of merged) {
    out += clean.slice(cursor, start) + MARK_START + clean.slice(start, end) + MARK_END
    cursor = end
  }
  out += clean.slice(cursor)
  return { text: out, matched: true, matchedCount }
}

/** Collapse multi-line FTS `snippet()` output to single-line spaces and highlight any short terms too. */
export function formatFtsSnippet(rawSnippet: string, allTerms: readonly string[], hasShortTerms: boolean): string {
  const collapsed = rawSnippet.replace(/\s+/g, ' ').trim()
  if (!hasShortTerms) return collapsed
  return highlightTerms(collapsed, allTerms).text
}

/** Build a compact ~80-char highlighted excerpt around the first matched term (for `LIKE` fallback / short terms). */
export function makeHighlightedExcerpt(rawBody: string, terms: readonly string[], maxLen = 84): string {
  const clean = stripSentinels(rawBody).replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const lower = clean.toLowerCase()
  let firstIdx = -1
  let matchLen = 0
  for (const t of terms) {
    const needle = t.toLowerCase()
    if (!needle) continue
    const idx = lower.indexOf(needle)
    if (idx >= 0 && (firstIdx < 0 || idx < firstIdx)) {
      firstIdx = idx
      matchLen = needle.length
    }
  }
  if (firstIdx < 0) {
    return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}…` : clean
  }
  const half = Math.max(12, Math.floor((maxLen - matchLen) / 2))
  const start = Math.max(0, firstIdx - half)
  const end = Math.min(clean.length, firstIdx + matchLen + half)
  const slice = (start > 0 ? '…' : '') + clean.slice(start, end).trim() + (end < clean.length ? '…' : '')
  return highlightTerms(slice, terms).text
}
