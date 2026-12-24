import { describe, expect, test, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { Board } from '../../../shared/board/types'
import type { TaskVerification, TaskVerificationOverride, VerificationCheck, VerificationCheckEvaluation, VerificationOutcome, VerificationRun } from '../../../shared/verification/types'
import {
  loadVerificationOutput,
  recordTaskVerificationOverride,
  runTaskVerification,
  VerificationOutputViewer,
  VerificationPanel
} from './VerificationPanel'
import { TONE } from '../ui/tones'

const check = (id: string, patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id, name: `Check ${id}`, cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: {}, required: true, preflight: false, timeoutSeconds: 60, ...patch
})

const run = (patch: Partial<VerificationRun> = {}): VerificationRun => ({
  id: 1, board_id: 1, task_id: 10, check_id: 'unit', commit_sha: 'sha-a', cmd: 'npm', args: ['test', '--run'], cwd: '/worktree/task-10',
  worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: '2026-01-01T00:00:00.000Z',
  ended_at: '2026-01-01T00:00:01.000Z', output_ref: 'verify-1', ...patch
})

const evaluation = (patch: Partial<VerificationCheckEvaluation> = {}): VerificationCheckEvaluation => ({
  check: check('unit'), run: run(), outcome: 'passed', stale: false, override: null, override_applies: false, ...patch
})

const override = (patch: Partial<TaskVerificationOverride> = {}): TaskVerificationOverride => ({
  id: 7, task_id: 10, actor: 'Islam', reason: 'Reviewed the failure by hand', commit_sha: 'sha-a',
  created_at: '2026-01-01T00:05:00.000Z', invalidated_at: null, ...patch
})

const verification = (patch: Partial<TaskVerification> = {}): TaskVerification => ({
  taskId: 10, boardId: 1, currentSha: 'sha-a', isDirty: false, checks: [evaluation()], override: null,
  override_applies: false, ...patch
})

const boardFor = (v: TaskVerification | null, patch: Partial<Board> = {}): Pick<Board, 'verification_required' | 'verification_checks'> => ({
  verification_required: 1,
  verification_checks: (v?.checks ?? [evaluation()]).map((e) => e.check),
  ...patch
})

const act = <T,>(p: Promise<T>) => p

function renderPanel(v: TaskVerification | null, patch: Partial<Board> = {}) {
  return renderToStaticMarkup(
    <VerificationPanel taskId={10} board={boardFor(v, patch)} verification={v} act={act} reload={() => {}} />
  )
}

const outcomeEvaluation = (outcome: VerificationOutcome): VerificationCheckEvaluation =>
  evaluation({
    check: check(outcome),
    outcome,
    run: outcome === 'not_run' ? null : run({ check_id: outcome, outcome, exit_code: outcome === 'passed' ? 0 : 1 })
  })

