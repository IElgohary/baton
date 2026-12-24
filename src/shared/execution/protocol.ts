/** Instructions appended to a session's first turn: how the agent reports back. Harness-agnostic. */
export function protocol({ questions, inconclusive = false, prReview = false }: { questions: boolean; inconclusive?: boolean; prReview?: boolean }): string {
  return `

---
How this session works (you are running inside a kanban app, not a chat):
- Keep working until this step is completely finished. Then end your final reply with a line containing only [DONE].
  If it cannot be done, end your reply with a line starting with [FAILED] followed by the reason.${inconclusive && !prReview ? ' Reserve [FAILED] for an actionable defect.' : ''}
${inconclusive ? '- If you cannot reach a verdict because evidence is missing, end with a line starting with [INCONCLUSIVE] followed by what evidence is missing and why it prevents a verdict. This must be a nonempty explanation. First read what you can yourself in your working directory: a truncated excerpt is not missing evidence.' : ''}
${questions
    ? `- If you need a decision or information from the user, end your reply with a line containing only [QUESTION],
  followed by your question. Your session pauses until the user answers; the answer arrives as the next message.`
    : '- Nobody can answer questions in this step: make reasonable assumptions and state them.'}
- To save a document for the user and for later steps (plan, report, notes, diagram…), put it in your reply as:
<artifact name="plan.md">
…full content…
</artifact>
  Saving again with the same name replaces it. Artifacts are stored by the app, not in the repository.${prReview ? `
- This step reviews a pull request. Defects you find are its result, not a failure: report them and end with [DONE],
  however serious they are. Use [FAILED] only if the review itself could not run.` : ''}`
}

/** Sent when a turn ends without a marker (early reply, background work, blocked tool…). */
export const CONTINUE_PROMPT =
  'Continue working on this step. If background tasks or subagents are still running, wait for them and use their results. ' +
  'When everything is finished, end your reply with a line containing only [DONE] ([FAILED] <reason> if it cannot be done, ' +
  'or [QUESTION] followed by your question if you need the user and questions are allowed).'

export type Marker = { type: 'done' | 'failed' | 'question' | 'inconclusive'; text: string }

/**
 * One rule: the first [FAILED] / [QUESTION] / [INCONCLUSIVE] that starts a line is the outcome and owns everything after
 * it, even a later [DONE]. Without one, a marker counts only as the very last thing in the reply.
 */
export function markerOf(response: string): Marker | null {
  const text = response.trim()
  const closingLine = /^[ \t]*[*_`]{0,3}\[(FAILED|QUESTION|INCONCLUSIVE)\][*_`]{0,3}(?=[\s:]|$)/m.exec(text)
  const marker = closingLine ?? /[*_`]{0,3}\[(DONE|FAILED|QUESTION|INCONCLUSIVE)\][*_`\s]*$/.exec(text)
  if (!marker) return null
  const before = text.slice(0, marker.index).trim()
  const explanation = text.slice(marker.index + marker[0].length).replace(/^\s*:?\s*/, '').trim()
  switch (marker[1]) {
    case 'DONE': return { type: 'done', text: before }
    case 'FAILED': return { type: 'failed', text: [before, explanation].filter(Boolean).join('\n') || 'Agent reported failure' }
    case 'QUESTION': return explanation || before ? { type: 'question', text: explanation || before } : null
    case 'INCONCLUSIVE': return { type: 'inconclusive', text: explanation ? [before, explanation].filter(Boolean).join('\n') : '' }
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
