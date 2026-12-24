import { useEffect, useState } from 'react'
import type { Board } from '../../../shared/board/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, type Act } from '../app/api'
import { Pill } from '../ui/Pill'
import {
  overrideStaleExplanation,
  staleExplanation,
  VERIFICATION_OUTCOME,
  VERIFICATION_OVERRIDDEN,
  VERIFICATION_STALE,
  verificationGate
} from './status'

/** Load one persisted run's stdout/stderr through the trusted API. Null when the output is missing. */
export async function loadVerificationOutput(outputRef: string, act: Act): Promise<string | null> {
  const output = await act(call('getVerificationOutput', outputRef))
  return output ? output.content : null
}

/** Run every configured check, then return the refreshed snapshot (null when the action failed). */
export async function runTaskVerification(taskId: number, act: Act): Promise<TaskVerification | null> {
  const runs = await act(call('runTaskVerification', taskId))
  if (!runs) return null
  return (await act(call('getTaskVerification', taskId))) ?? null
}

/**
 * Record an attributed override for the task's current clean revision and return the refreshed snapshot.
 * The actor is derived in the main process; the renderer only supplies the reason.
 */
export async function recordTaskVerificationOverride(
  taskId: number,
  reason: string,
  act: Act
): Promise<TaskVerification | null> {
  const trimmed = reason.trim()
  if (!trimmed) throw new Error('A reason is required to override verification')
  const override = await act(call('overrideTaskVerification', taskId, trimmed))
  if (!override) return null
  return (await act(call('getTaskVerification', taskId))) ?? null
}

const shortSha = (sha: string) => (sha ? sha.slice(0, 12) : '(unknown)')

/** The expandable stdout/stderr viewer: nothing is fetched until the user opens it. */
export function VerificationOutputViewer({ outputRef, act }: { outputRef: string | null; act: Act }) {
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<'idle' | 'loading' | 'loaded' | 'missing' | 'error'>('idle')
  const [content, setContent] = useState('')
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !outputRef || status !== 'idle') return
    let cancelled = false
    setStatus('loading')
    loadVerificationOutput(outputRef, act)
      .then((text) => {
        if (cancelled) return
        if (text === null) setStatus('missing')
        else {
          setContent(text)
          setStatus('loaded')
        }
      })
      .catch((e) => {
        if (cancelled) return
        setError(e instanceof Error ? e.message : String(e))
        setStatus('error')
      })
    return () => { cancelled = true }
  }, [open, outputRef, act, status])

  if (!outputRef) return <p className="text-xs text-neutral-500">No output was captured for this run.</p>
  return (
    <details data-verification-output={outputRef} open={open}
      onToggle={(e) => setOpen(e.currentTarget.open)}
      className="mt-1 rounded border border-neutral-200 dark:border-neutral-800">
      <summary className="cursor-pointer px-2 py-1 text-xs text-neutral-600 dark:text-neutral-300">Output</summary>
      <div className="border-t border-neutral-200 p-2 dark:border-neutral-800">
        {status === 'loading' && <p className="text-xs text-neutral-500">Loading output…</p>}
        {status === 'missing' && <p className="text-xs text-neutral-500">The recorded output is no longer available.</p>}
        {status === 'error' && <p role="alert" className="text-xs text-red-600 dark:text-red-400">Could not load output: {error}</p>}
        {status === 'loaded' && (
          <pre className="max-h-72 overflow-auto bg-neutral-50 p-2 text-xs whitespace-pre-wrap dark:bg-neutral-950">{content}</pre>
        )}
      </div>
    </details>
  )
}

interface Props {
  taskId: number
  board: Pick<Board, 'verification_required' | 'verification_checks'> & Partial<Pick<Board, 'scripts_required' | 'scripts'>>
  verification: TaskVerification | null
  act: Act
  /** Reload the snapshot after running checks or recording an override. */
  reload?: () => void | Promise<void>
  /** A load or action failure, shown above the checks. */
  error?: string | null
  heading?: string
}

/**
 * A task's verification evidence: every configured check's recorded outcome, the exact command it ran and where,
 * an independent stale explanation, and the task-level human override. Outcomes are never collapsed or rewritten.
 */
