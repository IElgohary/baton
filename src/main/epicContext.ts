import { EPIC_TASKS_ARTIFACT, type Epic, type Task } from '../shared/types'
import type { Db } from './db'

const epicTasksProposalInstructions = `If asked to propose follow-up cards, save an artifact named ${EPIC_TASKS_ARTIFACT} for review in the epic.
Use a JSON array of {"title": "...", "description": "...", "blockedBy": [], "blockedByCards": []}.
blockedBy contains zero-based indexes of earlier proposals in the array. blockedByCards contains the displayed card numbers of existing blockers in this epic.
Set the optional workflow field to a listed workflow ID to override the draft default.`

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

