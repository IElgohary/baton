import type { ChildProcess, SpawnOptions } from 'node:child_process'
import type { ActivityAttribution, UsageObservation } from '../shared/analytics'
import { normalizeRequestedModel } from '../shared/analytics'
import type { HarnessUsageEvent } from './harnesses/usage'
import type { Attachment, Permission, SessionEvent } from '../shared/types'
import type { Harness, HarnessAttachment } from './harnesses/types'

export type Spawn = (bin: string, args: string[], opts: SpawnOptions) => ChildProcess

/** Instructions appended to a session's first turn: how the agent reports back. Harness-agnostic. */
export function protocol({ questions, inconclusive = false }: { questions: boolean; inconclusive?: boolean }): string {
  return `

---
How this session works (you are running inside a kanban app, not a chat):
- Keep working until this step is completely finished. Then end your final reply with a line containing only [DONE].
  If it cannot be done, end your reply with a line starting with [FAILED] followed by the reason.
${inconclusive ? '- If you cannot reach a verdict because evidence is missing, end with [INCONCLUSIVE] followed by what evidence is missing and why it prevents a verdict. This must be a nonempty explanation.' : ''}
${questions
    ? `- If you need a decision or information from the user, end your reply with a line containing only [QUESTION],
  followed by your question. Your session pauses until the user answers; the answer arrives as the next message.`
    : '- Nobody can answer questions in this step: make reasonable assumptions and state them.'}
- To save a document for the user and for later steps (plan, report, notes, diagram…), put it in your reply as:
<artifact name="plan.md">
…full content…
</artifact>
  Saving again with the same name replaces it. Artifacts are stored by the app, not in the repository.`
}

/** Sent when a turn ends without a marker (early reply, background work, blocked tool…). */
export const CONTINUE_PROMPT =
  'Continue working on this step. If background tasks or subagents are still running, wait for them and use their results. ' +
  'When everything is finished, end your reply with a line containing only [DONE] ([FAILED] <reason> if it cannot be done, ' +
  'or [QUESTION] followed by your question if you need the user and questions are allowed).'

export type Marker = { type: 'done' | 'failed' | 'question' | 'inconclusive'; text: string }

