import { expect, test } from 'vitest'
import type { VerificationCheck, VerificationEvidence, VerificationOutcome, VerificationOverride, VerificationRun } from './types'
import { evaluateVerification, formatVerificationOutput, isPreflightCheck, preflightChecks, regularChecks, requiredChecksPass, requiredRegularChecks, VERIFICATION_OUTPUT_CHECK_LIMIT, VERIFICATION_OUTPUT_TOTAL_LIMIT } from './verification'

const check = (id: string, patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id, name: id, cmd: 'npm', args: ['test'], cwd: '/repo', env: {}, required: true, timeoutSeconds: 60, ...patch
})

const run = (patch: Partial<VerificationRun> = {}): VerificationRun => ({
  id: 1, board_id: 1, task_id: 1, check_id: 'unit', commit_sha: 'sha-1', cmd: 'npm', args: ['test'], cwd: '/repo',
  worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '2024-01-01 10:00:00',
  ended_at: '2024-01-01 10:00:01', output_ref: null, ...patch
})

const override = (patch: Partial<VerificationOverride> = {}): VerificationOverride => ({
  id: 1, board_id: 1, check_id: 'unit', actor: 'Islam', reason: 'accepted', commit_sha: 'sha-1',
  created_at: '2024-01-01 10:05:00', ...patch
})

const evaluate = (patch: Partial<Parameters<typeof evaluateVerification>[0]> = {}) =>
  evaluateVerification({ checks: [check('unit')], runs: [], overrides: [], currentSha: 'sha-1', isDirty: false, ...patch })

test('a check with no persisted run is not_run and has nothing to be stale', () => {
  expect(evaluate()[0]).toMatchObject({ run: null, outcome: 'not_run', stale: false, override: null, override_applies: false })
})

test('persisted outcomes stay distinct: passed, failed and environment_blocked are preserved', () => {
  for (const outcome of ['passed', 'failed', 'environment_blocked'] as VerificationOutcome[]) {
    expect(evaluate({ runs: [run({ outcome })] })[0].outcome).toBe(outcome)
  }
})

test('evidence for the current clean revision is not stale', () => {
  expect(evaluate({ runs: [run({ commit_sha: 'sha-1' })] })[0].stale).toBe(false)
})

test('evidence becomes stale on a new commit, a dirty current worktree, a dirty recorded worktree, or no revision', () => {
  expect(evaluate({ runs: [run({ commit_sha: 'old' })] })[0].stale).toBe(true)
  expect(evaluate({ runs: [run({ commit_sha: 'sha-1' })], isDirty: true })[0].stale).toBe(true)
  expect(evaluate({ runs: [run({ commit_sha: 'sha-1', worktree_dirty: 1 })] })[0].stale).toBe(true)
  expect(evaluate({ runs: [run({ commit_sha: '' })], currentSha: '' })[0].stale).toBe(true)
})

test('an override applies only to its own check, the exact current revision and a clean worktree', () => {
  const checks = [check('unit'), check('types')]
  const [unit, types] = evaluate({
    checks,
    runs: [run({ check_id: 'unit' }), run({ id: 2, check_id: 'types' })],
    overrides: [override({ check_id: 'unit' })]
  })
  expect([unit.override_applies, types.override_applies]).toEqual([true, false])
  expect(unit.override).toMatchObject({ check_id: 'unit' })

  expect(evaluate({ runs: [run()], overrides: [override({ commit_sha: 'old' })] })[0].override_applies).toBe(false)
  expect(evaluate({ runs: [run()], overrides: [override()], isDirty: true })[0].override_applies).toBe(false)
})

