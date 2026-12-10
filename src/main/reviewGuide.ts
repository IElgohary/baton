import type { PrContext } from './prs'
import type { Db } from './db'
import type { Git } from './git'
import type { Harness } from './harnesses/types'
import type { Prs } from './prs'
import { startSession, type Spawn } from './session'
import { buildPrReviewAttribution } from '../shared/analytics'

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
  git: Git
  prs: Prs
  harnesses: Harness[]
  resolveBin: (harnessId: string) => string | null
  spawn: Spawn
}

export interface ReviewGuideOptions {
  harness: string
  model: string
}

export function createReviewGuides(d: ReviewGuideDeps) {
  return {
    async start(boardId: number, prNumber: number, opts: ReviewGuideOptions) {
      const harness = d.harnesses.find((h) => h.id === opts.harness)
      if (!harness) throw new Error(`Unknown harness "${opts.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI not found`)

      const prResult = await d.prs.getPrContext(boardId, prNumber)
      const { task } = prResult
      const worktreePath = task.worktree_path
      if (!worktreePath) throw new Error(`PR #${prNumber} card has no worktree`)

      const { board } = d.db.getBoard(boardId)
      if (prResult.reused && task.branch) {
        await d.git.fetchPrHead(board.repo_path, prNumber, task.branch)
        await d.git.resetHard(worktreePath, task.branch)
      }

      const context = prResult.context ?? {
        number: prNumber,
        title: task.title,
        body: '',
        headRefName: task.branch ?? '',
        baseRefName: board.base_branch,
        files: [],
        comments: [],
        reviews: [],
        checks: 'none' as const,
        diff: '',
        diffTruncated: false
      }

      const beforeHead = await d.git.headSha(worktreePath)
      let savedArtifact = false

      const session = startSession({
        harness,
        bin,
        cwd: worktreePath,
        model: opts.model,
        permission: 'read',
        firstTurn: reviewGuidePrompt(context),
        maxTurns: 1,
        idleTimeoutMin: 10,
        spawn: d.spawn,
        onEvent: () => {},
        onSessionId: () => {},
        onArtifact: (a) => {
          if (a.name === REVIEW_ARTIFACT) {
            d.db.upsertArtifact(task.id, REVIEW_ARTIFACT, a.content)
            savedArtifact = true
          }
        },
        usage: {
          attribution: buildPrReviewAttribution({
            boardId,
            taskId: task.id,
            prNumber,
            prUrl: task.pr_url ?? null
          }),
          runId: null,
          requestedModel: opts.model,
          allocateAttempt: (sessionId) => d.db.allocateUsageAttempt(sessionId),
          onObservation: (observation) => { d.db.recordUsageObservation(observation) }
        }
      })

      const marker = await session.result
      const dirty = await d.git.isDirty(worktreePath)
      const afterHead = await d.git.headSha(worktreePath)

      if (dirty || afterHead !== beforeHead) {
        await d.git.resetHard(worktreePath, beforeHead)
        throw new Error(
          `Read-only violation: worktree was modified during review guide session (dirty=${dirty}, headChanged=${afterHead !== beforeHead})`
        )
      }

      if (marker.type === 'failed') {
        throw new Error(marker.text)
      }

      if (!savedArtifact) {
        throw new Error(`Review guide session finished without producing ${REVIEW_ARTIFACT}`)
      }

      return { taskId: task.id, artifact: REVIEW_ARTIFACT }
    }
  }
}

export type ReviewGuides = ReturnType<typeof createReviewGuides>
