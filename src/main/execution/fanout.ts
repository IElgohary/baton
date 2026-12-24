import { runnerConfigs, validateTriggerShape } from '../../shared/board/columns'
import type { Marker } from '../../shared/execution/protocol'
import type { SessionEvent } from '../../shared/execution/types'
import { buildPrReviewAttribution, buildTicketChatAttribution } from '../../shared/usage/observations'
import { formatScriptOutput } from '../../shared/verification/verification'
import type { FanoutActive, FanoutChild } from './active'
import type { Checkout } from './checkout'
import { fanoutFirstTurn, promptVariables, render, rulesText } from './prompt'
import type { Queued } from './queue'
import type { Core } from './runner'
import { decideRoute, limitMessage } from './routing'
import { scriptsOf } from './script-step'
import { startSession } from './session'
import { sessionCallbacks } from './session-callbacks'

export interface Fanout {
  /** Start a queued fan-out (or a single runner, when the column has one). */
  start: (q: Queued) => Promise<void>
  /** Cancel every child and mark the group cancelled: the fan-out branch of `kill`. */
  cancel: (taskId: number, a: FanoutActive, reason: string) => void
  /** App quit with force: SIGKILL every live child. */
  forceKill: (a: FanoutActive) => void
  /** Send an answer to the paused child whose run is `runId`. */
  answer: (taskId: number, a: FanoutActive, runId: number, text: string) => void
}

const fanoutLabel = (index: number, harness: string, model: string) =>
  `Runner ${index + 1} — ${harness} · ${model || 'default model'}`

/**
 * Parallel read-only runners for one card: prepare the worktree once, render each runner's prompt against the same
 * context, launch the children together, then route only from the group's fan-in (one route claim per group).
 */
