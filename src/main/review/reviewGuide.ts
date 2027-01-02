import { supportedEffort } from '../harnesses'
import { modelLabel } from '../../shared/harnesses/effort'
import { type SessionBrowser, startCardSession } from '../execution'
import { join } from 'node:path'
import { parseReviewGuide } from '../../shared/review/reviewGuide'
import type { PushEvent } from '../../shared/app/types'
import type { SessionEvent } from '../../shared/execution/types'
import type { Git } from '../platform/git'
import type { Harness } from '../harnesses'
import { buildPrReviewAttribution } from '../../shared/usage/observations'
import type { PrContext, Prs } from './prs'
import type { Spawn } from '../platform/proc'
import type { Marker } from '../../shared/execution/protocol'
import type { BoardRepository } from '../board'
import type { ExecutionRepository } from '../execution'
import type { SettingsRepository } from '../settings'
import type { UsageRepository } from '../usage'

type Db = Pick<BoardRepository, 'getBoard' | 'setTaskState'> & Pick<ExecutionRepository, 'createRun' | 'appendEvent' | 'setRunSession' | 'saveArtifact' | 'finishRun'> &
  Pick<SettingsRepository, 'getSettings'> & Pick<UsageRepository, 'allocateUsageAttempt' | 'recordUsageObservation'>

export const REVIEW_ARTIFACT = 'review-guide.json'

export function reviewGuidePrompt(context: PrContext): string {
  const filesList = context.files.length > 0 ? context.files.map((f) => `- ${f}`).join('\n') : '(no changed files)'
  const reviewsList =
    context.reviews.length > 0
      ? context.reviews.map((r) => `- ${r.author || 'reviewer'} (${r.state}): ${r.body || '(no comment)'}`).join('\n')
      : '(none)'
  const commentsList =
    context.comments.length > 0
      ? context.comments.map((c) => `- ${c.author || 'user'}: ${c.body}`).join('\n')
      : '(none)'

  return `Write a structured pull request review guide for PR #${context.number}: ${context.title}.

Branch: ${context.headRefName} -> ${context.baseRefName}
Checks: ${context.checks}

Description:
${context.body.trim() || '(no description)'}

Changed files:
${filesList}

Reviews:
${reviewsList}

Comments:
${commentsList}

Diff:
${context.diff}

IMPORTANT — READ-ONLY MODE:
- Do NOT modify any files in the repository.
- Do NOT make any commits or pushes.
- Only inspect the checkout and produce the review guide artifact.

Save the review guide as an artifact named ${REVIEW_ARTIFACT} with this JSON shape:
{"summary":"one-paragraph overview","steps":[{"id":"step-1","title":"...","description":"...","files":["path/to/file"],"hunks":[{"file":"path/to/file","startLine":1,"endLine":50}],"comments":[{"id":"c1","author":"agent","file":"path/to/file","line":10,"severity":"info|warning|issue","body":"..."}]}]}

Rules:
- Each step is one logical tour stop; order them the way a reviewer should read the PR.
- "files" and "hunks" must reference paths and line ranges from the diff above.
- "comments" are optional findings for that step; severity is "issue", "warning" or "info".
- Output valid JSON only inside the artifact block.

Output the artifact as:
<artifact name="${REVIEW_ARTIFACT}">
…valid JSON…
</artifact>

Then end with [DONE].`
}

export interface ReviewGuideDeps {
  db: Db
  git: Pick<Git, 'fetchPrRef' | 'checkoutRef' | 'removeWorktree'>
  prs: Pick<Prs, 'getPrContext' | 'prContext'>
  harnesses: Harness[]
  browser?: SessionBrowser
  resolveBin: (harnessId: string) => string | null
  spawn: Spawn
  push: (e: PushEvent) => void
  /** Guides run in `<worktreeRoot>/<board>/guide-<card>`, a throwaway checkout of the PR head. */
  worktreeRoot: string
}

export interface ReviewGuideOptions {
  harness: string
  model: string
  /** Effort level; ignored (stored as '') when the harness has no effort setting. */
  effort?: string
}

/**
 * Review guides: a read-only session per PR card, recorded as a run on the card (so it streams in Activity), in its
 * own checkout of the PR head. The card's worktree and any session in it are never touched.
 */
