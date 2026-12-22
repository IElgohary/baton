import type { Breakdown, DraftTask, NotifyKind, PushEvent } from '../shared/types'
import { join } from 'node:path'
import { buildEpicSessionAttribution } from '../shared/analytics'
import { dedupeAttachments, formatAttachmentsSection, formatUserTurn, type Attachments } from './attachments'
import type { Db } from './db'
import type { Git } from './git'
import type { Harness, HarnessAttachment } from './harnesses/types'
import { protocol, startSession, type Marker, type Spawn } from './session'

export interface BreakdownDeps {
  db: Db
  harnesses: Harness[]
  resolveBin: (harnessId: string) => string | null
  spawn: Spawn
  push: (e: PushEvent) => void
  git: Pick<Git, 'checkoutBase' | 'removeWorktree'>
  /** Planning sessions run in `<worktreeRoot>/<board>/epic-<id>`, a checkout of the board's base branch. */
  worktreeRoot: string
  /** Persistent attachment store (optional in unit tests). */
  attachments?: Attachments
  /** Desktop notification when an epic session asks a question, finishes, or fails. */
  notify?: (kind: NotifyKind, title: string, body: string) => void
}

export const DRAFT_ARTIFACT = 'tasks.json'
export const EPIC_ARTIFACT = 'epic.md'

/** Tells a planning session which documents the epic already has, and that it may save more. */
export function epicDocsNote(names: string[]): string {
  const have = names.length ? `The epic already has these documents: ${names.join(', ')}. Read the ones you need before planning.\n\n` : ''
  return `${have}Any other artifact you save in this session (for example design.md) is stored with the epic and stays available to its tasks.`
}

export function breakdownPrompt(title: string, description: string, docs: string[] = []): string {
  return `Break this epic down into tasks for a kanban board.

Epic: ${title}

${description}

${epicDocsNote(docs)}

Investigate the repository as needed, then save an artifact named ${DRAFT_ARTIFACT} containing a JSON array of tasks:
[{"title": "…", "description": "…", "blockedBy": [<0-based indexes of EARLIER tasks in this array that must be finished first>]}]

Each task must be small enough for one agent to plan, build and review on its own branch. Give each a clear, testable
description. List tasks in the order they should be done; blockedBy may only point to earlier tasks.

A task's agent sees only its own description and the epic description, not the epic's documents. So write into each
task description everything from them that this task needs (the relevant findings, decisions, file names, copied
excerpts, not the whole document). Where the task may need more, name the document (for example "see design.md,
section Navigation"): the agent can open it on demand.`
}

export function brainstormPrompt(title: string, description: string, docs: string[] = []): string {
  return `Help the user define an epic for a kanban board through a focused conversation.

Epic: ${title}

${description.trim() || '(No description yet — work out the details with the user.)'}

${epicDocsNote(docs)}

Investigate the repository as needed so your questions are grounded in the real codebase. Ask the user clarifying
questions one round at a time using [QUESTION] to define the epic's goals, scope, and acceptance criteria. Ask only
what you need and wait for the answer before asking the next question.

When enough detail has been gathered, save the final epic specification as an artifact named ${EPIC_ARTIFACT}:
<artifact name="${EPIC_ARTIFACT}">
…the epic's goals, scope, what is out of scope, and acceptance criteria…
</artifact>

If the work needs a longer document (a design, an audit, research notes), save it as its own artifact, such as
design.md, and mention it in the specification instead of pasting it in. Then end with [DONE].`
}

/** Drop rows without a title and remap blockedBy to the new positions (earlier tasks only, no duplicates). */
export function compactDraft(rows: DraftTask[]): DraftTask[] {
  const newIndex = new Map<number, number>()
  rows.forEach((t, i) => { if (t.title.trim()) newIndex.set(i, newIndex.size) })
  return rows.flatMap((t, i) => {
    const me = newIndex.get(i)
    if (me === undefined) return []
    const blockedBy = [...new Set(t.blockedBy.map((b) => newIndex.get(b)).filter((b): b is number => b !== undefined && b < me))]
    return [{ title: t.title.trim(), description: t.description.trim(), blockedBy }]
  })
}