export function VerificationPanel({ taskId, board, verification, act, reload, error, heading = 'Verification' }: Props) {
  const checks = board.scripts ?? board.verification_checks ?? []
  const [running, setRunning] = useState(false)
  const [saving, setSaving] = useState(false)
  const [reason, setReason] = useState('')
  const [formError, setFormError] = useState<string | null>(null)

  if (checks.length === 0) return null

  const gate = verificationGate(board, verification)
  const override = verification?.override ?? null
  const overrideStale = !!override && !verification?.override_applies
  const canOverride = !!verification && !!verification.currentSha && !verification.isDirty

  async function run() {
    if (running) return
    setRunning(true)
    setFormError(null)
    try {
      await runTaskVerification(taskId, act)
      await reload?.()
    } finally {
      setRunning(false)
    }
  }

  async function submitOverride() {
    if (saving || !reason.trim()) return
    setSaving(true)
    setFormError(null)
    try {
      await recordTaskVerificationOverride(taskId, reason, act)
      setReason('')
      await reload?.()
    } catch (e) {
      setFormError(e instanceof Error ? e.message : String(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section data-verification-panel={taskId} aria-label={heading}
      className="flex flex-col gap-3 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">{heading}</span>
        {verification?.currentSha
          ? <code className="text-xs text-neutral-500" title="The revision these outcomes describe">HEAD {shortSha(verification.currentSha)}</code>
          : <span className="text-xs text-neutral-500">No current revision</span>}
        {verification?.isDirty && <Pill tone="attention" label="Uncommitted changes" />}
        <div className="flex-1" />
        <button type="button" className="btn" disabled={running} onClick={() => void run()}>
          {running ? 'Running…' : 'Run verification'}
        </button>
      </div>

      {error && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{error}</p>}

      {!verification && <p className="text-xs text-neutral-500">Loading verification status…</p>}

      {verification && (
        <ul className="flex flex-col gap-2">
          {verification.checks.map((e) => {
            const outcome = VERIFICATION_OUTCOME[e.outcome]
            const why = e.stale ? staleExplanation(e.run, verification.currentSha, verification.isDirty) : ''
            return (
              <li key={e.check.id} data-verification-check={e.check.id}
                className="rounded border border-neutral-200 p-2 text-xs dark:border-neutral-800">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-sm font-medium">{e.check.name || e.check.id}</span>
                  {e.check.preflight
                    ? <span data-verification-preflight="true"><Pill tone="neutral" label="Preflight" /></span>
                    : <span className="text-neutral-500">{e.check.required ? 'Required' : 'Optional'}</span>}
                  <span data-verification-outcome={e.outcome}><Pill tone={outcome.tone} label={outcome.label} /></span>
                  {e.stale && <span data-verification-stale="true"><Pill tone={VERIFICATION_STALE.tone} label={VERIFICATION_STALE.label} /></span>}
                  {e.override_applies && <span data-verification-overridden="true"><Pill tone={VERIFICATION_OVERRIDDEN.tone} label={VERIFICATION_OVERRIDDEN.label} /></span>}
                </div>
                {e.stale && why && <p className="mt-1 text-amber-700 dark:text-amber-300">{why}</p>}
                <dl className="mt-1 grid grid-cols-[7rem_1fr] gap-x-2 gap-y-0.5 text-neutral-500">
                  <dt>Tested commit</dt>
                  <dd><code data-verification-sha>{e.run?.commit_sha || '(unknown)'}</code></dd>
                  <dt>Command</dt>
                  <dd><code data-verification-command>{[e.check.cmd, ...e.check.args].join(' ')}</code></dd>
                  <dt>cwd</dt>
                  <dd><code data-verification-cwd>{e.run?.cwd || '(not run)'}</code></dd>
                  <dt>Exit code</dt>
                  <dd data-verification-exit>{e.run?.exit_code ?? 'unavailable'}</dd>
                  <dt>Started</dt>
                  <dd>{e.run?.started_at ?? '—'}</dd>
                  <dt>Ended</dt>
                  <dd>{e.run?.ended_at ?? '—'}</dd>
                </dl>
                <VerificationOutputViewer key={e.run?.output_ref ?? e.check.id} outputRef={e.run?.output_ref ?? null} act={act} />
              </li>
            )
          })}
        </ul>
      )}

      {override && (
        <div data-verification-override={override.id}
          className="rounded border border-violet-200 bg-violet-50/60 p-2 text-xs dark:border-violet-900/70 dark:bg-violet-950/30">
          <div className="flex flex-wrap items-center gap-1.5">
            <Pill tone={VERIFICATION_OVERRIDDEN.tone} label={VERIFICATION_OVERRIDDEN.label} />
            <span className={overrideStale ? 'text-amber-700 dark:text-amber-300' : 'text-violet-700 dark:text-violet-300'}>
              {overrideStale ? 'Stale override' : 'Current override'}
            </span>
          </div>
          <dl className="mt-1 grid grid-cols-[7rem_1fr] gap-x-2 gap-y-0.5">
            <dt className="text-neutral-500">Actor</dt><dd>{override.actor}</dd>
            <dt className="text-neutral-500">Reason</dt><dd className="whitespace-pre-wrap">{override.reason}</dd>
            <dt className="text-neutral-500">Recorded</dt><dd>{override.created_at}</dd>
            <dt className="text-neutral-500">Commit</dt><dd><code>{override.commit_sha || '(unknown)'}</code></dd>
          </dl>
          {overrideStale && verification && (
            <p className="mt-1 text-amber-700 dark:text-amber-300">
              {overrideStaleExplanation(override, verification.currentSha, verification.isDirty)}
            </p>
          )}
        </div>
      )}

      {gate.active && !gate.passing && (
        <form className="flex flex-col gap-2 border-t border-neutral-200 pt-2 dark:border-neutral-800"
          onSubmit={(e) => { e.preventDefault(); void submitOverride() }}>
          <div className="text-xs text-neutral-500">{gate.blockedReason}</div>
          {canOverride ? (
            <>
              <label>
                <span className="label">Override verification</span>
                <textarea aria-label="Override reason" className="input h-16" value={reason}
                  placeholder="Why is it safe to finish without passing checks?" disabled={saving}
                  onChange={(e) => setReason(e.target.value)} />
              </label>
              {formError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{formError}</p>}
              <div className="flex justify-end">
                <button type="submit" className="btn" disabled={saving || !reason.trim()}>
                  {saving ? 'Recording…' : 'Record override'}
                </button>
              </div>
            </>
          ) : (
            <p className="text-xs text-neutral-500">
              {verification && !verification.currentSha
                ? 'This task has no current revision, so there is nothing to override.'
                : 'Commit or discard the uncommitted changes in the task worktree before overriding verification.'}
            </p>
          )}
        </form>
      )}
    </section>
  )
}
