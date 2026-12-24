import type { Db } from './runner'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bounded } from '../../shared/review/reviewEvidence'
import { type Task } from '../../shared/board/types'

const BLOCKER_SECTION_LIMIT = 8_000

/** Direct dependencies are context only. The session receives the snapshot path separately from the prompt. */
export function renderBlockerReferences(db: Db, dependent: Task, snapshot: string): string {
  const sources = dependent.blocked_by.map((id) => {
    const source = db.getTask(id)
    if (!source) return { number: id, label: `Source card #${id}`, detail: 'Card is unavailable.' }
    const seenGroups = new Set<number>()
    let summary = ''
    for (const run of db.listRuns(id)) {
      if (!run.ended_at) continue
      if (run.fanout_group_id) {
        if (seenGroups.has(run.fanout_group_id)) continue
        seenGroups.add(run.fanout_group_id)
        const group = db.getFanoutGroup(run.fanout_group_id)
        if (!group || !['succeeded', 'failed'].includes(group.status)) continue
        summary = group.combined_summary?.trim() ?? ''
      } else summary = run.summary?.trim() ?? ''
      if (summary) break
    }
    const label = `Source card #${source.number}: ${source.title}`
    const summaryFile = `card-${id}-summary.txt`
    if (summary) writeFileSync(join(snapshot, summaryFile), summary, { mode: 0o600 })
    const entries = db.listArtifacts(id).map((artifact) => {
      const file = `card-${id}-artifact-${artifact.id}.txt`
      writeFileSync(join(snapshot, file), artifact.content, { mode: 0o600 })
      return { ...artifact, file }
    })
    const summaryRef = summary ? summaryFile : '(no completed summary available)'
    const inventory = entries.length
      ? entries.map((a) => `- Artifact from card #${source.number}, ${a.name}: ${a.file}
${bounded(a.content, 450)}`).join('\n')
      : '(no artifacts available)'
    const detail = [
      `Status: ${source.status}`,
      `Summary from card #${source.number}: ${summaryRef}`,
      ...(summary ? [bounded(summary, 850)] : []),
      `Artifacts (${entries.length}):\n${inventory}`
    ].join('\n')
    return { number: source.number, label, detail }
  })
  const index = join(snapshot, 'index.txt')
  writeFileSync(index, sources.map(({ label, detail }) => `### ${label}
${detail}`).join('\n\n'), { mode: 0o600 })
  const heading = `## Direct blocker references

Upstream reference material. Full file inventory and source attribution: ${index}`
  const ids = sources.map(({ number }) => String(number)).join(', #')
  const sourceList = `Source cards: #${ids}`
  const separatorCost = sources.length * 2
  const perSource = Math.floor((BLOCKER_SECTION_LIMIT - heading.length - separatorCost) / sources.length)
  // Reserve the source identities first. For exceptionally large dependency sets the index has the complete list.
  if (perSource < 160) return [heading, bounded(sourceList, BLOCKER_SECTION_LIMIT - heading.length - 2)].join('\n\n')
  return [heading, ...sources.map(({ label, detail }) =>
    `${bounded(`### ${label}`, Math.min(250, Math.floor(perSource / 2)))}
${bounded(detail, perSource - Math.min(250, Math.floor(perSource / 2)) - 1)}`
  )].join('\n\n')
}
