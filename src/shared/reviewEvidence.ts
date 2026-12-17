import type { Artifact, BoardScript, Run, VerificationEvidence } from './types'
import { evaluateVerification } from './verification'

export const REVIEW_EVIDENCE_ENTRY_LIMIT = 2_000
export const REVIEW_EVIDENCE_TOTAL_LIMIT = 16_000

export const bounded = (value: string, max = REVIEW_EVIDENCE_ENTRY_LIMIT) => {
  const limit = Math.max(0, max)
  return value.length <= limit ? value : limit === 0 ? '' : value.slice(0, Math.max(0, limit - 24)) + '\n… (truncated)'.slice(0, Math.min(24, limit))
}

/** Build a task-local, provenance-labelled evidence snapshot for Review. */
export function collectReviewEvidence(input: {
  scripts: BoardScript[]
  evidence: VerificationEvidence[]
  currentSha: string
  isDirty: boolean | null
  buildRuns: Run[]
  buildArtifacts: Artifact[]
}): string {
  const known = new Set(input.scripts.map((script) => script.id))
  const historical = input.evidence.map((e) => e.run).filter((run) => !known.has(run.check_id)).map((run) => ({
    id: run.check_id, name: run.check_id, cmd: run.cmd, args: run.args, cwd: run.cwd, env: {}, required: false, timeoutSeconds: 0
  }))
  const checks = evaluateVerification({
    checks: [...input.scripts, ...historical],
    runs: input.evidence.map((e) => e.run),
    overrides: [], currentSha: input.currentSha, isDirty: input.isDirty === true
  })
  const outputByRun = new Map(input.evidence.map((e) => [e.run.id, e.output]))
  const sections = ['## Baton-recorded Script results']
  for (const item of checks) {
    const run = item.run
    const outcome = item.outcome === 'environment_blocked' ? 'unavailable (environment_blocked)' : item.outcome
    const revision = run?.commit_sha || 'unknown revision'
    const hasRevisions = Boolean(run?.commit_sha && input.currentSha)
    const revisionMismatch = hasRevisions && run?.commit_sha !== input.currentSha
    const knownStale = run && (Boolean(run.worktree_dirty) || revisionMismatch || input.isDirty === true)
    const freshness = run ? (knownStale ? 'stale' : hasRevisions && input.isDirty === false ? 'current' : 'unknown (revision or checkout state unavailable)') : 'not applicable'
    const output = run ? outputByRun.get(run.id) : null
    sections.push([
      `Script: ${item.check.name} (${item.check.id})`, `Outcome: ${outcome}`, `Source: Baton-recorded`,
      `Revision: ${revision}`, `Freshness: ${freshness}${run?.worktree_dirty ? ' (recorded worktree dirty)' : ''}`,
      ...(revisionMismatch ? [`Current revision: ${input.currentSha}`] : []),
      ...(run && input.isDirty ? ['Current worktree: dirty'] : []),
      `Command: ${run ? [run.cmd, ...run.args].join(' ') : `${item.check.cmd} ${item.check.args.join(' ')}`.trim()}`,
      ...(run ? [`Exit code: ${run.exit_code === null ? 'none' : run.exit_code}`, `Output reference: ${run.output_ref ?? 'none'}`, `Output:\n${output === null || output === undefined ? '(unavailable: output missing)' : bounded(output)}`] : ['Output: (not run)'])
    ].join('\n'))
  }

  sections.push('## Agent-reported Build evidence')
  const orderedRuns = input.buildRuns.filter((r) => r.ended_at !== null).sort((a, b) => b.id - a.id)
  const reportArtifacts = input.buildArtifacts.filter((a) => orderedRuns.some((r) => r.id === a.run_id) && /check|test|report|verify|build/i.test(a.name))
  for (const run of orderedRuns) {
    const revision = run.head_sha || 'unknown revision'
    const revisionNote = run.head_sha ? `session finished at ${run.head_sha}` : 'unknown revision'
    if (run.summary?.trim()) sections.push([
      `Build run ${run.id} summary (agent-reported; not a check result)`, `Source: agent summary`, `Revision: ${revisionNote}`,
      `Freshness: ${input.currentSha && run.head_sha && input.currentSha !== run.head_sha ? `mismatched (current ${input.currentSha})` : 'unknown (Build run cleanliness was not recorded)'}`, `Report:\n${bounded(run.summary.trim())}`
    ].join('\n'))
  }
  for (const artifact of reportArtifacts) {
    const run = orderedRuns.find((r) => r.id === artifact.run_id)!
    const mismatch = input.currentSha && run.head_sha && input.currentSha !== run.head_sha
    sections.push([
      `Build artifact: ${artifact.name} (artifact ${artifact.id}, run ${run.id})`, 'Source: agent-reported artifact', `Revision: ${run.head_sha || 'unknown revision'}`,
      `Freshness: ${mismatch ? `mismatched (current ${input.currentSha})` : 'unknown (Build run cleanliness was not recorded)'}`,
      `Artifact reference: ${artifact.name}#${artifact.id}`, `Report:\n${bounded(artifact.content.trim())}`
    ].join('\n'))
  }
  let remaining = REVIEW_EVIDENCE_TOTAL_LIMIT
  const result: string[] = []
  for (const section of sections) {
    if (remaining <= 0) { result.push('… (additional evidence omitted: total limit reached)'); break }
    const part = bounded(section, Math.min(REVIEW_EVIDENCE_ENTRY_LIMIT, remaining))
    result.push(part)
    remaining -= part.length + 2
  }
  return result.join('\n\n')
}
