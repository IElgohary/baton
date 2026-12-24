import type { Artifact, Run } from '../execution/types'
import type { BoardScript, VerificationEvidence } from '../verification/types'
import { evaluateVerification } from '../verification/verification'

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
  const historical = input.evidence.flatMap(({ run }) => {
    if (known.has(run.check_id)) return []
    known.add(run.check_id)
    return [{ id: run.check_id, name: run.check_id, cmd: run.cmd, args: run.args, cwd: run.cwd, env: {}, required: false, timeoutSeconds: 0 }]
  })
  const checks = evaluateVerification({
    checks: [...input.scripts, ...historical],
    runs: input.evidence.map((e) => e.run),
    overrides: [], currentSha: input.currentSha, isDirty: input.isDirty === true
  })
  const outputByRun = new Map(input.evidence.map((e) => [e.run.id, e.output]))
  const sections: { date: string; id: number; reference: string; text: string }[] = []
  const add = (date: string, id: number, reference: string, lines: string[]) =>
    sections.push({ date: date.replace('T', ' '), id, reference, text: bounded(lines.join('\n')) })
  for (const item of checks) {
    const run = item.run
    const outcome = item.outcome === 'environment_blocked' ? 'unavailable (environment_blocked)' : item.outcome
    const revision = run?.commit_sha || 'unknown revision'
    const hasRevisions = Boolean(run?.commit_sha && input.currentSha)
    const revisionMismatch = hasRevisions && run?.commit_sha !== input.currentSha
    const knownStale = run && (Boolean(run.worktree_dirty) || revisionMismatch || input.isDirty === true)
    const freshness = run ? (knownStale ? 'stale' : hasRevisions && input.isDirty === false ? 'current' : 'unknown (revision or checkout state unavailable)') : 'not applicable'
    const output = run ? outputByRun.get(run.id) : null
    add(run?.ended_at || run?.started_at || '', run?.id ?? 0, run ? `Script run #${run.id} (${item.outcome})` : `Script ${item.check.id} (not run)`, [
      `Script: ${item.check.name} (${item.check.id})`, `Outcome: ${outcome}`, `Source: Baton-recorded`,
      `Revision: ${revision}`, `Freshness: ${freshness}${run?.worktree_dirty ? ' (recorded worktree dirty)' : ''}`,
      ...(revisionMismatch ? [`Current revision: ${input.currentSha}`] : []),
      ...(run && input.isDirty ? ['Current worktree: dirty'] : []),
      `Command: ${run ? [run.cmd, ...run.args].join(' ') : `${item.check.cmd} ${item.check.args.join(' ')}`.trim()}`,
      ...(run ? [`Exit code: ${run.exit_code === null ? 'none' : run.exit_code}`, `Output reference: ${run.output_ref ?? 'none'}`, `Output:\n${output === null || output === undefined ? '(unavailable: output missing)' : bounded(output)}`] : ['Output: (not run)'])
    ])
  }

  const orderedRuns = input.buildRuns.filter((r) => r.ended_at !== null)
  const runById = new Map(orderedRuns.map((r) => [r.id, r]))
  for (const run of orderedRuns) {
    const revision = run.head_sha || 'unknown revision'
    const revisionNote = run.head_sha ? `session finished at ${run.head_sha}` : 'unknown revision'
    if (run.summary?.trim()) add(run.ended_at || run.started_at, run.id, `Build run #${run.id}`, [
      `Build run ${run.id} summary (agent-reported; not a check result)`, `Source: agent summary`, `Revision: ${revisionNote}`,
      `Freshness: ${input.currentSha && run.head_sha && input.currentSha !== run.head_sha ? `mismatched (current ${input.currentSha})` : 'unknown (Build run cleanliness was not recorded)'}`, `Report:\n${bounded(run.summary.trim())}`
    ])
  }
  for (const artifact of input.buildArtifacts) {
    const run = runById.get(artifact.run_id)
    if (!run) continue
    const mismatch = input.currentSha && run.head_sha && input.currentSha !== run.head_sha
    add(artifact.updated_at, artifact.id, `artifact #${artifact.id}`, [
      `Build artifact: ${artifact.name} (artifact ${artifact.id}, run ${run.id})`, 'Source: agent-reported artifact', `Revision: ${run.head_sha || 'unknown revision'}`,
      `Freshness: ${mismatch ? `mismatched (current ${input.currentSha})` : 'unknown (Build run cleanliness was not recorded)'}`,
      `Artifact reference: ${artifact.name}#${artifact.id}`, `Report:\n${bounded(artifact.content.trim())}`
    ])
  }
  sections.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id)
  if (!sections.length) return 'No recorded Scripts or completed Build evidence.'
  const full = sections.map(({ text }) => text).join('\n\n')
  if (full.length <= REVIEW_EVIDENCE_TOTAL_LIMIT) return full
  // Keep the newest items that fit beside a reference to every item left out.
  let result = ''
  for (let kept = sections.length - 1; kept >= 0; kept--) {
    const omitted = sections.slice(kept)
    const notice = `… (${omitted.length} additional evidence items omitted. References: ${omitted.map(({ reference }) => reference).join(', ')})`
    result = [...sections.slice(0, kept).map(({ text }) => text), notice].join('\n\n')
    if (result.length <= REVIEW_EVIDENCE_TOTAL_LIMIT) return result
  }
  return bounded(result, REVIEW_EVIDENCE_TOTAL_LIMIT)
}
