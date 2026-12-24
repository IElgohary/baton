import type { Marker } from '../../shared/execution/protocol'
import type { SessionEvent } from '../../shared/execution/types'
import { buildPrReviewAttribution, buildTicketChatAttribution, type TicketChatTrigger } from '../../shared/usage/observations'
import { formatScriptOutput, preflightScripts } from '../../shared/verification/verification'
import { dedupeAttachments, formatAttachmentsSection, formatUserTurn } from '../attachments'
import type { HarnessAttachment } from '../harnesses'
import type { AgentActive } from './active'
import type { Checkout } from './checkout'
import { agentFirstTurn, freshBuilderTurn, isPlanNewer, promptVariables, render, rulesText, renderHandoff, resumedCorrectionTurn } from './prompt'
import type { Queued } from './queue'
import type { Core } from './runner'
import { decideRoute, limitMessage } from './routing'
import { scriptsOf, type ScriptStep } from './script-step'
import { startSession } from './session'
import { recordEvent, sessionCallbacks } from './session-callbacks'

/** What a checkout prepared for a run: the branch and folder, blocker notes, and any blocker events to replay. */
interface PreparedCheckout {
  branch: string
  worktree: string
  notes: string[]
  conflicted: boolean
  events: SessionEvent[]
}

/**
 * One agent step: a single session for a card. It covers preflight, the correction resume (the builder's own session,
 * checked first) and its one fresh-builder fallback, then routes the card from the session's result.
 */
