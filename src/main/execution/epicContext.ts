import { EPIC_TASKS_ARTIFACT, type Epic } from '../../shared/epics/types'
import { type Task } from '../../shared/board/types'
import { bounded } from '../../shared/review/reviewEvidence'
import type { Db as RunnerDb } from './runner'
type Db = Pick<RunnerDb, 'getBoard' | 'lastSummary'>

/** What makes a card safe to hand to an agent that has seen nothing else. Used wherever an agent proposes cards. */
export const SELF_CONTAINED_CARDS = `Write each description so an agent that sees only that card can do the work. Include:
- the goal, and why it matters;
- what is in scope, and what is out of scope or belongs to another card;
- every decision, name, format or constraint from the epic or this conversation that affects the work, spelled out
  (never "as discussed" or "see the epic");
- the files or areas to start from, where you know them;
- acceptance criteria that can be checked.
If a card needs another card's result, say exactly what it needs and list that card as a blocker: the agent then gets
that card's branch, summary and documents. If two cards cannot be described without each other, make them one card.
Before saving, reread each description as if it were all you had been given, and add what is missing.`

const EPIC_DESCRIPTION_LIMIT = 6_000
const EPIC_SIBLINGS_LIMIT = 2_000

/** The safety net for an ordinary epic card: the epic's own text and which work belongs to other cards. Bounded. */
export function renderEpicBackground(db: Db, epic: Epic, task: Task, withDescription: boolean): string {
  const others = db.getBoard(epic.board_id).tasks
    .filter((card) => card.epic_id === epic.id && card.id !== task.id && !card.uses_epic_context)
    .sort((a, b) => a.number - b.number)
    .map((card) => `- #${card.number} ${bounded(card.title, 120)}${task.blocked_by.includes(card.id) ? ' (this card builds on it)' : ''}`)
  let kept = others.length
  while (kept > 0 && others.slice(0, kept).join('\n').length > EPIC_SIBLINGS_LIMIT) kept--
  const description = withDescription ? epic.description.trim() : ''
  if (!description && !others.length) return ''
  return [
    `## Background: epic "${bounded(epic.title, 200)}"\n\nThis card is one part of the epic. Use this as reference; do only what the card asks.`,
    description && bounded(description, EPIC_DESCRIPTION_LIMIT),
    others.length > 0 && `Work that belongs to other cards, not this one:\n${others.slice(0, kept).join('\n')}${kept < others.length ? `\n- … and ${others.length - kept} more` : ''}`
  ].filter(Boolean).join('\n\n')
}

/** Added to every automatic step: settle whether the card has enough context before working, and keep to its scope. */
export const SCOPE_CHECK = `## Before you start

Check that you can do this step with what you have. Look for anything missing in the code first, then in the background
and blocker references supplied here, if any. If a missing requirement or decision would change the result, ask the user
with [QUESTION] instead of guessing. Settle minor details yourself and state what you assumed. Stay within this card's scope.`

export const REVIEW_SCOPE_CHECK = `## Scope of this review

Judge the change against this card's own description and acceptance criteria. Work that belongs to another card is not a
defect here. Breaking existing behavior, or contradicting a decision stated in the card or its epic, is.`

const epicTasksProposalInstructions = `If asked to propose follow-up cards, save an artifact named ${EPIC_TASKS_ARTIFACT} for review in the epic.
Use a JSON array of {"title": "...", "description": "...", "blockedBy": [], "blockedByCards": []}.
blockedBy contains zero-based indexes of earlier proposals in the array. blockedByCards contains the displayed card numbers of existing blockers in this epic.
Set the optional workflow field to a listed workflow ID to override the draft default.
${SELF_CONTAINED_CARDS}`

export function renderEpicContext(db: Db, epic: Epic, contextCard?: Task): string {
  const { board, columns, tasks, workflows = [] } = db.getBoard(epic.board_id)
  const cards = tasks.filter((card) => card.epic_id === epic.id && card.id !== contextCard?.id).sort((a, b) => a.number - b.number)
  const cardDetails = cards.map((card) => {
    const column = columns.find((c) => c.id === card.column_id)
    const workflow = workflows.find((w) => w.id === card.workflow_id)
    const blockers = card.blocked_by.map((id) => tasks.find((candidate) => candidate.id === id))
      .flatMap((blocker) => blocker ? [`#${blocker.number}`] : [])
    const summary = db.lastSummary(card.id)
    return [
      `### #${card.number} ${card.title}`,
      `Stage: ${column?.name ?? 'Unknown'} · ${card.status}${workflow ? ` · ${workflow.name}` : ''}`,
      card.branch && `Branch: ${card.branch}`,
      card.pr_url && `Pull request: ${card.pr_url}`,
      blockers.length > 0 && `Depends on: ${blockers.join(', ')}`,
      card.description.trim(),
      summary.trim() && `Latest handoff: ${summary.trim()}`
    ].filter(Boolean).join('\n')
  })
  const entries = workflows.map((workflow) => {
    const entry = columns.find((c) => c.id === workflow.entry_column_id)
    return `- ${workflow.name} (ID ${workflow.id}, starts at ${entry?.name ?? 'Unknown'})`
  })
  return [
    `## Epic: ${epic.title}\n\n${epic.description}`,
    `Repository: ${board.name}\nBase branch: ${board.base_branch}`,
    entries.length > 0 && `### Board workflows\n\n${entries.join('\n')}`,
    cardDetails.length > 0 && `### Existing epic cards\n\n${cardDetails.join('\n\n')}`,
    epic.draft?.length && `### Pending epic draft\n\n${JSON.stringify(epic.draft, null, 2)}`,
    contextCard?.epic_base_sha && `This card's worktree contains the combined epic changes. Use it as the scope of QA or review. For pull request review instructions, review the combined epic as the proposed change. Its comparison base is commit ${contextCard.epic_base_sha}.`,
    'Use the epic specification and the listed card states, branches and PRs as reference for the current task.',
    epicTasksProposalInstructions
  ].filter(Boolean).join('\n\n')
}