describe('VerificationPanel outcomes', () => {
  test('each configured check renders its own exact outcome label', () => {
    const v = verification({ checks: (['passed', 'failed', 'environment_blocked', 'not_run'] as const).map(outcomeEvaluation) })
    const html = renderPanel(v)
    for (const [outcome, label] of [['passed', 'Passed'], ['failed', 'Failed'], ['environment_blocked', 'Environment-blocked'], ['not_run', 'Not run']] as const) {
      expect(html).toContain(`data-verification-outcome="${outcome}"`)
      expect(html).toContain(`>${label}<`)
    }
  })

  test('a preflight check is badged distinctly instead of Required/Optional and keeps its evidence', () => {
    const html = renderPanel(verification({
      checks: [evaluation({
        check: check('docker', { name: 'Docker', cmd: 'docker', args: ['info'], preflight: true }),
        outcome: 'environment_blocked',
        run: run({ check_id: 'docker', cmd: 'docker', args: ['info'], outcome: 'environment_blocked', exit_code: 7 })
      })]
    }))
    expect(html).toContain('data-verification-preflight="true"')
    expect(html).toContain('Preflight')
    expect(html).not.toContain('>Required<')
    expect(html).toContain('data-verification-outcome="environment_blocked"')
    expect(html).toContain('docker info')
    expect(html).toContain('data-verification-exit')
    expect(html).toContain('7')
  })

  test('a passed but stale check shows Passed and Stale side by side with both stale causes', () => {
    const html = renderPanel(verification({
      currentSha: 'sha-b',
      isDirty: true,
      checks: [evaluation({ stale: true, run: run({ commit_sha: 'sha-a', worktree_dirty: 1 }) })]
    }))
    expect(html).toContain('data-verification-outcome="passed"')
    expect(html).toContain('>Passed<')
    expect(html).toContain('data-verification-stale="true"')
    expect(html).toContain('>Stale<')
    expect(html).toContain('HEAD changed from sha-a to sha-b')
    expect(html).toContain('The task worktree has uncommitted changes')
    expect(html).toContain('The worktree was already dirty when this check ran')
  })

  test('a failed check with a current override shows Failed and Overridden separately, never as Passed', () => {
    const html = renderPanel(verification({
      checks: [evaluation({ outcome: 'failed', run: run({ outcome: 'failed', exit_code: 1 }) })],
      override: override(),
      override_applies: true
    }))
    expect(html).toContain('data-verification-outcome="failed"')
    expect(html).toContain('>Failed<')
    expect(html).toContain('>Overridden<')
    expect(html).not.toContain('>Passed<')
    expect(html).toContain('Current override')
  })

  test('Overridden uses a visually distinct treatment from Passed', () => {
    const html = renderPanel(verification({ override: override(), override_applies: true }))
    expect(html).toContain(TONE.override.pill)
    expect(TONE.override.pill).not.toBe(TONE.success.pill)
    expect(html).toContain('bg-violet-100')
    expect(html).toContain('bg-green-100') // the passed outcome pill is still green, the override is not
  })
})

describe('VerificationPanel evidence', () => {
  test('shows the tested SHA, command, arguments, resolved cwd, exit code and timestamps', () => {
    const html = renderPanel(verification())
    expect(html).toContain('sha-a')
    expect(html).toContain('npm test --run')
    expect(html).toContain('/worktree/task-10')
    expect(html).toContain('>0<')
    expect(html).toContain('2026-01-01T00:00:00.000Z')
    expect(html).toContain('2026-01-01T00:00:01.000Z')
  })

  test('a null exit code is shown as unavailable', () => {
    const html = renderPanel(verification({
      checks: [evaluation({ outcome: 'environment_blocked', run: run({ outcome: 'environment_blocked', exit_code: null }) })]
    }))
    expect(html).toContain('unavailable')
  })

  test('an output reference renders an expandable viewer without eagerly loading or showing content', () => {
    const html = renderPanel(verification())
    expect(html).toContain('data-verification-output="verify-1"')
    expect(html).toContain('>Output<')
    expect(html).not.toContain('all green')
  })

  test('a run without an output reference says so instead of offering a viewer', () => {
    const html = renderPanel(verification({ checks: [evaluation({ run: run({ output_ref: null }) })] }))
    expect(html).toContain('No output was captured for this run.')
    expect(html).not.toContain('data-verification-output')
  })

  test('override attribution shows actor, reason, creation time, commit SHA and current state', () => {
    const html = renderPanel(verification({
      checks: [evaluation({ outcome: 'failed', run: run({ outcome: 'failed' }) })],
      override: override(),
      override_applies: true
    }))
    expect(html).toContain('data-verification-override="7"')
    expect(html).toContain('Islam')
    expect(html).toContain('Reviewed the failure by hand')
    expect(html).toContain('2026-01-01T00:05:00.000Z')
    expect(html).toContain('sha-a')
    expect(html).toContain('Current override')
  })

  test('a stale override says so and explains why it no longer applies', () => {
    const html = renderPanel(verification({
      currentSha: 'sha-b',
      checks: [evaluation({ outcome: 'failed', stale: true, run: run({ commit_sha: 'sha-a', outcome: 'failed' }) })],
      override: override({ commit_sha: 'sha-a', invalidated_at: '2026-01-02T00:00:00.000Z' }),
      override_applies: false
    }))
    expect(html).toContain('Stale override')
    expect(html).toContain('The override was invalidated after the revision changed.')
    expect(html).toContain('but HEAD is sha-b')
  })
})