export function createReviewGuides(d: ReviewGuideDeps) {
  const running = new Map<number, { kill: (reason: string) => void; forceKill: () => void }>() // card id → session

  return {
    /** Set the guide going and return at once; its progress and result land on the card. */
    async start(boardId: number, prNumber: number, opts: ReviewGuideOptions) {
      const harness = d.harnesses.find((h) => h.id === opts.harness)
      if (!harness) throw new Error(`Unknown harness "${opts.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI not found`)
      const effort = supportedEffort(harness, opts.model, opts.effort)

      const pr = await d.prs.getPrContext(boardId, prNumber)
      const task = pr.task
      if (running.has(task.id)) throw new Error(`A review guide for PR #${prNumber} is already being generated`)
      let stopped: string | undefined
      running.set(task.id, {
        kill: (reason) => { stopped = reason },
        forceKill: () => { stopped = 'Interrupted (app closed)' }
      }) // claim it while we set up
      const { board } = d.db.getBoard(boardId)
      const dir = join(d.worktreeRoot, String(boardId), `guide-${task.id}`)
      let runId: number
      try {
        const context = pr.context ?? await d.prs.prContext(boardId, prNumber) // an existing card has none: fetch it
        await d.git.checkoutRef(board.repo_path, await d.git.fetchPrRef(board.repo_path, prNumber), dir)
        if (stopped) throw new Error(stopped)
        runId = d.db.createRun({ task_id: task.id, column_id: task.column_id, harness: harness.id, model: opts.model, effort })
        const record = (event: SessionEvent) => {
          if (d.db.appendEvent(runId, event)) d.push({ type: 'session', runId, taskId: task.id, event })
        }
        record({ kind: 'info', text: `Started ${harness.name} review guide · ${modelLabel(opts.model, effort)} · read-only · PR #${prNumber} head` })

        let guide: string | null = null
        let problem = 'it was not saved'
        const settings = d.db.getSettings()
        const session = startCardSession(d.browser, task.id, {
          harness, bin, cwd: dir, model: opts.model, effort: effort || undefined, permission: 'read',
          firstTurn: reviewGuidePrompt(context),
          maxTurns: settings.maxTurns,
          idleTimeoutMin: settings.idleTimeoutMin,
          spawn: d.spawn,
          onEvent: record,
          onSessionId: (id) => d.db.setRunSession(runId, id),
          onArtifact: (a) => {
            if (a.name !== REVIEW_ARTIFACT) return
            if (parseReviewGuide(a.content)) guide = a.content
            else {
              guide = null
              problem = 'it is not a valid guide (it needs a JSON object with a "steps" array)'
            }
          },
          usage: {
            attribution: buildPrReviewAttribution({ boardId, taskId: task.id, prNumber, prUrl: task.pr_url ?? null }),
            runId, requestedModel: opts.model,
            allocateAttempt: (sessionId) => d.db.allocateUsageAttempt(sessionId),
            onObservation: (observation) => { d.db.recordUsageObservation(observation) }
          },
          // Models sometimes skip or break the artifact: ask again in the same session.
          onDone: () => guide ? null
            : `The ${REVIEW_ARTIFACT} artifact can't be used: ${problem}. Save the complete guide as <artifact name="${REVIEW_ARTIFACT}">…</artifact>, then end with [DONE].`
        })
        running.set(task.id, session)
        d.push({ type: 'changed' })

        void session.result.then((m: Marker) => {
          const ok = m.type === 'done' && guide !== null
          if (guide) d.db.saveArtifact({ task_id: task.id, run_id: runId, column_id: task.column_id, name: REVIEW_ARTIFACT, content: guide })
          d.db.finishRun(runId, ok, ok ? 'Review guide saved.' : m.type === 'done' ? `Finished without a usable ${REVIEW_ARTIFACT}: ${problem}.` : m.text)
          if (!ok) d.db.setTaskState(task.id, { attention: 'failed' })
        }).catch((e) => {
          d.db.finishRun(runId, false, e instanceof Error ? e.message : String(e))
          d.db.setTaskState(task.id, { attention: 'failed' })
        }).finally(() => {
          running.delete(task.id)
          d.git.removeWorktree(board.repo_path, dir).catch(() => {})
          d.push({ type: 'changed' })
        })
      } catch (e) {
        running.delete(task.id)
        d.git.removeWorktree(board.repo_path, dir).catch(() => {})
        throw e
      }
      return { taskId: task.id, artifact: REVIEW_ARTIFACT }
    },

    /** Before deleting the card: stop its guide (its late writes to the gone rows are no-ops or caught). */
    forget: (taskId: number) => running.get(taskId)?.kill('Card deleted'),
    /** True while a guide is being generated for the card (its `guide-<card>` checkout is in use). */
    isRunning: (taskId: number) => running.has(taskId),

    /** App quitting: stop every guide session (`force` = SIGKILL). */
    killAll({ force = false } = {}) {
      for (const s of running.values()) force ? s.forceKill() : s.kill('Interrupted (app closed)')
    },
    runningCount: () => running.size
  }
}

export type ReviewGuides = ReturnType<typeof createReviewGuides>
