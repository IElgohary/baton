import type { Artifact } from '../execution/types'

export type CommentSeverity = 'info' | 'warning' | 'error'

export interface ReviewGuideHunkRef {
  file: string
  startLine: number
  endLine: number
}

export interface ReviewGuideComment {
  id: string
  author?: string
  file: string
  line: number
  endLine?: number
  severity: CommentSeverity
  body: string
}

export interface ReviewGuideStep {
  id: string
  title: string
  description: string
  files: string[]
  hunks: ReviewGuideHunkRef[]
  comments: ReviewGuideComment[]
}

export interface ReviewGuide {
  summary: string
  steps: ReviewGuideStep[]
}

export interface ReviewGuideArtifact {
  artifact: Artifact
  guide: ReviewGuide
}

/** Normalize a repo-relative path by converting backslashes and stripping leading `./` or `/`. */
export function normalizeGuidePath(path: string): string {
  return path.trim().replace(/\\/g, '/').replace(/^(?:\.\/|\/)+/, '')
}

/** Map raw severity strings (`error`/`critical`/`issue`, `warning`/`warn`, else `info`). */
export function normalizeSeverity(raw: unknown): CommentSeverity {
  if (typeof raw !== 'string') return 'info'
  const lower = raw.trim().toLowerCase()
  if (lower === 'error' || lower === 'critical' || lower === 'issue') return 'error'
  if (lower === 'warning' || lower === 'warn') return 'warning'
  return 'info'
}

function toLineNumber(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null
  const n = Math.trunc(v)
  return n >= 1 ? n : null
}

function parseJsonOrFenced(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].at(-1)?.[1]
    if (!fenced) return null
    try {
      return JSON.parse(fenced)
    } catch {
      return null
    }
  }
}

function parseHunkRef(raw: unknown): ReviewGuideHunkRef | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const file = typeof r.file === 'string' ? normalizeGuidePath(r.file) : ''
  if (!file) return null
  const startRaw = toLineNumber(r.startLine ?? r.start_line ?? r.line)
  if (startRaw === null) return null
  const endRaw = toLineNumber(r.endLine ?? r.end_line) ?? startRaw
  return {
    file,
    startLine: Math.min(startRaw, endRaw),
    endLine: Math.max(startRaw, endRaw)
  }
}

function parseComment(raw: unknown, fallbackId: string, fallbackFile?: string): ReviewGuideComment | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const rawFile = typeof r.file === 'string' ? normalizeGuidePath(r.file) : ''
  const file = rawFile || fallbackFile || ''
  if (!file) return null

  const rawBody = typeof r.body === 'string' ? r.body : typeof r.message === 'string' ? r.message : ''
  const body = rawBody.trim()
  if (!body) return null

  const line = toLineNumber(r.line ?? r.startLine ?? r.start_line)
  if (line === null) return null
  const endRaw = toLineNumber(r.endLine ?? r.end_line)
  const endLine = endRaw !== null ? Math.max(line, endRaw) : undefined

  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim() : fallbackId
  const author = typeof r.author === 'string' && r.author.trim() ? r.author.trim() : undefined

  return {
    id,
    ...(author ? { author } : {}),
    file,
    line,
    ...(endLine !== undefined && endLine > line ? { endLine } : {}),
    severity: normalizeSeverity(r.severity),
    body
  }
}

/**
 * Parse, validate, and normalize a review guide JSON artifact (or markdown fenced JSON block).
 * Returns `null` for non-guide payloads such as `tasks.json` arrays or unrelated JSON.
 */