describe('VerificationPanel actions', () => {
  test('Run verification is always available for a board with checks', () => {
    const html = renderPanel(verification())
    expect(html).toContain('>Run verification<')
  })

  test('the override form appears only when required checks are not passing and requires a reason', () => {
    expect(renderPanel(verification())).not.toContain('Override verification')
    expect(renderPanel(verification())).not.toContain('aria-label="Override reason"')

    const blocked = renderPanel(verification({
      checks: [evaluation({ outcome: 'failed', run: run({ outcome: 'failed' }) })]
    }))
    expect(blocked).toContain('Override verification')
    expect(blocked).toContain('aria-label="Override reason"')
    expect(blocked).toContain('>Record override</button>')
    expect(blocked).toMatch(/<button type="submit" class="btn" disabled=""/)
    expect(blocked).toContain('Record a verification override with a reason to finish manually.')
  })

  test('overriding is explained as impossible without a current revision or with a dirty worktree', () => {
    const noRevision = renderPanel(verification({
      currentSha: '',
      checks: [evaluation({ outcome: 'not_run', run: null })]
    }))
    expect(noRevision).toContain('no current revision')
    expect(noRevision).not.toContain('aria-label="Override reason"')

    const dirty = renderPanel(verification({
      isDirty: true,
      checks: [evaluation({ stale: true })]
    }))
    expect(dirty).toContain('Commit or discard the uncommitted changes')
    expect(dirty).not.toContain('aria-label="Override reason"')
  })
})

describe('verification API helpers', () => {
  test('loadVerificationOutput reads the persisted output and reports a missing one as null', async () => {
    const invoke = vi.fn(async (_channel: string, _ref: string) => ({ output_ref: 'verify-1', board_id: 1, content: 'all green', created_at: 't' }))
    vi.stubGlobal('window', { api: { invoke } })
    try {
      expect(await loadVerificationOutput('verify-1', act)).toBe('all green')
      expect(invoke).toHaveBeenCalledWith('getVerificationOutput', 'verify-1')
      invoke.mockResolvedValueOnce(undefined as never)
      expect(await loadVerificationOutput('missing', act)).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('runTaskVerification invokes the existing API and returns the refreshed snapshot', async () => {
    const snapshot = verification()
    const invoke = vi.fn(async (channel: string) => (channel === 'runTaskVerification' ? [run()] : snapshot))
    vi.stubGlobal('window', { api: { invoke } })
    try {
      expect(await runTaskVerification(10, act)).toBe(snapshot)
      expect(invoke.mock.calls.map((c) => c[0])).toEqual(['runTaskVerification', 'getTaskVerification'])
      expect(invoke).toHaveBeenCalledWith('runTaskVerification', 10)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('recording an override sends only the reason and refreshes the snapshot', async () => {
    const snapshot = verification({ override: override(), override_applies: true })
    const invoke = vi.fn(async (channel: string) => (channel === 'overrideTaskVerification' ? override() : snapshot))
    vi.stubGlobal('window', { api: { invoke } })
    try {
      await expect(recordTaskVerificationOverride(10, '   ', act)).rejects.toThrow(/reason/i)
      expect(invoke).not.toHaveBeenCalled()
      expect(await recordTaskVerificationOverride(10, '  reviewed  ', act)).toBe(snapshot)
      expect(invoke).toHaveBeenCalledWith('overrideTaskVerification', 10, 'reviewed')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  test('the output viewer renders no content until it is expanded', () => {
    const html = renderToStaticMarkup(<VerificationOutputViewer outputRef="verify-1" act={act} />)
    expect(html).toContain('data-verification-output="verify-1"')
    expect(html).toContain('>Output<')
    expect(html).not.toContain('Loading output')
  })
})
