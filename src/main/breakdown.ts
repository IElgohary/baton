import { EPIC_TASKS_ARTIFACT as DRAFT_ARTIFACT, type Breakdown, type DraftTask, type NotifyKind, type PushEvent } from '../shared/types'
import { join } from 'node:path'
import { buildEpicSessionAttribution } from '../shared/analytics'
import { dedupeAttachments, formatAttachmentsSection, formatUserTurn, type Attachments } from './attachments'
import type { Db } from './db'
import { renderEpicContext, SELF_CONTAINED_CARDS } from './epicContext'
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

export const EPIC_ARTIFACT = 'epic.md'

/** `workflows`: the board's workflows with the column each starts in. A choice only exists when there are several. */
export function breakdownPrompt(title: string, description: string, workflows: { id: number; name: string; entry: string }[] = []): string {
  const choose = workflows.length > 1
  return `Break this epic down into tasks for a kanban board.

Epic: ${title}

${description}

Investigate the repository as needed, then save an artifact named ${DRAFT_ARTIFACT} containing a JSON array of tasks:
[{"title": "…", "description": "…", "blockedBy": [<0-based indexes of EARLIER tasks in this array that must be finished first>]${choose ? ', "workflow": <optional workflow ID>' : ''}}]
${choose ? `
This board's workflows:
${workflows.map((w) => `- ID ${w.id}: ${w.name} (starts at ${w.entry})`).join('\n')}
Set "workflow" to the ID of the workflow that best fits the task's work; tasks may use different ones. Leave it out when
none is a clear fit.
` : ''}
Each task must be small enough for one agent to plan, build and review on its own branch. List tasks in the order they should be done; blockedBy may only point to earlier tasks.

${SELF_CONTAINED_CARDS}

Once approved, the cards run without the user. If the epic leaves a product decision open that would change the cards or
their result (what a feature means, who it is for, what happens to existing data), ask every such question in one
[QUESTION] before saving the draft. Don't ask about anything the code answers or a sensible default covers: state that
assumption in the cards it affects.`
}

export function brainstormPrompt(title: string, description: string): string {
  return `Help the user define an epic for a kanban board through a focused conversation.

Epic: ${title}

${description.trim() || '(No description yet — work out the details with the user.)'}

Investigate the repository as needed so your questions are grounded in the real codebase. Ask the user clarifying
questions one round at a time using [QUESTION] to define the epic's goals, scope, and acceptance criteria. Ask only
what you need and wait for the answer before asking the next question.

When enough detail has been gathered, save the final epic specification as an artifact named ${EPIC_ARTIFACT}:
<artifact name="${EPIC_ARTIFACT}">
…the epic's goals, scope, what is out of scope, decisions made in this conversation, and acceptance criteria…
</artifact>

Then end with [DONE].`
}