export function createAgentStep(core: Core, deps: { checkout: Checkout; scripts: ScriptStep }) {
  const { d, registry, changed, pump, enter } = core
  const { checkout, scripts } = deps
  const tryTask = (taskId: number) => {
    try { return d.db.getTask(taskId) } catch { return undefined } // deleted mid-run
  }

  async function startSingle({ taskId, resume, message, attachmentIds = [], correction = false, trigger: origin }: Queued) {
    let a: AgentActive | undefined // set once the session's run exists
    let resumeTurnCompleted = false
    const record = (event: SessionEvent) => {
      if (!a || a.detached) return
      if (event.kind === 'turn_end' && event.ok) resumeTurnCompleted = true
      recordEvent(d, taskId, a.runId, event)
    }

    try {
      const task = d.db.getTask(taskId)
      const col = d.db.getColumn(task.column_id)
      const isPrSession = task.pr_number != null
      // The user's own message (an answer, a follow-up, or a new session's instruction) runs in any column.
      const fromUser = message !== undefined
      const fresh = fromUser && !resume // "New session": the message is the instruction, nothing is resumed
      if (!col || (!col.trigger && !isPrSession && !fromUser)) { // trigger removed while queued
        d.db.setStatus(taskId, 'idle')
        return changed()
      }
      // An automatic Review -> Build bounce resumes the original builder. The failed reviewer is the newest run;
      // capture it before creating the correction's run row so its summary can be part of the first turn.
      const correctionStart = correction && !resume && !fromUser && col.trigger?.permission === 'full'
      const priorRuns = correctionStart ? d.db.listRuns(taskId) : []
      const [failedReview, ...olderRuns] = priorRuns
      const builder = olderRuns.find((run) => run.column_id === col.id && run.ended_at && run.fanout_group_id === null)
      const reviewSummary = failedReview?.fanout_group_id
        ? d.db.getFanoutGroup(failedReview.fanout_group_id)?.combined_summary
        : failedReview?.summary
      let resumingCorrection = false
      let correctionReason = ''
      let handoff = ''
      // A new column gets a new session. Answers, "Run again", and PR follow-ups continue the last session.
      const last = resume ? (d.db.lastRun(taskId, col.id) ?? (isPrSession || fromUser ? d.db.listRuns(taskId)[0] : undefined)) : undefined
      // The card's harness/model wins. A model carries over from the column or last run only if the harness matches.
      const harnessId = task.harness || col.trigger?.harness || last?.harness ||
        (d.harnesses.find((h) => d.resolveBin(h.id)) ?? d.harnesses[0])?.id || ''
      const trigger = col.trigger && !fresh
        ? { ...col.trigger, harness: harnessId, model: task.model ?? (harnessId === col.trigger.harness ? col.trigger.model : '') }
        : { harness: harnessId, model: task.model ?? (harnessId === last?.harness ? last.model : harnessId === col.trigger?.harness ? col.trigger.model : ''), permission: 'full' as const, prompt: task.description, onSuccess: null, onFailure: null }
      const { board } = d.db.getBoard(task.board_id)
      const settings = d.db.getSettings()

      const prepareCorrection = async (worktree: string) => {
        if (!correctionStart) return
        // Check before blocker merges or preflight can move HEAD.
        correctionReason = await checkout.checkCorrectionCompatibility(task, builder, worktree, trigger.harness, trigger.model)
        resumingCorrection = !correctionReason
        const [log, stat] = await Promise.all([
          d.git.logOneline(worktree, board.base_branch).catch(() => ''),
          d.git.diffStat(worktree, board.base_branch).catch(() => '')
        ])
        handoff = renderHandoff(builder?.summary ?? '', log, stat)
      }

      // A write-enabled agent step must not spend tokens in a broken environment. Prepare the same checkout and
      // blocker merges a session would use, run only the environment gates, and create no run/session until they pass.
      const needsPreflight = trigger.permission === 'full' && preflightScripts(scriptsOf(board)).length > 0
      const previousBlocker = task.blocker
      let prepared: PreparedCheckout | undefined
      if (needsPreflight) {
        const gate = await scripts.preflightGate(task, col, board, prepareCorrection)
        if (gate.status === 'stopped') return
        // The gate's last check and this line are separated by an await: a stop in between is honoured here.
        if (gate.preflight.cancelled) return scripts.abandonPreflight(taskId, gate.preflight)
        prepared = gate
      } else if (previousBlocker) {
        // There is nothing to gate now (e.g. the board's preflights were removed): the fresh preflight passes.
        d.db.setTaskState(taskId, { blocker: null })
      }

      const reuse = last?.session_id && last.harness === trigger.harness ? last : undefined
      if (last && !reuse && last.ended_at === null) d.db.finishRun(last.id, false, 'Continued in a new session')
      const runId = reuse ? reuse.id : d.db.createRun({ task_id: taskId, column_id: col.id, harness: trigger.harness, model: trigger.model })
      // A new session the user started stays in its column; everything else routes like the column says.
      a = {
        kind: 'agent', stop: null, forceStop: null, runId, columnId: col.id, killReason: null,
        route: Boolean(col.trigger) || fresh, updateStatus: true, move: Boolean(col.trigger) && !fresh, detached: false
      }
      // The agent run takes over the preflight's slot. Waiters stay asleep: the card is still busy.
      if (prepared) registry.handOver(taskId, a)
      else registry.add(taskId, a)
      if (reuse) { d.db.reopenRun(runId); d.db.setRunQuestion(runId, null) }
      // New work isn't merged yet; auto-start has done its job once a session runs. The card's diff baseline
      // (`merge_base`) is deliberately kept: it is the immutable point its own changes are measured from.
      d.db.setTaskState(taskId, { merged_at: null, published_at: null, finished_at: null, auto_start: 0 })
      changed()

      const harness = d.harnesses.find((h) => h.id === trigger.harness)
      if (!harness) throw new Error(`Unknown harness "${trigger.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)

      // First session: the title's bare slug, or once as <slug>-<board number> if that branch is taken. If both are
      // taken, stop and tell the user: a third invented name would hide the collision. Later sessions reuse the branch.
      let branch: string
      let worktree: string
      let notes: string[]
      let conflicted: boolean
      if (prepared) {
        branch = prepared.branch
        worktree = prepared.worktree
        notes = prepared.notes
        conflicted = prepared.conflicted
        for (const event of prepared.events) record(event) // merge notes happened before the run existed
      } else {
        try {
          ;({ branch, worktree } = await checkout.prepareNames(task, board))
        } catch (e) {
          a.route = false // a collision is not a step failure: don't bounce the card to onFailure
          a.move = false
          throw e
        }
        await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
        d.db.setTaskState(taskId, { branch, worktree_path: worktree })
        await prepareCorrection(worktree)
        const merged = await checkout.mergeBlockers(task.blocked_by, worktree, trigger.permission === 'full', record)
        notes = merged.notes
        conflicted = merged.conflicted
      }
      if (resumingCorrection && builder?.session_id) d.db.setRunSession(runId, builder.session_id)
      if (a.killReason) throw new Error(a.killReason)
      // The card's immutable diff baseline: the worktree as prepared (base plus cleanly merged blocker context). It is
      // recorded once and kept, so the card's own changes accumulate across sessions while inherited blocker work
      // stays out. A baseline that no longer exists / no longer contains this worktree is replaced with the current
      // worktree state, never compared against a moving merge-base (which could expose unrelated changes).
      const baseline = await checkout.ensureBaseline(taskId, board.repo_path, worktree, conflicted)

      const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
      const artifacts = d.db.listArtifacts(taskId)
      const taskAtts = d.attachments?.resolveTask(taskId) ?? []
      const epicAtts = task.epic_id ? (d.attachments?.resolveEpic(task.epic_id) ?? []) : []
      const msgAtts = attachmentIds.length ? (d.attachments?.resolveByIds(attachmentIds) ?? []) : []
      const contextAtts = dedupeAttachments(epicAtts, taskAtts)
      // For a resumed session, only task/epic attachments not yet sent in this run's transcript are new.
      const sentInReuse = reuse ? new Set(d.db.sentAttachmentIds(reuse.id)) : null
      const newContextAtts = sentInReuse ? contextAtts.filter((x) => !sentInReuse.has(x.id)) : contextAtts
      const taskAttSection = formatAttachmentsSection('Attached files for this task', taskAtts)
      const epicAttSection = formatAttachmentsSection('Attached files for this epic', epicAtts)
      const addDirs = d.attachments?.readDirs(taskId, task.epic_id)
      const renderPrompt = async () => {
        // Same read order as before: the previous summary, the script output, then the diff.
        const prevSummary = d.db.lastSummary(taskId)
        const scriptOutput = formatScriptOutput({
          checks: scriptsOf(board),
          evidence: d.db.listTaskVerificationEvidence(taskId)
        })
        const diff = trigger.prompt.includes('{{diff}}')
          ? await d.git.diff(worktree, board.base_branch, baseline ? { from: baseline } : undefined)
          : ''
        let prompt = render(trigger.prompt, {
          ...promptVariables({
            task, epic: { title: epic?.title ?? '', description: epic?.description ?? '' }, prevSummary, scriptOutput,
            column: col, boardName: board.name, branch, base: board.base_branch, worktree, diff, artifacts
          }),
          'task.attachments': taskAttSection,
          'epic.attachments': epicAttSection
        })
        if (taskAttSection && !trigger.prompt.includes('{{task.attachments}}')) prompt += `\n\n${taskAttSection}`
        if (epicAttSection && !trigger.prompt.includes('{{epic.attachments}}')) prompt += `\n\n${epicAttSection}`
        return prompt
      }
      const rules = rulesText(notes, harness.promptNote?.(trigger.permission))
      // A resumed session already knows the rules; a fresh one (nothing to resume) needs them with the answer.
      // PR sessions always get a concise draft/approval rules reminder so the gate stays active.
      const prompt = correctionStart ? '' : await renderPrompt()
      const buildFreshBuilderTurn = async () => freshBuilderTurn(await renderPrompt(), rules, handoff)
      const context = formatUserTurn(`Task: ${task.title}\n\n${task.description}`, contextAtts)
      const newContextSection = reuse ? formatAttachmentsSection('Newly attached files', newContextAtts) : ''
      const rawUserTurnText = message !== undefined ? formatUserTurn(message, msgAtts) : ''
      const userTurnText = newContextSection
        ? (rawUserTurnText ? `${rawUserTurnText}\n\n${newContextSection}` : newContextSection)
        : rawUserTurnText
      let firstTurn: string
      if (resumingCorrection) {
        // The builder already knows the task and its instructions: send only the new findings and what changed.
        const review = artifacts.find((x) => x.name === 'review.md')
        const plan = artifacts.find((x) => x.name === 'plan.md')
        firstTurn = resumedCorrectionTurn({
          context,
          review: review?.content,
          reviewSummary,
          plan: plan?.content,
          planIsNewer: plan ? isPlanNewer(plan, builder!) : false,
          notes
        })
      } else if (correctionStart) {
        firstTurn = await buildFreshBuilderTurn()
      } else {
        firstTurn = agentFirstTurn({
          fresh, hasMessage: message !== undefined, isPrSession, reuse: Boolean(reuse),
          lastQuestion: last?.question, context, prompt, userTurnText, rules
        })
      }
      const firstTurnAttachments: HarnessAttachment[] =
        reuse ? dedupeAttachments(newContextAtts, msgAtts) : dedupeAttachments(contextAtts, msgAtts)

      const originTrigger: TicketChatTrigger = origin ??
        (fresh ? 'new_session' : message !== undefined ? 'follow_up' : resume ? 'run_again' : 'column_trigger')
      const attribution = isPrSession
        ? buildPrReviewAttribution({
          boardId: task.board_id,
          taskId,
          prNumber: task.pr_number!,
          prUrl: task.pr_url
        })
        : buildTicketChatAttribution({
          boardId: task.board_id,
          taskId,
          epicId: task.epic_id,
          trigger: originTrigger
        })

      if (resumingCorrection) record({ kind: 'info', text: `Resumed builder session from run #${builder!.id}` })
      else if (correctionStart) record({ kind: 'info', text: `Started a fresh builder: ${correctionReason}` })
      record({ kind: 'info', text: `${reuse || resumingCorrection ? 'Resumed' : 'Started'} ${harness.name} session · ${trigger.model || 'default model'} · ${trigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })

      /** Start one harness session for `agent`'s run, and keep its kill handles on the entry. */
      const launch = (agent: AgentActive, agentRunId: number, turn: string, resumeId: string | undefined) => {
        const session = startSession({
          harness, bin, cwd: worktree, model: trigger.model, permission: trigger.permission,
          resume: resumeId,
          addDirs,
          firstTurn: turn,
          firstTurnAttachments,
          maxTurns: settings.maxTurns,
          idleTimeoutMin: settings.idleTimeoutMin,
          spawn: d.spawn,
          onEvent: record,
          ...sessionCallbacks({ db: d.db, changed }, {
            taskId, runId: agentRunId, columnId: col.id, attribution, requestedModel: trigger.model,
            isDetached: () => agent.detached
          })
        })
        agent.stop = session.kill
        agent.forceStop = session.forceKill
        if (agent.killReason) session.kill(agent.killReason) // killed while starting
        return session
      }

      const session = launch(a, runId, firstTurn, reuse?.session_id ?? (resumingCorrection ? builder!.session_id ?? undefined : undefined))
      const result = await session.result

      // A correction resumes the builder's stored harness session. If that session is gone, the harness can fail
      // before completing a single turn. Finish that attempt quietly and try exactly one fresh builder instead.
      const missingSession = resumingCorrection && !resumeTurnCompleted && result.type === 'failed' && !a.killReason
      if (!missingSession) {
        await finish(taskId, a, result)
        return
      }
      const resumeError = result.text.trim() || 'the harness session is no longer available'
      const resumeSummary = `Could not resume builder session: ${resumeError}`
      let fallbackTurn: string
      try {
        fallbackTurn = await buildFreshBuilderTurn()
      } catch (e) {
        // Keep the original resume failure as the outcome; a prompt-building error must not create another run.
        record({ kind: 'info', text: e instanceof Error ? e.message : String(e) })
        await finish(taskId, a, result)
        return
      }
      // Stop/move/delete while the fallback prompt was prepared must win over the retry.
      const resumeActive = a
      const inColumn = () => tryTask(taskId)?.column_id === resumeActive.columnId
      const identity = !resumeActive.killReason && inColumn() ? await checkout.checkoutIdentity(taskId) : null
      if (resumeActive.killReason || !inColumn()) {
        await finish(taskId, resumeActive, result)
        return
      }
      // The failed resume belongs to the same step: record it without routing the card or counting a bounce.
      d.db.finishRun(resumeActive.runId, false, resumeSummary, identity ?? undefined)
      // One fresh builder, never a resume, so it cannot trigger this fallback again. Its own failure routes normally.
      const freshRunId = d.db.createRun({ task_id: taskId, column_id: col.id, harness: trigger.harness, model: trigger.model })
      a = {
        kind: 'agent', detached: false, stop: null, forceStop: null, runId: freshRunId, columnId: col.id, killReason: null,
        route: Boolean(col.trigger), updateStatus: true, move: Boolean(col.trigger)
      }
      registry.handOver(taskId, a)
      record({ kind: 'info', text: `${resumeSummary}. Started a fresh builder instead.` })
      record({ kind: 'info', text: `Started ${harness.name} session · ${trigger.model || 'default model'} · ${trigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })
      const fallbackSession = launch(a, freshRunId, fallbackTurn, undefined)
      await finish(taskId, a, await fallbackSession.result)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!a) { // failed before the session existed: don't leave the card 'running' with nothing behind it
        console.error('session start failed', e)
        const pending = registry.get(taskId)
        if (pending?.kind === 'preflight') {
          registry.remove(taskId, pending)
          if (pending.cancelled) scripts.cancelPreflight(taskId, pending)
          else if (pending.previousBlocker) {
            d.db.setStatus(taskId, 'blocked')
            d.db.setTaskState(taskId, { attention: 'blocked', blocker: pending.previousBlocker })
          } else d.db.setStatus(taskId, 'failed')
          changed()
          pump()
          return
        }
        d.db.setStatus(taskId, 'failed')
        return changed()
      }
      record({ kind: 'info', text: msg })
      await finish(taskId, a, { type: 'failed', text: msg })
    }
  }

  /**
   * Route the card from a finished session. A question pauses it; anything else records the result and, when the card
   * is still in this column, routes it. Stop, a move or a delete during the Git reads wins over routing.
   */
  async function finish(taskId: number, a: AgentActive, o: Marker) {
    try {
      if (a.detached) return
      const current = tryTask(taskId)
      if (o.type === 'question' && a.updateStatus && !a.killReason && current && current.column_id === a.columnId) {
        // Session stays open (ended_at NULL) until the user answers; it doesn't hold a concurrency slot.
        d.db.setRunQuestion(a.runId, o.text)
        d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
        d.notify?.('question', `Question: ${current.title}`, o.text)
      } else {
        // Keep the active slot while reading Git so Stop, a move, or a new session can cancel routing.
        const identity = await checkout.checkoutIdentity(taskId)
        if (a.detached) return
        const ok = o.type === 'done' && !a.killReason
        let summary = a.killReason ?? (o.type === 'question' ? 'Stopped' : o.text)
        // Re-read after the await: the card may have moved or been deleted while we were finishing. Never write a
        // status or route for a task that is gone or no longer sits in the session's column.
        const task = tryTask(taskId)
        if (a.updateStatus && task && task.column_id === a.columnId) {
          d.db.setStatus(taskId, ok ? 'succeeded' : 'failed')
          const trigger = a.route ? d.db.getColumn(a.columnId)?.trigger : undefined
          const limit = d.db.getSettings().maxFailureBounces
          const decision = decideRoute({
            ok, routes: a.move && trigger ? trigger : undefined, current: task, bounces: task.failure_bounces, limit,
            column: (id) => d.db.getColumn(id)
          })
          if (decision.bounces !== null) d.db.setTaskState(taskId, { failure_bounces: decision.bounces })
          if (decision.limitReached) {
            const event = { kind: 'info' as const, text: limitMessage(limit) }
            if (d.db.appendEvent(a.runId, event)) d.push({ type: 'session', runId: a.runId, taskId, event })
            summary = summary ? `${summary}\n${limitMessage(limit)}` : limitMessage(limit)
          }
          d.db.finishRun(a.runId, ok, summary, identity)
          const to = decision.target
          if (to) {
            // An automatic failed step bouncing into a full-auto column resumes that column's earlier session
            // (the builder), never the failing step's own session.
            const builder = !ok && to.trigger?.permission === 'full' ? d.db.lastRun(taskId, to.id) : undefined
            // Enter the correction path even without a session id: the compatibility check then starts a fresh builder.
            const correction = Boolean(builder && builder.id < a.runId)
            d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
            registry.remove(taskId, a)
            enter(taskId, false, correction)
          }
          // The card stops here and waits for the user, unless it moved on to another step or to a finish
          // column (the finisher notifies). Stopped by the user: they know.
          if (!a.killReason && decision.rests) {
            d.db.setTaskState(taskId, { attention: ok ? 'done' : 'failed' })
            d.notify?.(ok ? 'done' : 'failed', `${ok ? 'Done' : 'Failed'}: ${task.title}`, `${d.db.getColumn(a.columnId)?.name ?? ''}: ${summary}`)
          }
        } else {
          d.db.finishRun(a.runId, ok, summary, identity)
        }
      }
    } catch (e) {
      console.error('session finish failed', e) // e.g. task deleted mid-run
    } finally {
      registry.remove(taskId, a)
      changed()
      pump()
    }
  }

  return { startSingle }
}