export function parseReviewGuide(text: string): ReviewGuide | null {
  const data = parseJsonOrFenced(text)
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const root = data as Record<string, unknown>
  if (!Array.isArray(root.steps)) return null

  const summary = typeof root.summary === 'string' ? root.summary.trim() : ''
  const seenStepIds = new Set<string>()
  const seenCommentIds = new Set<string>()
  const steps: ReviewGuideStep[] = []

  for (let i = 0; i < root.steps.length; i++) {
    const item = root.steps[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const s = item as Record<string, unknown>

    const rawTitle = typeof s.title === 'string' ? s.title.trim() : ''
    const description = typeof s.description === 'string' ? s.description.trim() : ''

    const explicitFiles: string[] = []
    if (Array.isArray(s.files)) {
      for (const f of s.files) {
        if (typeof f === 'string') {
          const norm = normalizeGuidePath(f)
          if (norm && !explicitFiles.includes(norm)) explicitFiles.push(norm)
        }
      }
    }

    const hunks: ReviewGuideHunkRef[] = Array.isArray(s.hunks)
      ? s.hunks.map(parseHunkRef).filter((h): h is ReviewGuideHunkRef => h !== null)
      : []

    let baseStepId = typeof s.id === 'string' && s.id.trim() ? s.id.trim() : `step-${steps.length + 1}`
    if (seenStepIds.has(baseStepId)) {
      let suffix = 2
      while (seenStepIds.has(`${baseStepId}-${suffix}`)) suffix++
      baseStepId = `${baseStepId}-${suffix}`
    }

    const singleFileFallback = explicitFiles.length === 1 ? explicitFiles[0] : undefined
    const comments: ReviewGuideComment[] = []
    if (Array.isArray(s.comments)) {
      for (let j = 0; j < s.comments.length; j++) {
        const parsed = parseComment(s.comments[j], `${baseStepId}-comment-${j + 1}`, singleFileFallback)
        if (!parsed) continue
        let cid = parsed.id
        if (seenCommentIds.has(cid)) {
          let suffix = 2
          while (seenCommentIds.has(`${cid}-${suffix}`)) suffix++
          cid = `${cid}-${suffix}`
        }
        seenCommentIds.add(cid)
        comments.push({ ...parsed, id: cid })
      }
    }

    // Ignore completely empty step objects that carry no guide fields at all
    if (!rawTitle && !description && explicitFiles.length === 0 && hunks.length === 0 && comments.length === 0) {
      continue
    }

    seenStepIds.add(baseStepId)

    // Preserve explicit file ordering while ensuring files referenced in hunks/comments are included
    const files = [...explicitFiles]
    for (const h of hunks) {
      if (!files.includes(h.file)) files.push(h.file)
    }
    for (const c of comments) {
      if (!files.includes(c.file)) files.push(c.file)
    }

    steps.push({
      id: baseStepId,
      title: rawTitle || `Step ${steps.length + 1}`,
      description,
      files,
      hunks,
      comments
    })
  }

  if (steps.length === 0 && !summary) return null
  return { summary, steps }
}

/** Find all review guide artifacts, preferring `.json` artifacts and sorting newest `updated_at` first. */
export function findReviewGuideArtifacts(artifacts: readonly Artifact[]): ReviewGuideArtifact[] {
  const matches: ReviewGuideArtifact[] = []
  for (const artifact of artifacts) {
    if (/\.html?$/i.test(artifact.name)) continue
    const guide = parseReviewGuide(artifact.content)
    if (guide) matches.push({ artifact, guide })
  }
  const isJson = (name: string) => /\.json$/i.test(name)
  matches.sort((a, b) => {
    const aJson = isJson(a.artifact.name)
    const bJson = isJson(b.artifact.name)
    if (aJson !== bJson) return aJson ? -1 : 1
    return b.artifact.updated_at.localeCompare(a.artifact.updated_at) || b.artifact.id - a.artifact.id
  })
  return matches
}

/** Aggregate comment counts across a review guide or single step. */
export function countComments(comments: readonly ReviewGuideComment[]): {
  total: number
  errors: number
  warnings: number
  infos: number
} {
  let errors = 0
  let warnings = 0
  let infos = 0
  for (const c of comments) {
    if (c.severity === 'error') errors++
    else if (c.severity === 'warning') warnings++
    else infos++
  }
  return { total: comments.length, errors, warnings, infos }
}