/** Parse and sanitize a proposed task list. Returns null if it isn't a non-empty task array. */
export function parseDraft(text: string): DraftTask[] | null {
  let data: unknown
  try { data = JSON.parse(text) } catch {
    const fenced = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].at(-1)?.[1]
    if (!fenced) return null
    try { data = JSON.parse(fenced) } catch { return null }
  }
  if (!Array.isArray(data)) return null
  const tasks = compactDraft(data.map((t) => {
    const r = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>
    return {
      title: typeof r.title === 'string' ? r.title : '',
      description: typeof r.description === 'string' ? r.description : '',
      blockedBy: Array.isArray(r.blockedBy) ? r.blockedBy.filter((b): b is number => Number.isInteger(b)) : []
    }
  }))
  return tasks.length ? tasks : null
}

/** Why a proposed task list can't be used, in words the agent can act on. */
export function draftProblem(text: string): string {
  try { JSON.parse(text) } catch (e) {
    return `it is not valid JSON (${(e as Error).message}). Escape double quotes inside strings as \\"`
  }
  return 'it must be a non-empty JSON array of tasks, each with a "title"'
}

type Mode = 'breakdown' | 'brainstorm'
type Qa = { question: string; answer: string; attachments: HarnessAttachment[] }

interface EpicSession extends Breakdown {
  mode: Mode
  kill?: (reason: string) => void
  forceKill?: () => void
  sessionId: string | null
  harnessId: string
  model: string
  /** The prompt sent on the first turn (before the harness note and protocol), reused when no session id exists. */
  promptBase: string
  /** Attachments present when the session started. */
  epicAttachments: HarnessAttachment[]
  /** Questions and answers so far, for continuing without a resumable harness session. */
  qaHistory: Qa[]
  /** Latest usable tasks.json content. */
  draft: DraftTask[] | null
  /** Why the latest tasks.json artifact was rejected. */
  draftProblem: string
  /** Latest epic.md content saved by a brainstorm session. */
  epicArtifact: string | null
  /** A message after the first session finished: it continues the chat, so nothing has to be saved again. */
  followUp: boolean
  /** This turn saved a tasks.json / epic.md. */
  draftTouched: boolean
  epicFresh: boolean
  /** Set when we kill the session: its result is then ignored, even if the agent had already finished. */
  stopped: string | null
  repo: string
  /** The session's checkout of the board's base branch; kept while it waits for an answer (resume needs the same dir). */
  cwd: string
}

/**
 * "Break down" and brainstorm sessions: one read-only agent session per epic, in a fresh checkout of the board's base
 * branch (not the user's main checkout, which may be on any branch). State in memory.
 */
