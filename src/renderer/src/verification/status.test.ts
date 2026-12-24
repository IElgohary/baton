import { describe, expect, test } from 'vitest'
import { TONE } from '../ui/tones'
import type { Board } from '../../../shared/board/types'
import type { TaskVerification, TaskVerificationOverride, VerificationCheck, VerificationCheckEvaluation, VerificationOutcome, VerificationRun } from '../../../shared/verification/types'
import {
  overrideStaleReasons,
  staleExplanation,
  staleReasons,
  VERIFICATION_OUTCOME,
  VERIFICATION_OVERRIDDEN,
  VERIFICATION_STALE,
  verificationGate,
  verificationSummary
} from './status'

const check = (id: string, patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id, name: id, cmd: 'npm', args: ['test'], cwd: '', env: {}, required: true, preflight: false, timeoutSeconds: 60, ...patch
})

const run = (patch: Partial<VerificationRun> = {}): VerificationRun => ({
  id: 1, board_id: 1, task_id: 10, check_id: 'unit', commit_sha: 'sha-a', cmd: 'npm', args: ['test'], cwd: '/wt',
  worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '2026-01-01T00:00:00.000Z',
  ended_at: '2026-01-01T00:00:01.000Z', output_ref: 'verify-1', ...patch
})

const evaluation = (patch: Partial<VerificationCheckEvaluation> = {}): VerificationCheckEvaluation => ({
  check: check('unit'), run: run(), outcome: 'passed', stale: false, override: null, override_applies: false, ...patch
})

const board = (patch: Partial<Board> = {}): Pick<Board, 'verification_required' | 'verification_checks'> => ({
  verification_required: 1, verification_checks: [check('unit')], ...patch
})

const override = (patch: Partial<TaskVerificationOverride> = {}): TaskVerificationOverride => ({
  id: 1, task_id: 10, actor: 'Islam', reason: 'reviewed manually', commit_sha: 'sha-a',
  created_at: '2026-01-01T00:05:00.000Z', invalidated_at: null, ...patch
})

const verification = (patch: Partial<TaskVerification> = {}): TaskVerification => ({
  taskId: 10, boardId: 1, currentSha: 'sha-a', isDirty: false, checks: [evaluation()], override: null,
  override_applies: false, ...patch
})

describe('verification labels and tones', () => {
  test('every outcome keeps its own exact label and tone', () => {
    expect(VERIFICATION_OUTCOME.passed).toEqual({ label: 'Passed', tone: 'success' })
    expect(VERIFICATION_OUTCOME.failed).toEqual({ label: 'Failed', tone: 'danger' })
    expect(VERIFICATION_OUTCOME.environment_blocked).toEqual({ label: 'Environment-blocked', tone: 'attention' })
    expect(VERIFICATION_OUTCOME.not_run).toEqual({ label: 'Not run', tone: 'neutral' })
    const labels = Object.values(VERIFICATION_OUTCOME).map((o) => o.label)
    expect(new Set(labels).size).toBe(labels.length)
  })

  test('Stale and Overridden are independent badges, and Overridden never looks like Passed', () => {
    expect(VERIFICATION_STALE).toEqual({ label: 'Stale', tone: 'attention' })
    expect(VERIFICATION_OVERRIDDEN).toEqual({ label: 'Overridden', tone: 'override' })
    expect(VERIFICATION_OVERRIDDEN.tone).not.toBe(VERIFICATION_OUTCOME.passed.tone)
    expect(TONE.override.pill).not.toBe(TONE.success.pill)
    expect(TONE.override.pill).toContain('violet')
    expect(TONE.success.pill).toContain('green')
  })
})

describe('stale explanations', () => {
  test('no evidence has nothing to explain', () => {
    expect(staleReasons(null, 'sha-a', false)).toEqual([])
    expect(staleExplanation(null, 'sha-a', false)).toBe('')
  })

  test('a moved HEAD names both the tested SHA and the current one', () => {
    const reasons = staleReasons(run({ commit_sha: 'sha-a' }), 'sha-b', false)
    expect(reasons).toEqual(['HEAD changed from sha-a to sha-b.'])
    expect(staleExplanation(run({ commit_sha: 'sha-a' }), 'sha-b', false)).toContain('HEAD changed from sha-a to sha-b')
  })

  test('uncommitted worktree changes and an already-dirty worktree are reported separately, together when both apply', () => {
    expect(staleReasons(run(), 'sha-a', true)).toEqual(['The task worktree has uncommitted changes.'])
    expect(staleReasons(run({ worktree_dirty: 1 }), 'sha-a', false)).toEqual(['The worktree was already dirty when this check ran.'])
    expect(staleReasons(run({ commit_sha: 'old', worktree_dirty: 1 }), 'new', true)).toEqual([
      'HEAD changed from old to new.',
      'The task worktree has uncommitted changes.',
      'The worktree was already dirty when this check ran.'
    ])
  })

  test('a missing current revision is explained', () => {
    expect(staleReasons(run({ commit_sha: '' }), '', false)).toEqual(['No current revision is available to compare this evidence with.'])
  })
})