test('an override is separate from the recorded outcome and never turns a failure into passed', () => {
  const result = evaluate({ runs: [run({ outcome: 'failed', exit_code: 1 })], overrides: [override()] })[0]
  expect(result.outcome).toBe('failed')
  expect(result.override_applies).toBe(true)
  expect(result.override).toMatchObject({ actor: 'Islam', reason: 'accepted' })
  // An old-revision override is still reported, but does not apply to the current revision.
  const old = evaluate({ runs: [run({ outcome: 'failed' })], overrides: [override({ commit_sha: 'old' })] })[0]
  expect(old).toMatchObject({ outcome: 'failed', override_applies: false })
  expect(old.override).toMatchObject({ commit_sha: 'old' })
})

test('the latest run per check wins regardless of input order', () => {
  const older = run({ id: 1, outcome: 'failed', started_at: '2024-01-01 10:00:00' })
  const newer = run({ id: 2, outcome: 'passed', started_at: '2024-01-01 11:00:00' })
  for (const runs of [[older, newer], [newer, older]]) {
    const result = evaluate({ runs })[0]
    expect(result.run?.id).toBe(2)
    expect(result.outcome).toBe('passed')
  }
  // Same id: started_at breaks the tie deterministically.
  expect(evaluate({ runs: [run({ id: 2, started_at: '2024-01-01 11:00:00', outcome: 'failed' }),
    run({ id: 2, started_at: '2024-01-01 12:00:00', outcome: 'passed' })] })[0].outcome).toBe('passed')
})

test('an override for the current revision wins over a newer override for another revision', () => {
  const matching = override({ id: 1, commit_sha: 'sha-1', created_at: '2024-01-01 10:00:00' })
  const other = override({ id: 2, commit_sha: 'sha-2', created_at: '2024-01-01 11:00:00' })
  const result = evaluate({ overrides: [other, matching] })[0]
  expect(result.override).toMatchObject({ id: 1, commit_sha: 'sha-1' })
  expect(result.override_applies).toBe(true)
})

test('the latest override per check wins regardless of input order', () => {
  const older = override({ id: 1, reason: 'old', created_at: '2024-01-01 10:00:00' })
  const newer = override({ id: 2, reason: 'new', created_at: '2024-01-01 11:00:00' })
  for (const overrides of [[older, newer], [newer, older]]) {
    expect(evaluate({ overrides })[0].override).toMatchObject({ id: 2, reason: 'new' })
  }
})

// --- {{verification.output}}: prompt evidence for the next agent step -------------------------------

const evidence = (patch: Partial<VerificationRun> = {}, output: string | null = 'boom'): VerificationEvidence => ({
  run: run(patch), output
})
const format = (patch: Partial<Parameters<typeof formatVerificationOutput>[0]> = {}) =>
  formatVerificationOutput({ checks: [check('unit', { name: 'Unit tests' })], evidence: [], ...patch })

test('a failed run contributes its check name, command, exit code, outcome and output', () => {
  const out = format({ evidence: [evidence({ outcome: 'failed', exit_code: 1 }, 'FAIL src/a.test.ts\nAssertionError: expected 1 to be 2')] })
  expect(out).toContain('Check: Unit tests (unit)')
  expect(out).toContain('Command: npm test')
  expect(out).toContain('Exit code: 1')
  expect(out).toContain('Outcome: failed')
  expect(out).toContain('AssertionError: expected 1 to be 2')
})

test('an environment-blocked run keeps its distinct outcome and diagnostic output', () => {
  const out = format({ evidence: [evidence({ outcome: 'environment_blocked', exit_code: null }, 'cwd: (unresolved)\nnote: command is not executable')] })
  expect(out).toContain('Outcome: environment_blocked')
  expect(out).toContain('Exit code: none')
  expect(out).toContain('command is not executable')
})

test('a passed run produces nothing, even when an older run failed', () => {
  expect(format({ evidence: [evidence({ outcome: 'passed', exit_code: 0 })] })).toBe('')
  expect(format({ evidence: [
    evidence({ id: 1, outcome: 'failed', exit_code: 1 }, 'old failure'),
    evidence({ id: 2, outcome: 'passed', exit_code: 0 }, 'now passes')
  ] })).toBe('')
})

