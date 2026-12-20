export interface SessionArtifact { name: string; content: string }

const ARTIFACT = /<artifact\s+name\s*=\s*"([^"]+)"\s*>\n?([\s\S]*?)\n?<\/artifact>/g
const safeName = (n: string) => n.trim().replace(/[^\w.-]+/g, '-').slice(0, 100) || 'artifact'

/** Pull `<artifact name="…">…</artifact>` blocks out of a reply; the rest keeps a `[artifact: name]` stub. */
export function extractArtifacts(text: string): { artifacts: SessionArtifact[]; rest: string } {
  const artifacts = [...text.matchAll(ARTIFACT)].map((m) => ({ name: safeName(m[1]), content: m[2] }))
  return { artifacts, rest: text.replace(ARTIFACT, (_, n: string) => `[artifact: ${safeName(n)}]`) }
}

/** The completed reply may replay the last streamed message and finish saves missing from its deltas. */
export function mergeArtifacts(streamed: SessionArtifact[], final: SessionArtifact[]): SessionArtifact[] {
  let streamIndex = streamed.length - 1
  // Match from the end to anchor the reply to the latest occurrence, even when earlier messages saved identical content.
  for (let i = final.length - 1; i >= 0 && streamIndex >= 0; i--) {
    const artifact = streamed[streamIndex]
    if (artifact.name === final[i].name && artifact.content === final[i].content) {
      streamIndex--
    }
  }
  // If there is overlap, the reply supplies the matched suffix in order. Otherwise it contains new saves.
  return streamed.slice(0, streamIndex + 1).concat(final)
}