describe('override staleness', () => {
  test('an invalidated override, a moved HEAD and a dirty worktree are all explained', () => {
    expect(overrideStaleReasons(null, 'sha-a', false)).toEqual([])
    expect(overrideStaleReasons(override({ commit_sha: 'sha-a' }), 'sha-b', false)).toEqual(['The override was recorded for sha-a, but HEAD is sha-b.'])
    expect(overrideStaleReasons(override(), 'sha-a', true)).toEqual(['The task worktree has uncommitted changes.'])
    expect(overrideStaleReasons(override({ invalidated_at: 't' }), 'sha-b', true)).toEqual([
      'The override was invalidated after the revision changed.',
      'The override was recorded for sha-a, but HEAD is sha-b.',
      'The task worktree has uncommitted changes.'
    ])
  })
})

describe('verificationGate', () => {
  test('an inactive gate never blocks finishing', () => {
    expect(verificationGate(board({ verification_required: 0 }), null)).toMatchObject({ active: false, allowed: true, blockedReason: null })
    expect(verificationGate(board({ verification_checks: [] }), null)).toMatchObject({ active: false, allowed: true })
    expect(verificationGate(board({ verification_checks: [check('unit', { required: false })] }), null)).toMatchObject({ active: false, allowed: true })
  })

  test('current passing required checks allow a finish', () => {
    expect(verificationGate(board(), verification())).toMatchObject({ active: true, passing: true, allowed: true, blockedReason: null })
  })

  test('preflight checks never activate or satisfy the required correctness gate', () => {
    const preflight = check('docker', { preflight: true })
    expect(verificationGate(board({ verification_checks: [preflight] }), null)).toMatchObject({ active: false, allowed: true })
    const onlyPreflight = verification({
      checks: [evaluation({ check: preflight, outcome: 'environment_blocked', run: run({ check_id: 'docker', outcome: 'environment_blocked' }) })]
    })
    expect(verificationGate(board({ verification_checks: [preflight] }), onlyPreflight)).toMatchObject({ active: false, allowed: true })
    expect(verificationSummary(onlyPreflight)).toMatchObject({ required: 0, total: 1 })
  })

  test('failed, environment-blocked, not-run and stale required checks each block with an explanation', () => {
    const cases: [Partial<VerificationCheckEvaluation>, string][] = [
      [{ outcome: 'failed', run: run({ outcome: 'failed', exit_code: 1 }) }, 'Failed'],
      [{ outcome: 'environment_blocked', run: run({ outcome: 'environment_blocked', exit_code: null }) }, 'Environment-blocked'],
      [{ outcome: 'not_run', run: null }, 'Not run'],
      [{ stale: true, run: run({ commit_sha: 'old' }) }, 'Stale']
    ]
    for (const [patch, label] of cases) {
      const gate = verificationGate(board(), verification({ checks: [evaluation(patch)] }))
      expect(gate.allowed).toBe(false)
      expect(gate.passing).toBe(false)
      expect(gate.blockedReason).toContain(label)
    }
  })

  test('a current override allows a manual finish; a stale one does not', () => {
    const failed = evaluation({ outcome: 'failed', run: run({ outcome: 'failed' }) })
    const current = verificationGate(board(), verification({
      checks: [failed], override: override(), override_applies: true
    }))
    expect(current).toMatchObject({ passing: false, overridden: true, allowed: true, blockedReason: null })

    const stale = verificationGate(board(), verification({
      checks: [failed], override: override({ commit_sha: 'old' }), override_applies: false
    }))
    expect(stale).toMatchObject({ overridden: false, allowed: false })
    expect(stale.blockedReason).toContain('stale')
  })

  test('a dirty worktree explains that overriding is not possible yet', () => {
    const gate = verificationGate(board(), verification({
      isDirty: true, checks: [evaluation({ stale: true })]
    }))
    expect(gate.allowed).toBe(false)
    expect(gate.blockedReason).toContain('uncommitted changes')
  })
})

describe('verificationSummary', () => {
  test('no configured checks means no card badge at all', () => {
    expect(verificationSummary(null)).toBeNull()
    expect(verificationSummary(verification({ checks: [] }))).toBeNull()
  })

  test('the aggregate picks the most serious required outcome', () => {
    const summary = (outcomes: VerificationOutcome[], patch: Partial<TaskVerification> = {}) => verificationSummary(verification({
      checks: outcomes.map((outcome, i) => evaluation({
        check: check(`c${i}`), outcome,
        run: outcome === 'not_run' ? null : run({ check_id: `c${i}`, outcome })
      })),
      ...patch
    }))
    expect(summary(['passed'])?.outcome).toBe('passed')
    expect(summary(['passed', 'not_run'])?.outcome).toBe('not_run')
    expect(summary(['not_run', 'environment_blocked'])?.outcome).toBe('environment_blocked')
    expect(summary(['environment_blocked', 'failed', 'passed'])?.outcome).toBe('failed')
  })

  test('stale and override state ride alongside the outcome', () => {
    const failed = evaluation({ outcome: 'failed', run: run({ outcome: 'failed' }) })
    const summary = verificationSummary(verification({
      checks: [failed], override: override(), override_applies: true
    }))
    expect(summary).toMatchObject({ outcome: 'failed', overridden: true, overrideStale: false })

    const stale = verificationSummary(verification({
      checks: [evaluation({ stale: true })], override: override({ commit_sha: 'old' })
    }))
    expect(stale).toMatchObject({ outcome: 'passed', stale: true, overridden: false, overrideStale: true })
  })
})