/** Drop rows without a title and remap blockedBy to the new positions (earlier tasks only, no duplicates). */
export function compactDraft(rows: DraftTask[]): DraftTask[] {
  const newIndex = new Map<number, number>()
  rows.forEach((t, i) => { if (t.title.trim()) newIndex.set(i, newIndex.size) })
  return rows.flatMap((t, i) => {
    const me = newIndex.get(i)
    if (me === undefined) return []
    const blockedBy = [...new Set(t.blockedBy.map((b) => newIndex.get(b)).filter((b): b is number => b !== undefined && b < me))]
    const blockedByCards = [...new Set(t.blockedByCards?.filter((number) => Number.isSafeInteger(number) && number > 0))]
    return [{ title: t.title.trim(), description: t.description.trim(), blockedBy,
      ...(blockedByCards.length && { blockedByCards }), ...(t.workflow !== undefined && { workflow: t.workflow }) }]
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
      blockedBy: Array.isArray(r.blockedBy) ? r.blockedBy.filter((b): b is number => Number.isInteger(b)) : [],
      ...(Array.isArray(r.blockedByCards) && { blockedByCards: r.blockedByCards }),
      ...((typeof r.workflow === 'number' || (typeof r.workflow === 'string' && r.workflow.trim())) && { workflow: r.workflow })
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

type Mode = 'breakdown' | 'brainstorm' | 'chat'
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
  chatHistory: { speaker: 'User' | 'Assistant'; text: string }[]
  descriptionAtStart: string
  /** Set when we kill the session: its result is then ignored, even if the agent had already finished. */
  stopped: string | null
  repo: string
  /** The session's checkout of the board's base branch; kept while it waits for an answer (resume needs the same dir). */
  cwd: string
  pendingCleanup?: Promise<void>
}

/**
 * "Break down" and brainstorm sessions: one read-only agent session per epic, in a fresh checkout of the board's base
 * branch (not the user's main checkout, which may be on any branch). State in memory.
 */
export function createBreakdowns(d: BreakdownDeps) {
  const state = new Map<number, EpicSession>()
  const changed = () => d.push({ type: 'changed' })
  const modeLabel = (mode: Mode) => mode === 'chat' ? 'Epic chat' : mode === 'brainstorm' ? 'Brainstorm' : 'Breakdown'

  /** The session is over (not just paused on a question): delete its checkout. */
  const cleanup = (s: EpicSession) => d.git.removeWorktree(s.repo, s.cwd).catch(() => {})

  async function fail(epicId: number, s: EpicSession, e: unknown) {
    await cleanup(s)
    s.running = false
    s.question = null
    s.error = e instanceof Error ? e.message : String(e)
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
      text: s.promptBase + history + protocol({ questions: true }),
      attachments: dedupeAttachments(s.epicAttachments, ...s.qaHistory.map((x) => x.attachments))
    }
  }

  function chatTurn(epicId: number, s: EpicSession, message: string, attachments: HarnessAttachment[] = []) {
    const epic = d.db.getEpic(epicId)
    if (!epic) throw new Error('This epic was deleted')
    const epicAttachments = d.attachments?.resolveEpic(epicId) ?? []
    const history = s.sessionId ? '' : s.chatHistory.map(({ speaker, text }) => `${speaker}: ${text}`).join('\n\n')
    s.chatHistory.push({ speaker: 'User', text: message })
    const prompt = [
      'You are chatting with the user about this epic. Answer their questions and explain the recorded state.',
      `When asked to update the epic, save its complete revised description as an artifact named ${EPIC_ARTIFACT}.`,
      'When proposing tickets, include only new work. Proposals are added to the pending draft for the user to approve.',
      renderEpicContext(d.db, epic),
      formatAttachmentsSection('Attached files for this epic', epicAttachments),
      history && `Earlier conversation:\n${history}`,
      `User message:\n${formatUserTurn(message, attachments)}`
    ].filter(Boolean).join('\n\n')
    return {
      text: prompt + protocol({ questions: true }),
      attachments: dedupeAttachments(epicAttachments, attachments)
    }
  }

  /** Start one read-only turn and route its result back into the epic's session state. */
  function launch(epicId: number, s: EpicSession, firstTurn: string, resume?: string, firstTurnAttachments?: HarnessAttachment[], chatMessage?: string) {
    const harness = d.harnesses.find((h) => h.id === s.harnessId)
    if (!harness) return fail(epicId, s, new Error(`Unknown harness "${s.harnessId}"`))
    const bin = d.resolveBin(harness.id)
    if (!bin) return fail(epicId, s, new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`))
    const epic = d.db.getEpic(epicId)
    if (!epic) return fail(epicId, s, new Error(`Epic ${epicId} not found`))
    const settings = d.db.getSettings()
    let visibleMessage = chatMessage
    let streamedText = false
    const record = (event: Breakdown['events'][number]) => {
      if (event.kind === 'user') streamedText = false
      if (event.kind === 'text' && event.text.trim()) streamedText = true
      if (event.kind === 'user' && visibleMessage !== undefined) {
        event = { ...event, text: visibleMessage }
        visibleMessage = undefined
      }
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
          if (s.mode !== 'breakdown' && a.name === EPIC_ARTIFACT) {
            s.epicArtifact = a.content
            return
          }
          if (s.mode === 'brainstorm' || a.name !== DRAFT_ARTIFACT) return
          s.draft = parseDraft(a.content)
          if (!s.draft) s.draftProblem = draftProblem(a.content)
        },
        // Models sometimes write broken JSON or forget the artifact: tell the agent, in the same session.
        onDone: (summary) => {
          if (s.mode === 'chat') {
            return !s.draft && s.draftProblem !== 'it was not saved'
              ? `Please correct ${DRAFT_ARTIFACT}: ${s.draftProblem}.`
              : null
          }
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
          // The existing brainstorm usage bucket covers interactive epic discussion.
          attribution: buildEpicSessionAttribution({ boardId: epic.board_id, epicId, mode: s.mode === 'chat' ? 'brainstorm' : s.mode }),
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

    session.result.then(async (m: Marker) => {
      if (s.stopped) m = { type: 'failed', text: s.stopped }
      if (m.type !== 'question') await cleanup(s)
      if (s.stopped) m = { type: 'failed', text: s.stopped }
      const cur = d.db.getEpic(epicId)
      if (s.mode === 'chat' && m.type !== 'failed') {
        s.chatHistory.push({ speaker: 'Assistant', text: m.text })
        if (m.type === 'done' && !streamedText && m.text) record({ kind: 'text', text: m.text })
      }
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
        if (s.mode === 'chat') {
          if (cur) {
            const description = s.epicArtifact?.trim()
            if (description && description !== cur.description) {
              if (cur.description === s.descriptionAtStart) d.db.updateEpic(epicId, { description })
              else s.error = 'The epic description changed during this chat. Ask the agent to revise its update against the latest description.'
            }
            if (s.draft) {
              const pending = cur.draft ?? []
              const added = s.draft.map((task) => ({ ...task, blockedBy: task.blockedBy.map((index) => index + pending.length) }))
              d.db.setEpicDraft(epicId, [...pending, ...added])
            }
            d.db.setEpicState(epicId, { attention: s.error ? 'failed' : 'done' })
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
      changed()
    }).catch((e) => fail(epicId, s, e))
  }

  function start(epicId: number, harnessId: string, model: string, mode: Mode, message?: string) {
    const previous = state.get(epicId)
    if (previous?.running) throw new Error('A session is already running for this epic')
    if (previous?.question) throw new Error('The agent is waiting for an answer: answer or discard its question first')
    const epic = d.db.getEpic(epicId)
    if (!epic) throw new Error(`Epic ${epicId} not found`)
    if (mode === 'breakdown' && !epic.description.trim()) throw new Error('Write a description for the epic first')
    const harness = d.harnesses.find((h) => h.id === harnessId)
    if (!harness) throw new Error(`Unknown harness "${harnessId}"`)
    if (!d.resolveBin(harness.id)) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)
    const { board, columns, workflows = [] } = d.db.getBoard(epic.board_id)
    const workflowOptions = workflows.map((w) => ({ ...w, entry: columns.find((c) => c.id === w.entry_column_id)?.name ?? '' }))
    const epicAttachments = d.attachments?.resolveEpic(epicId) ?? []
    const attSection = formatAttachmentsSection('Attached files for this epic', epicAttachments)
    const basePrompt = mode === 'chat' ? '' : mode === 'brainstorm' ? brainstormPrompt(epic.title, epic.description) : breakdownPrompt(epic.title, epic.description, workflowOptions)
    const promptBase = attSection ? `${basePrompt}\n\n${attSection}` : basePrompt
    const previousChat = mode === 'chat' && previous?.mode === 'chat' ? previous : undefined

    const s: EpicSession = {
      running: true, events: previousChat ? [...previousChat.events] : [], error: null, question: null, mode,
      sessionId: previousChat?.harnessId === harnessId && previousChat.model === model ? previousChat.sessionId : null, harnessId: harness.id, model,
      promptBase, epicAttachments,
      qaHistory: [], draft: null, draftProblem: 'it was not saved', epicArtifact: null, stopped: null,
      chatHistory: previousChat ? [...previousChat.chatHistory] : [], descriptionAtStart: epic.description,
      repo: board.repo_path, cwd: join(d.worktreeRoot, String(board.id), `epic-${epicId}`)
    }
    state.set(epicId, s)
    d.db.setEpicState(epicId, { attention: null })
    changed()
    // A failed checkout (e.g. the fetch) shows as the epic's error; starting again retries it.
    const ready = previous?.pendingCleanup ?? Promise.resolve()
    ready.then(() => d.git.checkoutBase(board.repo_path, board.base_branch, s.cwd)).then(() => {
      if (s.stopped) return fail(epicId, s, new Error(s.stopped))
      recordStarted(epicId, s, harness, board.base_branch)
      if (message !== undefined) {
        const turn = chatTurn(epicId, s, message)
        return launch(epicId, s, turn.text, s.sessionId ?? undefined, turn.attachments, message)
      }
      return launch(epicId, s, s.promptBase + protocol({ questions: true }), undefined, s.epicAttachments)
    }).catch((e) => fail(epicId, s, e))
  }

  function recordStarted(epicId: number, s: EpicSession, harness: Harness, base: string) {
    const event: Breakdown['events'][number] = {
      kind: 'info',
      text: `Started ${harness.name} ${modeLabel(s.mode).toLowerCase()} session · ${s.model || 'default model'} · read-only · ${base} · ${s.cwd}`
    }
    s.events.push(event)
    d.push({ type: 'breakdown', epicId, event })
  }

  return {
    get(epicId: number): Breakdown {
      const s = state.get(epicId)
      return s
        ? { running: s.running, events: s.events, error: s.error, question: s.question, mode: s.mode }
        : { running: false, events: [], error: null, question: null }
    },

    start(epicId: number, harnessId: string, model: string) {
      start(epicId, harnessId, model, 'breakdown')
    },

    /** An interactive session that interviews the user, then saves the epic spec as epic.md. */
    startBrainstorm(epicId: number, harnessId: string, model: string) {
      start(epicId, harnessId, model, 'brainstorm')
    },
    chat(epicId: number, harnessId: string, model: string, text: string) {
      const message = text.trim()
      if (!message) throw new Error('Write a message first')
      start(epicId, harnessId, model, 'chat', message)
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
      const turn = s.mode === 'chat' ? chatTurn(epicId, s, answer, msgAtts) : answerTurn(s, answer, msgAtts)
      launch(epicId, s, turn.text, s.sessionId ?? undefined, turn.attachments, s.mode === 'chat' ? answer : undefined)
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
        s.question = null
        s.pendingCleanup = cleanup(s)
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