export function createBreakdowns(d: BreakdownDeps) {
  const state = new Map<number, EpicSession>()
  const changed = () => d.push({ type: 'changed' })
  const modeLabel = (mode: Mode) => (mode === 'brainstorm' ? 'Brainstorm' : 'Breakdown')

  /** The session is over (not just paused on a question): delete its checkout. */
  const cleanup = (s: EpicSession) => { d.git.removeWorktree(s.repo, s.cwd).catch(() => {}) }

  /** Keep the chat so it can be resumed after a restart. */
  function persist(epicId: number, s: EpicSession) {
    if (!d.db.getEpic(epicId)) return
    d.db.saveEpicSession({ epic_id: epicId, mode: s.mode, harness: s.harnessId, model: s.model, session_id: s.sessionId, events: s.events })
  }

  function fail(epicId: number, s: EpicSession, e: unknown) {
    cleanup(s)
    s.running = false
    s.question = null
    s.error = e instanceof Error ? e.message : String(e)
    persist(epicId, s)
    const cur = !s.stopped ? d.db.getEpic(epicId) : undefined
    if (cur) {
      d.db.setEpicState(epicId, { attention: 'failed' })
      d.notify?.('epic', `${modeLabel(s.mode)} failed: ${cur.title}`, s.error)
    }
    changed()
  }

  /** Continue a session with the user's answer, falling back to the whole Q&A history when it can't be resumed. */
  function answerTurn(s: EpicSession, answer: string, msgAtts: HarnessAttachment[]): { text: string; attachments: HarnessAttachment[] } {
    if (s.sessionId) return { text: formatUserTurn(answer, msgAtts), attachments: msgAtts }
    const history = s.qaHistory.length
      ? `\n\nHere is the conversation so far:\n${s.qaHistory.map((x, i) =>
        `Q${i + 1}: ${x.question}\nA${i + 1}: ${formatUserTurn(x.answer, x.attachments)}`).join('\n\n')}`
      : ''
    const harness = d.harnesses.find((h) => h.id === s.harnessId)
    return {
      text: s.promptBase + history + (harness?.promptNote?.('read') ?? '') + protocol({ questions: true }),
      attachments: dedupeAttachments(s.epicAttachments, ...s.qaHistory.map((x) => x.attachments))
    }
  }

  /** Start one read-only turn and route its result back into the epic's session state. */
  function launch(epicId: number, s: EpicSession, firstTurn: string, resume?: string, firstTurnAttachments?: HarnessAttachment[]) {
    const harness = d.harnesses.find((h) => h.id === s.harnessId)
    if (!harness) return fail(epicId, s, new Error(`Unknown harness "${s.harnessId}"`))
    const bin = d.resolveBin(harness.id)
    if (!bin) return fail(epicId, s, new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`))
    const epic = d.db.getEpic(epicId)
    if (!epic) return fail(epicId, s, new Error(`Epic ${epicId} not found`))
    const settings = d.db.getSettings()
    s.draftTouched = false
    s.epicFresh = false
    const record = (event: Breakdown['events'][number]) => {
      s.events.push(event)
      d.push({ type: 'breakdown', epicId, event })
    }

    let session: ReturnType<typeof startSession>
    try {
      session = startSession({
        harness, bin, cwd: s.cwd, model: s.model, permission: 'read',
        resume,
        addDirs: d.attachments?.readDirs(null, epicId),
        firstTurn,
        firstTurnAttachments,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        onEvent: record,
        onSessionId: (id) => { s.sessionId = id },
        onArtifact: (a) => {
          if (s.mode === 'brainstorm' && a.name === EPIC_ARTIFACT) {
            s.epicArtifact = a.content
            s.epicFresh = true
            return
          }
          if (a.name === DRAFT_ARTIFACT) {
            if (s.mode !== 'breakdown' && !s.followUp) return
            s.draftTouched = true
            s.draft = parseDraft(a.content)
            if (!s.draft) s.draftProblem = draftProblem(a.content)
            return
          }
          // Anything else is a document for the epic (design.md…): keep it where the epic's tasks can read it.
          if (d.db.getEpic(epicId)) { d.db.saveEpicArtifact(epicId, a.name, a.content); changed() }
        },
        // Models sometimes write broken JSON or forget the artifact: tell the agent, in the same session.
        onDone: (summary) => {
          if (s.followUp && s.mode === 'brainstorm') return null // a chat reply: the spec was saved before
          if (s.followUp && !s.draftTouched) return null
          if (s.mode === 'brainstorm') {
            // Only epic.md counts: a closing remark ("All set!") must not replace the description.
            return s.epicArtifact?.trim()
              ? null
              : `The epic specification is still missing. Save the goals, scope, and acceptance criteria as ` +
                `<artifact name="${EPIC_ARTIFACT}">…</artifact>, then end with [DONE].`
          }
          s.draft ??= parseDraft(summary)
          return s.draft
            ? null
            : `The ${DRAFT_ARTIFACT} artifact can't be used: ${s.draftProblem}. Save the complete corrected list again as ` +
              `<artifact name="${DRAFT_ARTIFACT}">…</artifact>, then end with [DONE].`
        },
        usage: {
          attribution: buildEpicSessionAttribution({ boardId: epic.board_id, epicId, mode: s.mode }),
          runId: null,
          requestedModel: s.model,
          allocateAttempt: (sessionId) => d.db.allocateUsageAttempt(sessionId),
          onObservation: (observation) => { d.db.recordUsageObservation(observation) }
        }
      })
    } catch (e) { return fail(epicId, s, e) }
    s.stopped = null
    s.kill = (reason) => { s.stopped ??= reason; session.kill(reason) }
    s.forceKill = session.forceKill
    changed()

    session.result.then((m: Marker) => {
      if (s.stopped) m = { type: 'failed', text: s.stopped }
      if (m.type !== 'question') cleanup(s)
      const cur = d.db.getEpic(epicId)
      if (m.type === 'question') {
        // Keep the session (and its id) in memory: the user's answer resumes it.
        s.question = m.text
        s.error = null
        s.running = false
        if (cur) {
          d.db.setEpicState(epicId, { attention: 'question' })
          d.notify?.('question', `Question: ${cur.title}`, m.text)
        }
      } else if (m.type === 'done') {
        s.question = null
        s.running = false
        if (s.followUp && (s.mode === 'brainstorm' ? !s.epicFresh : !s.draftTouched)) {
          // A chat reply that changed nothing the epic keeps (no new spec or task list).
          if (cur) {
            d.db.setEpicState(epicId, { attention: 'done' })
            d.notify?.('epic', `Reply ready: ${cur.title}`, m.text)
          }
        } else if (s.mode === 'breakdown') {
          s.draft ??= parseDraft(m.text)
          if (!s.draft) {
            s.error = `The agent finished without a usable ${DRAFT_ARTIFACT}: ${s.draftProblem}.`
            if (cur) {
              d.db.setEpicState(epicId, { attention: 'failed' })
              d.notify?.('epic', `Breakdown failed: ${cur.title}`, s.error)
            }
          } else if (cur) {
            d.db.setEpicDraft(epicId, s.draft)
            d.db.setEpicState(epicId, { attention: 'done' })
            d.notify?.('epic', `Breakdown ready: ${cur.title}`, `${s.draft.length} proposed ${s.draft.length === 1 ? 'task' : 'tasks'}`)
          }
        } else {
          const description = s.epicArtifact?.trim()
          if (!description) {
            s.error = `The agent finished without saving a usable ${EPIC_ARTIFACT} specification.`
            if (cur) {
              d.db.setEpicState(epicId, { attention: 'failed' })
              d.notify?.('epic', `Brainstorm failed: ${cur.title}`, s.error)
            }
          } else if (cur) {
            d.db.updateEpic(epicId, { description })
            d.db.setEpicState(epicId, { attention: 'done' })
            d.notify?.('epic', `Brainstorm done: ${cur.title}`, description)
          }
        }
      } else {
        s.error = m.text
        s.question = null
        s.running = false
        if (!s.stopped && cur) {
          d.db.setEpicState(epicId, { attention: 'failed' })
          d.notify?.('epic', `${modeLabel(s.mode)} failed: ${cur.title}`, m.text)
        }
      }
      persist(epicId, s)
      changed()
    }).catch((e) => fail(epicId, s, e))
  }

  function start(epicId: number, harnessId: string, model: string, mode: Mode) {
    if (state.get(epicId)?.running) throw new Error('A session is already running for this epic')
    if (state.get(epicId)?.question) throw new Error('The agent is waiting for an answer: answer or discard its question first')
    const epic = d.db.getEpic(epicId)
    if (!epic) throw new Error(`Epic ${epicId} not found`)
    if (mode === 'breakdown' && !epic.description.trim()) throw new Error('Write a description for the epic first')
    const harness = d.harnesses.find((h) => h.id === harnessId)
    if (!harness) throw new Error(`Unknown harness "${harnessId}"`)
    if (!d.resolveBin(harness.id)) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)
    const { board } = d.db.getBoard(epic.board_id)
    const epicAttachments = d.attachments?.resolveEpic(epicId) ?? []
    const attSection = formatAttachmentsSection('Attached files for this epic', epicAttachments)
    const docs = d.db.listEpicArtifacts(epicId).map((a) => a.name)
    const basePrompt = mode === 'brainstorm' ? brainstormPrompt(epic.title, epic.description, docs) : breakdownPrompt(epic.title, epic.description, docs)
    const promptBase = attSection ? `${basePrompt}\n\n${attSection}` : basePrompt

    const s: EpicSession = {
      running: true, events: [], error: null, question: null, mode,
      sessionId: null, harnessId: harness.id, model,
      promptBase, epicAttachments,
      qaHistory: [], draft: null, draftProblem: 'it was not saved', epicArtifact: null, followUp: false, draftTouched: false, epicFresh: false, stopped: null,
      repo: board.repo_path, cwd: join(d.worktreeRoot, String(board.id), `epic-${epicId}`)
    }
    state.set(epicId, s)
    d.db.setEpicState(epicId, { attention: null })
    changed()
    // A failed checkout (e.g. the fetch) shows as the epic's error; starting again retries it.
    d.git.checkoutBase(board.repo_path, board.base_branch, s.cwd).then(() => {
      if (s.stopped) return fail(epicId, s, new Error(s.stopped))
      recordStarted(epicId, s, harness, board.base_branch)
      launch(epicId, s, s.promptBase + (harness.promptNote?.('read') ?? '') + protocol({ questions: true }), undefined, s.epicAttachments)
    }, (e) => fail(epicId, s, e))
  }

  function recordStarted(epicId: number, s: EpicSession, harness: Harness, base: string) {
    const event: Breakdown['events'][number] = {
      kind: 'info',
      text: `Started ${harness.name} ${s.mode === 'brainstorm' ? 'brainstorm' : 'breakdown'} session · ${s.model || 'default model'} · read-only · ${base} · ${s.cwd}`
    }
    s.events.push(event)
    d.push({ type: 'breakdown', epicId, event })
  }

  return {
    get(epicId: number): Breakdown {
      const s = state.get(epicId)
      if (s) return { running: s.running, events: s.events, error: s.error, question: s.question, mode: s.mode, hasSession: true, harness: s.harnessId, model: s.model }
      const saved = d.db.getEpicSession(epicId)
      return saved
        ? { running: false, events: saved.events, error: null, question: null, mode: saved.mode, hasSession: true, harness: saved.harness, model: saved.model }
        : { running: false, events: [], error: null, question: null, hasSession: false }
    },

    /**
     * Continue the epic's chat with a new message, after the session finished (or the app restarted): the harness
     * session is resumed in a fresh checkout. Without one to resume, the earlier conversation is replayed in the prompt.
     */
    send(epicId: number, text: string, attachmentIds: number[] = []) {
      const live = state.get(epicId)
      if (live?.running) throw new Error('A session is already running for this epic')
      if (live?.question) throw new Error('The agent is waiting for an answer: answer or discard its question first')
      const message = text.trim()
      if (!message && !attachmentIds.length) throw new Error('Write a message first')
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      const saved = live ? undefined : d.db.getEpicSession(epicId)
      if (!live && !saved) throw new Error('This epic has no chat yet: start a brainstorm or a breakdown first')
      const harnessId = live?.harnessId ?? saved!.harness
      const harness = d.harnesses.find((h) => h.id === harnessId)
      if (!harness) throw new Error(`Unknown harness "${harnessId}"`)
      if (!d.resolveBin(harness.id)) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)
      const { board } = d.db.getBoard(epic.board_id)
      const epicAttachments = d.attachments?.resolveEpic(epicId) ?? []
      const msgAtts = attachmentIds.length && d.attachments
        ? d.attachments.promote(attachmentIds, { kind: 'epic', id: epicId }).harnessItems
        : []
      const mode = live?.mode ?? saved!.mode
      const docs = d.db.listEpicArtifacts(epicId).map((a) => a.name)
      const basePrompt = mode === 'brainstorm' ? brainstormPrompt(epic.title, epic.description, docs) : breakdownPrompt(epic.title, epic.description, docs)
      const attSection = formatAttachmentsSection('Attached files for this epic', epicAttachments)
      const s: EpicSession = live ?? {
        running: true, events: saved!.events, error: null, question: null, mode,
        sessionId: saved!.session_id, harnessId, model: saved!.model,
        promptBase: attSection ? `${basePrompt}\n\n${attSection}` : basePrompt, epicAttachments,
        qaHistory: [], draft: null, draftProblem: 'it was not saved', epicArtifact: null, followUp: true, draftTouched: false, epicFresh: false, stopped: null,
        repo: board.repo_path, cwd: join(d.worktreeRoot, String(board.id), `epic-${epicId}`)
      }
      s.followUp = true
      s.running = true
      s.error = null
      s.stopped = null
      s.kill = undefined
      s.forceKill = undefined
      s.qaHistory.push({ question: '(follow-up)', answer: message, attachments: msgAtts })
      state.set(epicId, s)
      d.db.setEpicState(epicId, { attention: null })
      const sessionId = s.sessionId
      changed()
      const history = sessionId ? '' : `\n\nThe conversation so far:\n${s.events.flatMap((e) =>
        e.kind === 'user' ? [`User: ${e.text}`] : e.kind === 'turn_end' && e.response ? [`You: ${e.response}`] : []).join('\n\n')}`
      const turn = (sessionId ? '' : s.promptBase + history + '\n\nThe user\'s new message:\n') + formatUserTurn(message, msgAtts)
      const rules = harness.promptNote?.('read') ?? ''
      d.git.checkoutBase(board.repo_path, board.base_branch, s.cwd).then(() => {
        if (s.stopped) return fail(epicId, s, new Error(s.stopped))
        launch(epicId, s, turn + rules + protocol({ questions: true }), sessionId ?? undefined, sessionId ? msgAtts : dedupeAttachments(epicAttachments, msgAtts))
      }, (e) => fail(epicId, s, e))
    },

    start(epicId: number, harnessId: string, model: string) {
      start(epicId, harnessId, model, 'breakdown')
    },

    /** An interactive session that interviews the user, then saves the epic spec as epic.md. */
    startBrainstorm(epicId: number, harnessId: string, model: string) {
      start(epicId, harnessId, model, 'brainstorm')
    },

    /** Send the user's answer to a session paused on [QUESTION], resuming the same harness session when possible. */
    answer(epicId: number, text: string, attachmentIds: number[] = []) {
      const s = state.get(epicId)
      if (!s) throw new Error('This epic has no session waiting for an answer')
      if (s.running) throw new Error('A session is already running for this epic')
      if (s.question === null) throw new Error('This epic is not waiting for an answer')
      const answer = text.trim()
      if (!answer && !attachmentIds.length) throw new Error('Write an answer first')
      // Check before clearing the question, so a failure leaves it there to answer again.
      const harness = d.harnesses.find((h) => h.id === s.harnessId)
      if (!harness) throw new Error(`Unknown harness "${s.harnessId}"`)
      if (!d.resolveBin(harness.id)) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)

      const msgAtts = attachmentIds.length && d.attachments
        ? d.attachments.promote(attachmentIds, { kind: 'epic', id: epicId }).harnessItems
        : []
      s.qaHistory.push({ question: s.question, answer, attachments: msgAtts })
      s.question = null
      s.error = null
      s.running = true
      d.db.setEpicState(epicId, { attention: null })
      changed()
      const turn = answerTurn(s, answer, msgAtts)
      launch(epicId, s, turn.text, s.sessionId ?? undefined, turn.attachments)
    },

    stop(epicId: number) {
      const s = state.get(epicId)
      if (!s) return
      if (s.running) {
        if (s.kill) s.kill('Stopped by user')
        else s.stopped = 'Stopped by user' // still checking out the base branch
        // Publish the stop request at once, though running stays true until the process is gone (a replacement
        // must not start on the same checkout). The session's result publishes the transition to running = false.
        changed()
      } else if (s.question !== null) {
        cleanup(s)
        s.question = null
        d.db.setEpicState(epicId, { attention: null })
        changed()
      }
    },

    killAll({ force = false } = {}) {
      for (const s of state.values()) {
        if (!s.running) continue
        if (force) s.forceKill?.()
        else if (s.kill) s.kill('Interrupted (app closed)')
        else s.stopped = 'Interrupted (app closed)' // still checking out: don't start it
      }
    },
    runningCount: () => [...state.values()].filter((s) => s.running).length
  }
}

export type Breakdowns = ReturnType<typeof createBreakdowns>
