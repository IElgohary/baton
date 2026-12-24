import { describe, expect, it } from 'vitest'
import type { Artifact, Run } from '../execution/types'
import type { BoardScript, VerificationEvidence } from '../verification/types'
import { bounded, collectReviewEvidence } from './reviewEvidence'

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
    expect(result).toContain('Freshness: current')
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

  it('marks freshness unknown when cleanliness or revision is unavailable', () => {
    expect(collect([evidence()], { isDirty: null })).toContain('Freshness: unknown (revision or checkout state unavailable)')
    expect(collect([evidence()], { currentSha: '' })).toContain('Freshness: unknown (revision or checkout state unavailable)')
    expect(collect([evidence({ commit_sha: '' })])).toContain('Freshness: unknown (revision or checkout state unavailable)')
    expect(collect([evidence({ worktree_dirty: 1 })])).toContain('Freshness: stale')
  })

  it('flags mismatched Build summaries and puts newest reports first', () => {
    const older = { ...build, id: 2, head_sha: 'rev-a', summary: 'older report' }
    const newer = { ...build, id: 3, head_sha: 'rev-b', summary: 'newer report' }
    const text = collect([], { buildRuns: [older, newer] })
    expect(text.indexOf('newer report')).toBeLessThan(text.indexOf('older report'))
    expect(text).toContain('mismatched (current rev-a)')
  })

  it('prioritizes recent evidence across sources and fits omission references inside the cap', () => {
    const older = Array.from({ length: 15 }, (_, i) => ({
      ...script, id: `old-${i}`, name: `Old Script ${i}`
    }))
    const result = collect([
      ...older.map(({ id }, i) => evidence({ id: 100 + i, check_id: id, ended_at: '2026-01-01 00:00:00' }, 'x'.repeat(4_000))),
      evidence({ id: 200, ended_at: '2026-01-10 09:00:00' }, 'new Script output')
    ], {
      scripts: [...older, script],
      buildRuns: [{ ...build, ended_at: '2026-01-10 08:59:00', summary: 'new Build summary' }],
      buildArtifacts: [{ id: 3, task_id: 1, column_id: 4, run_id: build.id, name: 'results.md', content: 'new Build artifact', updated_at: '2026-01-10 09:01:00' }]
    })
    const order = ['new Build artifact', 'new Script output', 'new Build summary', 'Old Script'].map((value) => result.indexOf(value))
    expect(order.every((index) => index > -1)).toBe(true)
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(result).toMatch(/additional evidence items omitted. References: Script run #/)
    expect(result.length).toBeLessThanOrEqual(16_000)
  })

  it('keeps a reference to every omitted item, however many there are', () => {
    const runs = Array.from({ length: 80 }, (_, i) => ({ ...build, id: 1000 + i, ended_at: `2026-01-01 00:${String(i % 60).padStart(2, '0')}:00`, summary: 'y'.repeat(3_000) }))
    const result = collect([], { scripts: [script], buildRuns: runs })
    for (const run of runs) expect(result).toMatch(new RegExp(`Build run #?${run.id}\\b`))
    expect(result).toContain('Script unit (not run)')
    expect(result.length).toBeLessThanOrEqual(16_000)
  })

  it('honors every bounded size', () => {
    for (const limit of [0, 1, 5, 23, 24, 25]) expect(bounded('x'.repeat(100), limit).length).toBeLessThanOrEqual(limit)
  })
})
