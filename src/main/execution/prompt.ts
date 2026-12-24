import { protocol } from '../../shared/execution/protocol'
import { PR_RULES_REMINDER } from '../../shared/review/comment-drafts'

/** Fills `{{a.b}}` placeholders; unknown ones become ''. */
export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '')
}

/** A compact handoff for a fresh builder: what the previous one did, not its transcript. */
export function renderHandoff(summary: string, log: string, stat: string): string {
  return [
    '## Handoff from the previous builder',
    `### Previous builder summary\n\n${summary.trim() || '(no summary)'}`,
    `### Commits since the base branch\n\n${log.trim() || '(no commits)'}`,
    `### Changes since the base branch\n\n${stat.trim() || '(no changes)'}`
  ].join('\n\n')
}

/** The plain data a prompt can name. The caller reads the database and Git; this only lays the values out. */
export interface PromptInput {
  task: { title: string; description: string }
  epic: { title: string; description: string }
  prevSummary: string
  /** Latest non-passing script output for the card, already formatted. */
  scriptOutput: string
  column: { name: string }
  boardName: string
  branch: string
  base: string
  worktree: string
  diff: string
  artifacts: { name: string; content: string }[]
}

/** The variables every agent and fan-out prompt can use. Attachment sections are added by the agent step only. */
export function promptVariables(i: PromptInput): Record<string, string> {
  return {
    'task.title': i.task.title,
    'task.description': i.task.description,
    'epic.title': i.epic.title,
    'epic.description': i.epic.description,
    'prev.summary': i.prevSummary,
    'script.output': i.scriptOutput,
    // Exact compatibility alias for custom prompts written before scripts were generalized.
    'verification.output': i.scriptOutput,
    'column.name': i.column.name,
    'board.name': i.boardName,
    branch: i.branch,
    base: i.base,
    worktree: i.worktree,
    diff: i.diff,
    artifacts: i.artifacts.map((x) => `### ${x.name}\n\n${x.content}`).join('\n\n'),
    ...Object.fromEntries(i.artifacts.map((x) => [`artifact.${x.name}`, x.content]))
  }
}

/** The rules a fresh session needs: merge notes, the harness's own note, and the question protocol. */
export function rulesText(notes: string[], harnessNote: string | undefined, inconclusive = false, prReview = false): string {
  return (notes.length ? `\n\n${notes.join('\n')}` : '') + (harnessNote ?? '') + protocol({ questions: true, inconclusive, prReview })
}

/**
 * Whether the plan artifact was written after the builder's run. SQLite timestamps have second precision: an equal
 * `updated_at` is the builder's own plan unless the artifact was written by a later run.
 */
export function isPlanNewer(
  plan: { updated_at: string; run_id: number },
  builder: { id: number; ended_at: string | null }
): boolean {
  return !builder.ended_at || plan.updated_at > builder.ended_at ||
    (plan.updated_at === builder.ended_at && plan.run_id > builder.id)
}

/** A fresh builder's first turn after a correction: the prompt, the rules, then the handoff. */
export function freshBuilderTurn(prompt: string, rules: string, handoff: string): string {
  return `${prompt}${rules}\n\n${handoff}`
}

/** A resumed builder already knows the task: send only the new findings and what changed. */
export function resumedCorrectionTurn(i: {
  context: string
  /** The failed review's `review.md` content, if any. */
  review: string | undefined
  /** The failed review's summary, used when it has no `review.md`. */
  reviewSummary: string | null | undefined
  /** The plan's content, sent only when it was written after the builder's run. */
  plan: string | undefined
  planIsNewer: boolean
  notes: string[]
}): string {
  const findings: string[] = []
  if (i.review?.trim()) findings.push(`### review.md\n\n${i.review.trim()}`)
  if (i.reviewSummary) findings.push(`### Failed review summary\n\n${i.reviewSummary}`)
  return [
    i.context,
    findings.length ? `Latest review findings:\n\n${findings.join('\n\n')}` : 'Latest review findings:\n\nNo findings were recorded.',
    ...(i.planIsNewer ? [`Plan (updated since the previous build):\n\n${i.plan}`] : []),
    ...(i.notes.length ? [`Notes:\n\n${i.notes.join('\n')}`] : []),
    'Fix the findings listed above. Commit your changes with a clear message, then summarize what you changed.'
  ].join('\n\n')
}

export interface AgentTurnInput {
  /** The user's message starts a new session: it is the whole instruction. */
  fresh: boolean
  /** A user message (answer, follow-up or new session) is part of this turn. */
  hasMessage: boolean
  isPrSession: boolean
  /** The turn continues the run's stored harness session. */
  reuse: boolean
  /** The question the last run asked, if any. */
  lastQuestion: string | null | undefined
  context: string
  prompt: string
  userTurnText: string
  rules: string
}

/** The first turn of an ordinary agent session (not a correction). */
export function agentFirstTurn(t: AgentTurnInput): string {
  if (t.fresh) {
    return `${t.context}\n\nInstruction from the user:\n${t.userTurnText}${t.isPrSession ? `\n\n${PR_RULES_REMINDER}` : ''}${t.rules}`
  }
  if (t.hasMessage) {
    if (t.isPrSession) {
      return t.reuse
        ? `${t.userTurnText}\n\n${PR_RULES_REMINDER}`
        : `${t.prompt}\n\n${PR_RULES_REMINDER}${t.rules}\n\nFollow-up from user:\n${t.userTurnText}`
    }
    if (t.reuse) return t.userTurnText
    if (t.lastQuestion) return `${t.prompt}\n\nYou asked the user: ${t.lastQuestion}\nTheir answer: ${t.userTurnText}${t.rules}`
    return `${t.prompt}\n\nMessage from the user:\n${t.userTurnText}${t.rules}`
  }
  return t.reuse ? `Run this step again on the current state of the worktree.\n\n${t.prompt}` : t.prompt + t.rules
}

/** The first turn of a fan-out child: an answer, a resumed run, or a new run. */
export function fanoutFirstTurn(i: {
  prompt: string
  rules: string
  /** The user's answer, when this turn answers a question. */
  answer: string | undefined
  /** The question the runner asked. */
  asked: string | null
  reuse: boolean
  resuming: boolean
}): string {
  if (i.answer !== undefined) {
    return i.reuse ? i.answer : `${i.prompt}\n\nYou asked the user: ${i.asked ?? ''}\nTheir answer: ${i.answer}${i.rules}`
  }
  if (i.resuming && i.reuse) return `Run this step again on the current state of the worktree.\n\n${i.prompt}`
  return i.prompt + i.rules
}