export function createFanout(core: Core, deps: { checkout: Checkout; startSingle: (q: Queued) => Promise<void> }): Fanout {
  const { d, registry, changed, pump, enter } = core
  const { checkout, startSingle } = deps
  const tryTask = (taskId: number) => {
    try { return d.db.getTask(taskId) } catch { return undefined } // deleted mid-run
  }

  /** Persist one child event and push it, even when the run is already gone (kept from the original fan-out). */
  const recordFanout = (taskId: number, child: FanoutChild, event: SessionEvent) => {
    if (!child.runId) return
    d.db.appendEvent(child.runId, event)
    d.push({ type: 'session', runId: child.runId, taskId, event })
  }

  function abortFanoutStart(taskId: number, a: FanoutActive) {
    for (const child of a.children) {
      child.live = false
      child.terminal = true
      child.stop = null
      child.forceStop = null
    }
    d.db.closeOpenRuns(taskId, a.killReason ?? 'Stopped')
    maybeFinishCancelledFanout(taskId, a)
  }

  async function start({ taskId, resume, message }: Queued) {
    let a: FanoutActive | undefined
    try {
      const task = d.db.getTask(taskId)
      const col = d.db.getColumn(task.column_id)
      if (!col?.trigger) {
        d.db.setStatus(taskId, 'idle')
        return changed()
      }
      const trigger = validateTriggerShape(col.trigger)
      const configs = runnerConfigs(trigger)
      const pending = resume ? d.db.pendingRun(taskId) : undefined
      const pendingGroup = pending?.fanout_group_id ? d.db.getFanoutGroup(pending.fanout_group_id) : undefined
      const resuming = !!pendingGroup && pendingGroup.status === 'waiting'
        && pendingGroup.task_id === taskId && pendingGroup.column_id === col.id
      if (!resuming && configs.length <= 1) return startSingle({ taskId, resume, message })
      if (trigger.permission !== 'read' && configs.length > 1) {
        throw new Error('A full-auto column can only run one agent')
      }

      const groupRuns = resuming ? d.db.listFanoutRuns(pendingGroup!.id) : []
      const effective = resuming
        ? Array.from({ length: pendingGroup!.expected_count }, (_, i) => {
          const saved = groupRuns.find((r) => r.runner_index === i)
          return configs[i] ?? { harness: saved?.harness ?? trigger.harness, model: saved?.model ?? trigger.model, prompt: trigger.prompt }
        })
        : configs
      const groupId = resuming
        ? pendingGroup!.id
        : d.db.createFanoutGroup({ task_id: taskId, column_id: col.id, expected_count: effective.length })
      const children: FanoutChild[] = effective.map((config, index) => {
        const harness = d.harnesses.find((h) => h.id === config.harness)
        return {
          index, config, label: fanoutLabel(index, harness?.name ?? config.harness, config.model),
          runId: 0, live: true, terminal: false, question: false, stop: null, forceStop: null, killReason: null
        }
      })
      a = {
        kind: 'fanout', columnId: col.id, route: true, updateStatus: true, detached: false, move: true,
        groupId, children, outcomes: new Map(), cancelled: false, killReason: null, context: null
      }
      registry.add(taskId, a)
      d.db.setTaskState(taskId, { merged_at: null, published_at: null, finished_at: null, auto_start: 0, attention: null })
      changed()

      if (resuming) {
        d.db.setFanoutGroup(groupId, { status: 'running' })
        for (const child of children) {
          const run = groupRuns.find((r) => r.runner_index === child.index)
          if (!run) continue
          child.runId = run.id
          if (run.question) {
            child.question = true
            child.live = false
          } else if (run.ended_at !== null) {
            child.live = false
            child.terminal = true
            a!.outcomes.set(child.index, { type: run.ok ? 'done' : 'failed', text: run.summary ?? '' })
          } else {
            child.live = false
          }
        }
      } else {
        for (const child of children) {
          child.runId = d.db.createRun({
            task_id: taskId, column_id: col.id, harness: child.config.harness, model: child.config.model,
            fanout_group_id: groupId, runner_index: child.index, runner_label: child.label
          })
        }
      }
      if (a!.cancelled) return abortFanoutStart(taskId, a!)

      const { board } = d.db.getBoard(task.board_id)
      const settings = d.db.getSettings()
      let branch: string
      let worktree: string
      try {
        ;({ branch, worktree } = await checkout.prepareNames(task, board))
      } catch (e) {
        a!.route = false // a collision is not a step failure: don't bounce the card to onFailure
        a!.move = false
        throw e
      }
      await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
      d.db.setTaskState(taskId, { branch, worktree_path: worktree })
      if (a!.cancelled) return abortFanoutStart(taskId, a!)

      const { notes, conflicted } = await checkout.mergeBlockers(task.blocked_by, worktree, false, (e) => {
        for (const child of a!.children) recordFanout(taskId, child, e)
      })
      if (a!.cancelled) return abortFanoutStart(taskId, a!)
      const baseline = await checkout.ensureBaseline(taskId, board.repo_path, worktree, conflicted)

      const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
      const artifacts = d.db.listArtifacts(taskId)
      const prevSummary = d.db.lastSummary(taskId)
      const diff = effective.some((c) => c.prompt.includes('{{diff}}'))
        ? await d.git.diff(worktree, board.base_branch, baseline ? { from: baseline } : undefined)
        : ''
      if (a!.cancelled) return abortFanoutStart(taskId, a!)

      a!.context = {
        task: d.db.getTask(taskId), column: col, boardName: board.name, baseBranch: board.base_branch,
        worktree, branch, notes, epicTitle: epic?.title ?? '', epicDescription: epic?.description ?? '',
        artifacts: artifacts.map((x) => ({ name: x.name, content: x.content })),
        diff, prevSummary, maxTurns: settings.maxTurns, idleTimeoutMin: settings.idleTimeoutMin
      }

      const toStart = resuming
        ? children.filter((child) => child.runId === pending!.id)
        : children
      if (!toStart.length) throw new Error('The paused runner session could not be found')
      await Promise.all(toStart.map((child) => launchFanoutChild(taskId, a!, child, resuming ? message : undefined)))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!a) {
        console.error('fan-out start failed', e)
        d.db.setStatus(taskId, 'failed')
        return changed()
      }
      if (a!.cancelled) return abortFanoutStart(taskId, a!)
      for (const child of a.children) {
        if (child.terminal) continue
        child.live = false
        child.terminal = true
        child.killReason = msg
        if (child.runId) {
          recordFanout(taskId, child, { kind: 'info', text: msg })
          if (d.db.getRun(child.runId)?.ended_at === null) d.db.finishRun(child.runId, false, msg)
        }
        a.outcomes.set(child.index, { type: 'failed', text: msg })
      }
      maybeFinishFanout(taskId, a)
    }
  }

  async function launchFanoutChild(taskId: number, a: FanoutActive, child: FanoutChild, answer?: string) {
    const ctx = a.context
    if (!ctx) return
    const run = child.runId ? d.db.getRun(child.runId) : undefined
    const reuse = run?.session_id && run.harness === child.config.harness ? run : undefined
    const asked = run?.question ?? null
    // An answer resumes the paused run; "Run again" also resumes it, just without an answer to send.
    const resuming = answer !== undefined || asked !== null
    if (resuming && run) {
      d.db.reopenRun(run.id)
      d.db.setRunQuestion(run.id, null)
    }
    child.live = true
    child.terminal = false
    child.question = false
    child.killReason = null
    a.outcomes.delete(child.index)

    try {
      const harness = d.harnesses.find((h) => h.id === child.config.harness)
      if (!harness) throw new Error(`Unknown harness "${child.config.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)

      // Fan-out prompts omit task and epic attachments on purpose; that is an open product question.
      const prompt = render(child.config.prompt, promptVariables({
        task: ctx.task,
        epic: { title: ctx.epicTitle, description: ctx.epicDescription },
        prevSummary: ctx.prevSummary,
        scriptOutput: formatScriptOutput({
          checks: scriptsOf(d.db.getBoard(ctx.task.board_id).board),
          evidence: d.db.listTaskVerificationEvidence(ctx.task.id)
        }),
        column: ctx.column,
        boardName: ctx.boardName,
        branch: ctx.branch,
        base: ctx.baseBranch,
        worktree: ctx.worktree,
        diff: ctx.diff,
        artifacts: ctx.artifacts
      }))
      const rules = rulesText(ctx.notes, harness.promptNote?.('read'))
      const firstTurn = fanoutFirstTurn({ prompt, rules, answer, asked, reuse: Boolean(reuse), resuming })

      recordFanout(taskId, child, {
        kind: 'info',
        text: `${resuming ? 'Resumed' : 'Started'} ${harness.name} session · ${child.config.model || 'default model'} · read-only · ${ctx.worktree}`
      })
      const attribution = ctx.task.pr_number != null
        ? buildPrReviewAttribution({ boardId: ctx.task.board_id, taskId, prNumber: ctx.task.pr_number, prUrl: ctx.task.pr_url })
        : buildTicketChatAttribution({
          boardId: ctx.task.board_id, taskId, epicId: ctx.task.epic_id,
          trigger: answer !== undefined ? 'answer' : resuming ? 'run_again' : 'column_trigger'
        })
      const session = startSession({
        harness, bin, cwd: ctx.worktree, model: child.config.model, permission: 'read',
        resume: reuse?.session_id ?? undefined,
        firstTurn,
        maxTurns: ctx.maxTurns,
        idleTimeoutMin: ctx.idleTimeoutMin,
        spawn: d.spawn,
        onEvent: (e) => recordFanout(taskId, child, e),
        ...sessionCallbacks({ db: d.db, changed }, {
          taskId, runId: child.runId, columnId: a.columnId, attribution, requestedModel: child.config.model,
          isDetached: () => false // fan-out has never had a detached guard; the group's own cancel covers it
        })
      })
      child.stop = session.kill
      child.forceStop = session.forceKill
      if (a.killReason) session.kill(a.killReason)
      finishFanoutChild(taskId, a, child, await session.result)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      recordFanout(taskId, child, { kind: 'info', text: msg })
      finishFanoutChild(taskId, a, child, { type: 'failed', text: msg })
    }
  }

  function finishFanoutChild(taskId: number, a: FanoutActive, child: FanoutChild, o: Marker) {
    child.live = false
    child.stop = null
    child.forceStop = null
    if (a.cancelled) {
      if (!child.terminal) {
        child.terminal = true
        const run = d.db.getRun(child.runId)
        if (run?.ended_at === null) d.db.finishRun(child.runId, false, a.killReason ?? child.killReason ?? 'Stopped')
        d.db.setRunQuestion(child.runId, null)
      }
      maybeFinishCancelledFanout(taskId, a)
      return
    }
    if (o.type === 'question') {
      child.question = true
      child.terminal = false
      a.outcomes.delete(child.index)
      d.db.setRunQuestion(child.runId, o.text)
      d.db.setFanoutGroup(a.groupId, { status: 'waiting' })
      const task = d.db.getTask(taskId)
      if (a.updateStatus) {
        if (task.status === 'running' || task.status === 'queued') d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
      }
      d.notify?.('question', `Question: ${task.title}`, `${child.label}: ${o.text}`)
      changed()
      pump()
      return
    }
    child.question = false
    child.terminal = true
    const ok = o.type === 'done'
    d.db.setRunQuestion(child.runId, null) // a retried question must not leave a stale prompt behind
    d.db.finishRun(child.runId, ok, o.text)
    a.outcomes.set(child.index, o)
    maybeFinishFanout(taskId, a)
  }

  function maybeFinishFanout(taskId: number, a: FanoutActive) {
    if (a.cancelled) return maybeFinishCancelledFanout(taskId, a)
    // A question is a pause, not a terminal result: wait for every live sibling, then pause again for the
    // oldest unanswered runner instead of routing.
    const waiting = a.children.some((c) => c.question)
    if (a.children.some((c) => !c.terminal && !c.question)) return
    if (waiting) {
      d.db.setFanoutGroup(a.groupId, { status: 'waiting' })
      if (a.updateStatus) {
        const task = d.db.getTask(taskId)
        const wasRunning = task.status === 'running' || task.status === 'queued'
        if (wasRunning) d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
        if (wasRunning) {
          const asking = a.children.find((c) => c.question)
          if (asking) {
            const question = d.db.getRun(asking.runId)?.question ?? ''
            d.notify?.('question', `Question: ${task.title}`, `${asking.label}: ${question}`)
          }
        }
      }
      changed()
      return
    }

    const failed = a.children.some((c) => a.outcomes.get(c.index)?.type === 'failed')
    const summary = a.children.map((c) => {
      const o = a.outcomes.get(c.index)
      return `## ${c.label}\n${o?.text || (o?.type === 'failed' ? 'Agent reported failure' : 'Done')}`
    }).join('\n\n')
    // The single route claim: only the caller that wins it may route this group.
    const claimed = d.db.finalizeFanoutGroup(a.groupId, {
      status: failed ? 'failed' : 'succeeded',
      outcome: failed ? 'failed' : 'done',
      combined_summary: summary
    })
    if (!claimed) {
      registry.remove(taskId, a)
      changed()
      pump()
      return
    }
    routeFanout(taskId, a, !failed, summary)
  }

  function maybeFinishCancelledFanout(taskId: number, a: FanoutActive) {
    if (!a.children.every((c) => c.terminal)) return
    registry.remove(taskId, a)
    changed()
    pump()
  }

  /** Route the card from a fan-in: the same rule as an agent step, with the group's combined summary. */
  function routeFanout(taskId: number, a: FanoutActive, ok: boolean, summary: string) {
    registry.remove(taskId, a)
    try {
      if (!a.updateStatus) return
      const task = d.db.getTask(taskId)
      d.db.setStatus(taskId, ok ? 'succeeded' : 'failed')
      const trigger = a.route ? d.db.getColumn(a.columnId)?.trigger : undefined
      const limit = d.db.getSettings().maxFailureBounces
      const decision = decideRoute({
        ok, routes: a.move && task.column_id === a.columnId && trigger ? trigger : undefined,
        current: task, bounces: task.failure_bounces, limit, column: (id) => d.db.getColumn(id)
      })
      if (decision.bounces !== null) d.db.setTaskState(taskId, { failure_bounces: decision.bounces })
      if (decision.limitReached) {
        const limitMsg = limitMessage(limit)
        const runs = d.db.listFanoutRuns(a.groupId)
        const lastRun = runs[runs.length - 1]
        if (lastRun) {
          const event = { kind: 'info' as const, text: limitMsg }
          d.db.appendEvent(lastRun.id, event)
          d.push({ type: 'session', runId: lastRun.id, taskId, event })
        }
        summary = summary ? `${summary}\n${limitMsg}` : limitMsg
        d.db.setFanoutGroup(a.groupId, { combined_summary: summary })
      }
      const to = decision.target
      if (to) {
        d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
        enter(taskId, false, !ok && to.trigger?.permission === 'full' && Boolean(d.db.lastRun(taskId, to.id)))
      }
      if (decision.rests) {
        d.db.setTaskState(taskId, { attention: ok ? 'done' : 'failed' })
        d.notify?.(ok ? 'done' : 'failed', `${ok ? 'Done' : 'Failed'}: ${task.title}`,
          `${d.db.getColumn(a.columnId)?.name ?? ''}: ${summary}`)
      }
    } catch (e) {
      console.error('fan-out finish failed', e)
    } finally {
      changed()
      pump()
    }
  }

  function cancel(taskId: number, a: FanoutActive, reason: string) {
    a.cancelled = true
    a.killReason ??= reason
    d.db.cancelFanoutGroup(a.groupId)
    d.db.closeOpenRuns(taskId, reason)
    for (const child of a.children) {
      if (!child.live) child.terminal = true
      child.killReason ??= reason
      child.stop?.(reason)
    }
    if (a.updateStatus) {
      const status = d.db.getTask(taskId).status
      if (status === 'running' || status === 'waiting') d.db.setStatus(taskId, 'failed')
    }
    maybeFinishCancelledFanout(taskId, a)
    changed()
    pump()
  }

  function forceKill(a: FanoutActive) {
    a.cancelled = true
    d.db.cancelFanoutGroup(a.groupId)
    for (const child of a.children) child.forceStop?.()
  }

  function answer(taskId: number, a: FanoutActive, runId: number, text: string) {
    const child = a.children.find((c) => c.runId === runId)
    if (!child) throw new Error('This task is not waiting for an answer')
    if (d.db.getTask(taskId).status === 'waiting') d.db.setStatus(taskId, 'queued')
    if (d.db.getTask(taskId).status === 'queued') d.db.setStatus(taskId, 'running')
    d.db.setTaskState(taskId, { attention: null })
    d.db.setFanoutGroup(a.groupId, { status: 'running' })
    changed()
    void resumeFanoutChild(taskId, a, child, text)
  }

  async function resumeFanoutChild(taskId: number, a: FanoutActive, child: FanoutChild, text: string) {
    if (!a.context) {
      d.db.enqueue(taskId, true, text)
      changed()
      return pump()
    }
    await launchFanoutChild(taskId, a, child, text)
  }

  return { start, cancel, forceKill, answer }
}