/** The [DONE] / [FAILED] / [QUESTION] marker at the end of a reply; null if there is none yet. */
export function markerOf(response: string): Marker | null {
  const trimEnd = (s: string) => s.replace(/[`*_\s]+$/, '')
  const t = trimEnd(response.trim())
  // Markers are protocol only when used as a terminal marker, never when quoted or
  // explicitly discussed. Inconclusive is also accepted inline for existing reviewers.
  const discussed = (i: number, marker: string) => {
    const before = t.slice(Math.max(0, i - 48), i)
    const after = t.slice(i + marker.length, i + marker.length + 24)
    return /["'“‘][^\n]*$/.test(before) || /^["'”’]/.test(after)
      || /\b(?:the|a|an|literal|example|marker|word|use|write|say|return|emit|report)\s*$/i.test(before)
  }
  const occurrences = (marker: string) => [...t.matchAll(new RegExp(`\\[${marker}\\]`, 'g'))]
    .filter((m) => !discussed(m.index!, m[0]))
  const done = occurrences('DONE').at(-1)
  if (done && t.slice(done.index! + 6).trim() === '') return { type: 'done', text: trimEnd(t.slice(0, done.index!)).trim() }
  const inconclusive = occurrences('INCONCLUSIVE').at(-1)
  const failed = occurrences('FAILED').at(-1)
  const question = occurrences('QUESTION').at(-1)
  const last = [inconclusive, failed, question].filter(Boolean).sort((a, b) => a!.index! - b!.index!).at(-1)
  if (last?.[0] === '[INCONCLUSIVE]') {
    const i = last.index!
    return { type: 'inconclusive', text: [t.slice(0, i).trim(), t.slice(i + 14).replace(/^[\s:*`_]+/, '').trim()].filter(Boolean).join('\n') }
  }
  if (last?.[0] === '[FAILED]') {
    const f = last.index!
    if (!t.slice(f).includes('\n')) return { type: 'failed', text: [t.slice(0, f).trim(), t.slice(f + 8).trim()].filter(Boolean).join('\n') || 'Agent reported failure' }
  }
  const q = last?.[0] === '[QUESTION]' ? last.index! : -1
  if (q >= 0) {
    // The question usually follows the marker, but models also write it first and end with a bare [QUESTION].
    const after = t.slice(q + 10).replace(/^[\s:*`_]+/, '').trim()
    const question = after || trimEnd(t.slice(0, q)).trim()
    if (question) return { type: 'question', text: question }
  }
  return null
}

const ARTIFACT = /<artifact\s+name\s*=\s*"([^"]+)"\s*>\n?([\s\S]*?)\n?<\/artifact>/g
const safeName = (n: string) => n.trim().replace(/[^\w.-]+/g, '-').slice(0, 100) || 'artifact'

/** Pull `<artifact name="…">…</artifact>` blocks out of a reply; the rest keeps a `[artifact: name]` stub. */
export function extractArtifacts(text: string): { artifacts: { name: string; content: string }[]; rest: string } {
  const artifacts = [...text.matchAll(ARTIFACT)].map((m) => ({ name: safeName(m[1]), content: m[2] }))
  return { artifacts, rest: text.replace(ARTIFACT, (_, n: string) => `[artifact: ${safeName(n)}]`) }
}

const killGroup = (pid: number | undefined, signal: NodeJS.Signals) => {
  if (pid) try { process.kill(-pid, signal) } catch { /* already gone */ }
}

/** Everything a session needs to turn a harness usage event into a persisted, attributed observation. */
export interface SessionUsageContext {
  /** Board/activity identity: ticket chat, epic session or PR review. */
  attribution: ActivityAttribution
  /** Baton's run row; `null` for epic sessions and review-guide sessions that have none. */
  runId: number | null
  /** The model Baton asked for (kept when the harness does not resolve one). */
  requestedModel: string | null
  /** Harness version from `probe`, when known. */
  harnessVersion?: string | null
  /**
   * Allocate the durable 1-based attempt for this process. Called once when the harness session id becomes
   * known (or with `null` when it never does). A resumed session must get the next attempt, not `1` again.
   */
  allocateAttempt: (sessionId: string | null) => number
  /** Persist one observation. Synchronous: usage must not wait for the session/turn to finish. */
  onObservation: (observation: UsageObservation) => void
}

/** A caller callback (onEvent/onArtifact/onSessionId/onDone) must never take the process down. */
const safe = <T>(what: string, fn: () => T, fallback: T): T => {
  try {
    return fn()
  } catch (e) {
    console.error(`session ${what} callback failed:`, e)
    return fallback
  }
}

export interface SessionSpec {
  harness: Harness
  bin: string
  cwd: string
  model: string
  permission: Permission
  /** Harness session id to continue. */
  resume?: string
  /** Extra directories the harness may read (e.g. task/epic attachments). */
  addDirs?: string[]
  firstTurn: string
  continuePrompt?: string
  /** Photos and documents sent on the first turn. */
  firstTurnAttachments?: HarnessAttachment[]
  maxTurns: number
  /** Kill the session after this many minutes without output. */
  idleTimeoutMin: number
  spawn: Spawn
  onEvent: (e: SessionEvent) => void
  onSessionId: (id: string) => void
  onArtifact: (a: { name: string; content: string }) => void
  approve?: (prompt: { message: string; detail?: string }, signal: AbortSignal) => Promise<boolean>
  /** Before accepting [DONE]: return a message to send back instead (e.g. a required artifact is invalid). */
  onDone?: (summary: string) => string | null
  /** When set, harness usage events are enriched with attribution/identity and persisted immediately. */
  usage?: SessionUsageContext
}

/** A stable collection snapshot for observations handed to a sink; the database replaces it with persisted state. */
const UNCLASSIFIED_COLLECTION = { status: 'unknown', coverage: 'pre_collection' } as const

/**
 * Drive one harness session: send the first turn, keep it going with CONTINUE_PROMPT until the
 * agent replies with a marker (or maxTurns), then close stdin so the process exits.
 * `result` resolves once the process is gone. A question ends the session too (it's resumable).
 */
export function startSession(s: SessionSpec): { kill: (reason: string) => void; forceKill: () => void; result: Promise<Marker> } {
  /** When this process started: used as `sessionStartedAt` and as a stable fallback for an untimestamped event. */
  const sessionStartedAt = new Date().toISOString()
  const requestedModel = normalizeRequestedModel(s.usage?.requestedModel)
  let harnessSessionId: string | undefined = s.resume
  let attempt: number | undefined
  let attemptSessionId: string | null | undefined
  /** Allocate once per session process: a replayed id must not bump the attempt again. */
  const attemptFor = (sessionId: string | null): number => {
    if (attempt !== undefined && attemptSessionId === sessionId) return attempt
    attempt = s.usage?.allocateAttempt(sessionId) ?? 1
    attemptSessionId = sessionId
    return attempt
  }
  const recordUsage = (u: HarnessUsageEvent) => {
    const ctx = s.usage
    if (!ctx) return
    const sessionId = harnessSessionId ?? u.sessionId ?? null
    try {
    const observation: UsageObservation = {
      schemaVersion: 1,
      event: 'usage_observation',
      identity: {
        eventId: u.eventId,
        sessionId,
        runId: ctx.runId,
        attempt: attemptFor(sessionId)
      },
      attribution: ctx.attribution,
      model: {
        provider: u.model.provider,
        requestedModel: u.model.requestedModel ?? requestedModel,
        resolvedModel: u.model.resolvedModel
      },
      tokens: u.tokens,
      semantics: u.semantics,
      charge: u.charge,
      billingBasis: u.billingBasis,
      timestamps: {
        // A harness that omits a timestamp gets the process start, not `now()`: a replay stays deduplicable.
        observedAt: u.observedAt ?? sessionStartedAt,
        sessionStartedAt,
        collectedAt: new Date().toISOString(),
        durationMs: u.durationMs
      },
      collection: UNCLASSIFIED_COLLECTION,
      harness: { id: s.harness.id, version: ctx.harnessVersion ?? null }
    }
      ctx.onObservation(observation)
    } catch (e) {
      // Usage accounting must never take down the agent session; the transcript keeps a trace.
      safe('onEvent', () => s.onEvent({ kind: 'info', text: `Could not record usage: ${e instanceof Error ? e.message : String(e)}` }), undefined)
    }
  }

  const opts = { model: s.model, permission: s.permission, resume: s.resume, addDirs: s.addDirs }
  const parser = s.harness.parser(opts)
  const child = s.spawn(s.bin, s.harness.sessionArgs(opts), {

    cwd: s.cwd,
    env: { ...process.env, ...s.harness.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: true // own process group, so kill(-pid) takes its children too
  })
  child.stdin!.on('error', () => { /* process died; 'close' reports it */ })
  // A resumed process is an attempt even before its harness echoes the session id: persist it now.
  if (s.usage && s.resume) {
    attempt = s.usage.allocateAttempt(s.resume)
    attemptSessionId = s.resume
  }

  let killReason: string | null = null
  let exited = false
  const approvals = new Map<string | number, AbortController>()
  const closeApprovals = () => {
    for (const pending of approvals.values()) pending.abort()
    approvals.clear()
  }
  child.on('exit', () => { exited = true; closeApprovals() })
  const kill = (reason: string) => {
    killReason ??= reason
    closeApprovals()
    if (exited) return // pid may already belong to another process
    killGroup(child.pid, 'SIGTERM')
    setTimeout(() => { if (!exited) killGroup(child.pid, 'SIGKILL') }, 5000).unref()
  }

  const idleMin = Math.max(1, s.idleTimeoutMin)
  const idleMs = Math.min(idleMin * 60_000, 2 ** 31 - 1) // setTimeout's max delay
  let idle: NodeJS.Timeout | undefined
  const touch = () => {
    clearTimeout(idle)
    idle = setTimeout(() => kill(`No output for ${idleMin} min — killed`), idleMs)
  }

  const toPublic = (a: HarnessAttachment): Attachment => a.attachment ?? {
    id: a.id, task_id: null, epic_id: null, scope: 'message',
    name: a.name, mime_type: a.mimeType, size: a.size, created_at: ''
  }

  let turns = 0
  let turnText = '' // everything the agent wrote this turn (artifacts may be in any message)
  let outcome: Marker | null = null
  const send = (text: string, attachments?: HarnessAttachment[]) => {
    turns++
    turnText = ''
    safe('onEvent', () => s.onEvent({ kind: 'user', text, ...(attachments?.length ? { attachments: attachments.map(toPublic) } : {}) }), undefined)
    for (const l of parser.turn ? parser.turn(text, attachments) : [s.harness.encodeTurn!(text, attachments)]) child.stdin!.write(l + '\n')
    touch()
  }
  const end = (o: Marker) => {
    if (outcome) return
    outcome = o
    closeApprovals()
    if (o.type === 'question') safe('onEvent', () => s.onEvent({ kind: 'question', text: o.text }), undefined)
    child.stdin!.end()
    setTimeout(() => { if (!exited) killGroup(child.pid, 'SIGTERM') }, 30_000).unref()
  }
  const onTurnEnd = (e: Extract<SessionEvent, { kind: 'turn_end' }>) => {
    if (outcome || killReason) return
    closeApprovals()
    // Artifacts may be in streamed messages or only in the final reply: take both, last version per name.
    const saved = new Map(extractArtifacts(turnText + '\n' + e.response).artifacts.map((x) => [x.name, x]))
    for (const x of saved.values()) {
      safe('onArtifact', () => s.onArtifact(x), undefined)
      safe('onEvent', () => s.onEvent({ kind: 'artifact', name: x.name }), undefined)
    }
    if (!e.ok && e.error) return end({ type: 'failed', text: e.error })
    const m = markerOf(extractArtifacts(e.response).rest || extractArtifacts(turnText).rest)
    if (m?.type === 'inconclusive' && !m.text.trim()) {
      if (turns >= s.maxTurns) return end({ type: 'failed', text: `Missing-evidence explanation was not provided within the ${s.maxTurns}-turn limit.` })
      return send('Please report what evidence is missing and why it prevents you from reaching a verdict, then end with [INCONCLUSIVE] followed by that explanation.')
    }
    const fix = m?.type === 'done' && turns < s.maxTurns && s.onDone
      ? safe('onDone', () => s.onDone!(m.text), null)
      : null
    if (fix) return send(fix)
    if (m) return end(m)
    if (turns >= s.maxTurns) {
      return end({ type: 'failed', text: `Not finished after ${turns} turns. Last reply:\n${e.response.trim() || '(empty)'}` })
    }
    send(s.continuePrompt ?? CONTINUE_PROMPT)
  }

  let buf = ''
  const onLine = (l: string) => {
    if (!l.trim()) return
    for (const e of parser.line(l)) {
      if (e.kind === 'session') {
        harnessSessionId = e.id
        attemptFor(e.id) // allocate now: the attempt must be durable even if no usage is ever reported
        safe('onSessionId', () => s.onSessionId(e.id), undefined)
        continue
      }
      if (e.kind === 'usage') { recordUsage(e.usage); continue }
      if (e.kind === 'reply') { if (!outcome) child.stdin!.write(e.line + '\n'); continue }
      if (e.kind === 'approval_resolved') {
        approvals.get(e.id)?.abort()
        approvals.delete(e.id)
        continue
      }
      if (e.kind === 'approval') {
        if (exited || outcome || killReason || approvals.has(e.id)) continue
        const pending = new AbortController()
        approvals.set(e.id, pending)
        const respond = (action: 'accept' | 'decline' | 'cancel') => {
          if (pending.signal.aborted) return
          approvals.delete(e.id)
          child.stdin!.write(e.reply(action) + '\n')
          safe('onEvent', () => s.onEvent({ kind: 'info', text: `Computer Use approval: ${action}` }), undefined)
          touch()
        }
        void Promise.resolve().then(async () => {
          if (pending.signal.aborted || !s.approve) return 'cancel' as const
          return await s.approve(e, pending.signal) ? 'accept' as const : 'decline' as const
        }).then(respond, () => respond('cancel'))
        continue
      }
      if (e.kind === 'text') turnText += e.text
      // A throwing onEvent must not skip the turn_end handling below, or the session would hang.
      safe('onEvent', () => s.onEvent(e), undefined)
      if (e.kind === 'turn_end') onTurnEnd(e)
    }
  }
  child.stdout!.setEncoding('utf8').on('data', (chunk: string) => {
    touch()
    buf += chunk
    const lines = buf.split('\n')
    buf = lines.pop()!
    lines.forEach(onLine)
  })
  let stderr = ''
  child.stderr!.setEncoding('utf8').on('data', (chunk: string) => {
    touch()
    if (stderr.length < 64_000) stderr += chunk
    safe('onEvent', () => s.onEvent({ kind: 'info', text: chunk.trimEnd() }), undefined)
  })

  for (const line of parser.startup ?? []) child.stdin!.write(line + '\n')
  const permissionNote = s.harness.promptNote?.(s.permission) ?? ''
  send(permissionNote ? `${permissionNote.trim()}\n\n${s.firstTurn}` : s.firstTurn, s.firstTurnAttachments)
  const result = new Promise<number | null>((resolve) => {
    child.on('error', (e) => { stderr += e.message; resolve(null) })
    child.on('close', (c) => resolve(c))
    // 'close' waits for every holder of the pipes; a helper the CLI left running can hold them forever.
    child.on('exit', () => setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy() }, 3000).unref())
  }).then((code): Marker => {
    exited = true
    closeApprovals()
    clearTimeout(idle)
    onLine(buf)
    return outcome ?? {
      type: 'failed',
      text: killReason ?? (stderr.trim() || `Session ended (exit code ${code}) before the step was finished`)
    }
  })
  /** SIGKILL right now (app quitting: the delayed SIGKILL in kill() would never fire). */
  const forceKill = () => {
    closeApprovals()
    if (!exited) killGroup(child.pid, 'SIGKILL')
  }
  return { kill, forceKill, result }
}