test('missing evidence produces an empty value', () => {
  expect(format()).toBe('')
})

test('multiple checks include only each check’s latest non-passing run', () => {
  const checks = [check('unit', { name: 'Unit tests' }), check('lint', { name: 'Lint' })]
  const out = format({ checks, evidence: [
    evidence({ id: 1, check_id: 'unit', outcome: 'failed' }, 'old unit failure'),
    evidence({ id: 2, check_id: 'unit', outcome: 'passed' }, 'unit passes'),
    evidence({ id: 3, check_id: 'lint', outcome: 'failed' }, 'lint failure'),
    evidence({ id: 4, check_id: 'types', outcome: 'environment_blocked' }, 'types blocked')
  ] })
  expect(out).toContain('Check: Lint (lint)')
  expect(out).toContain('Check: types (types)') // a stray run id is still attributed deterministically
  expect(out).not.toContain('Check: Unit tests')
  expect(out).not.toContain('old unit failure')
})

test('a run without captured output keeps its metadata and says so', () => {
  const out = format({ evidence: [evidence({ outcome: 'failed', exit_code: 2 }, null)] })
  expect(out).toContain('Check: Unit tests (unit)')
  expect(out).toContain('Outcome: failed')
  expect(out).toContain('(output not captured)')
})

test('output is tail-truncated deterministically, keeping the failing suffix', () => {
  const long = `start\n${'x'.repeat(20_000)}\nFAILED ASSERTION: expected 2`
  const once = format({ evidence: [evidence({ outcome: 'failed' }, long)] })
  expect(once).toContain('FAILED ASSERTION: expected 2')
  expect(once).toContain('(truncated)')
  expect(once.length).toBeLessThan(VERIFICATION_OUTPUT_CHECK_LIMIT + 500)
  expect(format({ evidence: [evidence({ outcome: 'failed' }, long)] })).toBe(once)
})

test('combined output is bounded across many failing checks, in configured order', () => {
  const ids = ['a', 'b', 'c', 'd', 'e']
  const checks = ids.map((id) => check(id, { name: id.toUpperCase() }))
  const out = format({ checks, evidence: ids.map((id, i) => evidence({ id: i + 1, check_id: id, outcome: 'failed' }, `${id}:${'y'.repeat(9_000)}`)) })
  expect(out.length).toBeLessThan(VERIFICATION_OUTPUT_TOTAL_LIMIT + 2_000)
  expect(out).toContain('Check: A (a)')
  expect(out).toContain('Check: D (d)')
  expect(out).toContain('Check: E (e)') // metadata stays; only the output is omitted
  expect(out).toContain('(output omitted: combined limit reached)')
})

test('preflight helpers keep environment gates out of the regular correctness gate', () => {
  const checks = [check('docker', { preflight: true }), check('unit'), check('lint', { required: false }), check('node', { preflight: true, required: false })]
  expect(preflightChecks(checks).map((c) => c.id)).toEqual(['docker', 'node'])
  expect(regularChecks(checks).map((c) => c.id)).toEqual(['unit', 'lint'])
  expect(requiredRegularChecks(checks).map((c) => c.id)).toEqual(['unit'])
  expect(isPreflightCheck(checks[0])).toBe(true)
  expect(isPreflightCheck(checks[1])).toBe(false) // missing/legacy flag = regular check
})

test('a required preflight never satisfies or weakens the required regular gate', () => {
  const preflight = check('docker', { preflight: true })
  const unit = check('unit')
  const evaluations = evaluate({
    checks: [preflight, unit],
    runs: [run({ check_id: 'docker', outcome: 'passed' })]
  })
  expect(requiredChecksPass(evaluations)).toBe(false) // unit has not run
  expect(requiredChecksPass(evaluations.map((e) => e.check.id === 'docker' ? { ...e, outcome: 'environment_blocked' as const } : e))).toBe(false)
})
