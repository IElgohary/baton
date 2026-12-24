/** Instructions appended to a session's first turn: how the agent reports back. Harness-agnostic. */
export function protocol({ questions }: { questions: boolean }): string {
  return `

---
How this session works (you are running inside a kanban app, not a chat):
- Keep working until this step is completely finished. Then end your final reply with a line containing only [DONE].
  If it cannot be done, end your reply with a line starting with [FAILED] followed by the reason.
${questions
    ? `- If you need a decision or information from the user, end your reply with a line containing only [QUESTION],
  followed by your question. Your session pauses until the user answers; the answer arrives as the next message.`
    : '- Nobody can answer questions in this step: make reasonable assumptions and state them.'}
- To save a document for the user and for later steps (plan, report, notes, diagram…), put it in your reply as:
<artifact name="plan.md">
…full content…
</artifact>
  Saving again with the same name replaces it. Artifacts are stored by the app, not in the repository.`
}

/** Sent when a turn ends without a marker (early reply, background work, blocked tool…). */
export const CONTINUE_PROMPT =
  'Continue working on this step. If background tasks or subagents are still running, wait for them and use their results. ' +
  'When everything is finished, end your reply with a line containing only [DONE] ([FAILED] <reason> if it cannot be done, ' +
  'or [QUESTION] followed by your question if you need the user and questions are allowed).'

export type Marker = { type: 'done' | 'failed' | 'question'; text: string }

/** The [DONE] / [FAILED] / [QUESTION] marker at the end of a reply; null if there is none yet. */
export function markerOf(response: string): Marker | null {
  const trimEnd = (s: string) => s.replace(/[`*_\s]+$/, '')
  const t = trimEnd(response.trim())
  if (t.endsWith('[DONE]')) return { type: 'done', text: trimEnd(t.slice(0, -6)).trim() }
  const f = t.lastIndexOf('[FAILED]')
  if (f >= 0 && !t.slice(f).includes('\n')) {
    return { type: 'failed', text: [t.slice(0, f).trim(), t.slice(f + 8).trim()].filter(Boolean).join('\n') || 'Agent reported failure' }
  }
  const q = t.lastIndexOf('[QUESTION]')
  if (q >= 0) {
    // The question usually follows the marker, but models also write it first and end with a bare [QUESTION].
    const after = t.slice(q + 10).replace(/^[\s:*`_]+/, '').trim()
    const question = after || trimEnd(t.slice(0, q)).trim()
    if (question) return { type: 'question', text: question }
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
