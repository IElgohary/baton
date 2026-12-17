import { describe, expect, it } from 'vitest'
import type { Artifact, BoardScript, Run, VerificationEvidence } from './types'
import { collectReviewEvidence } from './reviewEvidence'

const script: BoardScript = { id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '.', env: {}, required: true, timeoutSeconds: 30 }
const evidence = (patch: Partial<VerificationEvidence['run']> = {}, output: string | null = 'ok'): VerificationEvidence => ({
  run: { id: 1, board_id: 1, task_id: 1, check_id: 'unit', commit_sha: 'rev-a', cmd: 'npm', args: ['test'], cwd: '.', worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '', ended_at: '', output_ref: 'out-1', ...patch }, output
})
const build: Run = { id: 2, task_id: 1, column_id: 4, harness: 'fake', model: '', session_id: null, started_at: '', ended_at: '', ok: 1, summary: 'Tests passed: unit suite', question: null, worktree: '/w', branch: 'b', head_sha: 'rev-old', fanout_group_id: null, runner_index: null, runner_label: null }
const collect = (runs: VerificationEvidence[] = [evidence()], overrides: Partial<Parameters<typeof collectReviewEvidence>[0]> = {}) => collectReviewEvidence({
  scripts: [script], evidence: runs, currentSha: 'rev-a', isDirty: false, buildRuns: [build], buildArtifacts: [], ...overrides
})

describe('Review evidence', () => {
  it('reports passing results and missing output without changing the result', () => {
    const result = collect([evidence({}, null)])
    expect(result).toContain('Outcome: passed')
    expect(result).toContain('(unavailable: output missing)')
    expect(result).toContain('Output reference: out-1')
  })

  it('reports failure, configured not-run checks, and stale revisions', () => {
    const result = collect([evidence({ outcome: 'failed', exit_code: 1, commit_sha: 'rev-old' })], { evidence: [evidence({ outcome: 'failed', exit_code: 1, commit_sha: 'rev-old' }), { ...evidence({ id: 3, check_id: 'retired', outcome: 'failed' }), output: 'old' }] })
    expect(result).toContain('Outcome: failed')
    expect(result).toContain('Freshness: stale')
    expect(result).toContain('Script: Unit tests')
    expect(result).toContain('Script: retired (retired)')
  })

  it('labels no-run, unknown revisions, dirty state, and agent reports distinctly', () => {
    const result = collect([], { currentSha: '', isDirty: true })
    expect(result).toContain('Outcome: not_run')
    expect(result).toContain('Revision: unknown revision')
    expect(result).toContain('agent-reported; not a check result')
    expect(result).toContain('unknown revision')
  })

  it('marks Build revision mismatch and bounds summaries and artifacts', () => {
    const artifact: Artifact = { id: 7, task_id: 1, run_id: 2, column_id: 4, name: 'test-report.md', content: 'x'.repeat(3000), updated_at: '' }
    const result = collect([], { buildArtifacts: [artifact], buildRuns: [{ ...build, summary: 'z'.repeat(3000) }] })
    expect(result).toContain('mismatched (current rev-a)')
    expect(result).toContain('… (truncated)')
    expect(result.length).toBeLessThanOrEqual(16_100)
  })

  it('keeps card evidence isolated when callers supply different evidence', () => {
    expect(collect([evidence()])).toContain('unit')
    expect(collect([], { scripts: [{ ...script, id: 'other', name: 'Other' }] })).toContain('Script: Other')
    expect(collect([], { scripts: [{ ...script, id: 'other', name: 'Other' }] })).not.toContain('Output reference: out-1')
  })
})
