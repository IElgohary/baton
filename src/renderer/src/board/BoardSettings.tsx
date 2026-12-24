import { useEffect, useState } from 'react'
import type { BoardData, FinishMode } from '../../../shared/board/types'
import type { BoardScript, BoardScriptConfig } from '../../../shared/verification/types'
import { MAX_VERIFICATION_TIMEOUT_SECONDS } from '../../../shared/verification/script-rules'
import { call, type Act } from '../app/api'
import { Modal } from '../ui/Modal'
import { addVerificationCheck, boardScriptsSavePayload, moveVerificationCheck, removeVerificationCheck, removeVerificationEnvEntry, scriptDraft, updateVerificationCheck, verificationArgs, verificationEnvEntry } from '../verification/script-config'
import { BoardWorktrees } from './BoardWorktrees'

export const FINISH_MODES: { value: FinishMode; label: string }[] = [
  { value: 'pr', label: 'pull request (stacked for epics)' },
  { value: 'merge', label: 'local merge' },
  { value: 'publish', label: 'publish branch' },
  { value: 'notify', label: 'notify only' }
]

/** Everything about the board itself in one place; deleting it lives here, out of the way. */
export function BoardSettings({ data: { board }, act, onClose }: { data: BoardData; act: Act; onClose: () => void }) {
  const [branches, setBranches] = useState<string[]>([])
  const [view, setView] = useState<'board' | 'worktrees'>('board')
  const [verification, setVerification] = useState<BoardScriptConfig>(() => scriptDraft(board))
  const [verificationError, setVerificationError] = useState<string | null>(null)
  const loadBranches = () => act(call('listBranches', board.id)).then((b) => b && setBranches(b))
  useEffect(() => { loadBranches() }, [board.id])

  const setChecks = (checks: BoardScript[]) => setVerification((current) => ({ ...current, scripts: checks }))
  const saveVerification = async () => {
    const result = boardScriptsSavePayload({ verification_required: verification.scripts_required, verification_checks: verification.scripts })
    setVerificationError(result.error ?? null)
    if (!result.config) return
    const saved = await act(call('updateBoardScripts', board.id, {
      scripts_required: result.config.verification_required,
      scripts: result.config.verification_checks
    }))
    if (saved) setVerification(scriptDraft({
      verification_required: saved.scripts_required,
      verification_checks: saved.scripts,
      scripts_required: saved.scripts_required,
      scripts: saved.scripts
    }))
  }

  return (
    <Modal title={`Board settings: ${board.name}`} onClose={onClose}>
      <nav role="tablist" className="mb-4 flex gap-4 border-b border-neutral-200 text-sm dark:border-neutral-800">
        {([['board', 'Board'], ['worktrees', 'Worktrees']] as const).map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={view === id} onClick={() => setView(id)}
            className={`border-b-2 pb-2 ${view === id ? 'border-indigo-500 font-medium text-neutral-900 dark:text-neutral-100' : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}>
            {label}
          </button>
        ))}
      </nav>
      {view === 'worktrees' ? <BoardWorktrees boardId={board.id} act={act} /> : (
      <div className="flex flex-col gap-4">
        <label title="Branch tasks start from (and merge or target PRs into)">
          <span className="label">Base branch</span>
          <select className="input font-mono" value={board.base_branch} onFocus={loadBranches}
            onChange={(e) => act(call('updateBaseBranch', board.id, e.target.value))}>
            {!branches.includes(board.base_branch) && <option value={board.base_branch}>{board.base_branch}{branches.length ? ' (missing)' : ''}</option>}
            {branches.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
          <span className="mt-1 block text-xs text-neutral-500">New tasks and epic planning start from the latest <code>origin/{board.base_branch}</code>.</span>
        </label>
        <label title="What happens when a task enters a finish column">
          <span className="label">When a card is finished</span>
          <select className="input" value={board.finish_mode}
            onChange={(e) => act(call('setFinishMode', board.id, e.target.value as FinishMode))}>
            {FINISH_MODES.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
          </select>
        </label>

        <section data-script-settings="true" data-verification-settings className="flex flex-col gap-3 rounded-md border border-neutral-200 p-3 dark:border-neutral-800" aria-labelledby="verification-settings-title">
          <div className="flex items-start gap-3">
            <input id="verification-required" type="checkbox" className="mt-0.5" checked={verification.scripts_required === 1}
              onChange={(e) => setVerification((current) => ({ ...current, scripts_required: e.target.checked ? 1 : 0 }))} />
            <label htmlFor="verification-required" className="min-w-0">
              <span id="verification-settings-title" className="block font-medium">Require scripts for this board<span className="sr-only"> Require verification for this board</span></span>
              <span className="mt-1 block text-xs text-neutral-500">
                Existing boards keep their current behavior until verification is configured. Scripts are trusted, user-configured
                commands (verification checks in older boards). <span className="sr-only">agents, artifacts, and transcripts can never add or change trusted verification commands.</span>
                Agents, artifacts, and transcripts can never add or change trusted scripts. Scripts may have side effects (formatting,
                code generation, opening a PR); if one leaves the worktree dirty, its evidence is stale.
              </span>
            </label>
          </div>

          <div className="flex items-center gap-2 border-t border-neutral-200 pt-3 dark:border-neutral-800">
            <div className="flex-1 text-sm font-medium">Scripts <span className="font-normal text-neutral-500">Trusted verification commands</span></div>
            <button type="button" className="btn" title="+ Add check" onClick={() => setChecks(addVerificationCheck(verification.scripts))}>+ Add script</button>
          </div>
          {verification.scripts.length === 0 && (
            <p className="text-xs text-neutral-500">No trusted verification commands configured yet. Scripts stay inactive until you add and save one.</p>
          )}

          {verification.scripts.map((check, index) => (
            <fieldset key={check.id} data-script={check.id} data-verification-check={check.id} className="flex flex-col gap-2 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
              <legend className="px-1 text-xs font-medium text-neutral-500">Script {index + 1}{check.name ? `: ${check.name}` : ''}<span className="sr-only"> Check {index + 1}{check.name ? `: ${check.name}` : ''}</span></legend>
              <div className="grid grid-cols-2 gap-2">
                <label>
                  <span className="label">Name</span>
                  <input className="input" aria-label={`Check ${index + 1} name`} placeholder="Unit tests" value={check.name}
                    onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { name: e.target.value }))} />
                </label>
                <label>
                  <span className="label">Command</span>
                  <input className="input font-mono" aria-label={`Check ${index + 1} command`} placeholder="npm" value={check.cmd}
                    onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { cmd: e.target.value }))} />
                </label>
              </div>
              <label>
                <span className="label">Arguments (one per line)</span>
                <textarea className="input font-mono" rows={2} aria-label={`Check ${index + 1} arguments`} placeholder="test"
                  value={check.args.join('\n')}
                  onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { args: verificationArgs(e.target.value) }))} />
                <span className="mt-1 block text-xs text-neutral-500">Each line is passed as one literal argument; no shell parsing.</span>
              </label>
              <label>
                <span className="label">Working directory</span>
                <input className="input font-mono" aria-label={`Check ${index + 1} cwd`} placeholder="(checkout root)" value={check.cwd}
                  onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { cwd: e.target.value }))} />
                <span className="mt-1 block text-xs text-neutral-500">Relative to the checkout root; leave empty for the root.</span>
              </label>
              <label>
                <span className="label">Suggested user action</span>
                <input className="input" aria-label={`Check ${index + 1} suggested action`} placeholder="e.g. Start Docker, then Resume."
                  value={check.suggestedAction ?? ''}
                  onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { suggestedAction: e.target.value }))} />
                <span className="mt-1 block text-xs text-neutral-500">Shown on a card when this check blocks it. Display-only: Baton never runs or repairs anything from this text.</span>
              </label>
              <div className="flex flex-col gap-1">
                <span className="label">Environment overrides</span>
                {Object.entries(check.env).map(([key, value], envIndex) => (
                  <div key={`${check.id}-env-${envIndex}`} className="flex items-center gap-2">
                    <input className="input font-mono" aria-label={`Check ${index + 1} env ${envIndex + 1} name`} placeholder="NAME" value={key}
                      onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { env: verificationEnvEntry(check.env, envIndex, e.target.value, value) }))} />
                    <input className="input font-mono" aria-label={`Check ${index + 1} env ${envIndex + 1} value`} placeholder="value" value={value}
                      onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { env: verificationEnvEntry(check.env, envIndex, key, e.target.value) }))} />
                    <button type="button" className="btn shrink-0" title="Remove environment override"
                      onClick={() => setChecks(updateVerificationCheck(verification.scripts, check.id, { env: removeVerificationEnvEntry(check.env, envIndex) }))}>✕</button>
                  </div>
                ))}
                <button type="button" className="btn self-start"
                  onClick={() => setChecks(updateVerificationCheck(verification.scripts, check.id, { env: verificationEnvEntry(check.env, Object.keys(check.env).length, '', '') }))}>+ Add env override</button>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <label className="flex items-center gap-2 text-sm">
                  <input type="checkbox" aria-label={`Check ${index + 1} preflight`} checked={check.preflight === true}
                    onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { preflight: e.target.checked }))} />
                  Preflight
                </label>
                {check.preflight ? (
                  <span className="text-xs text-neutral-500">
                    Environment gate: runs before script columns and write-enabled agent columns; a failure blocks the step.
                  </span>
                ) : (
                  <label className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={check.required}
                      onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { required: e.target.checked }))} />
                    Required
                  </label>
                )}
                <label className="flex items-center gap-2 text-sm">
                  Timeout <input type="number" className="input w-24" min={1} max={MAX_VERIFICATION_TIMEOUT_SECONDS} aria-label={`Check ${index + 1} timeout seconds`} value={check.timeoutSeconds}
                    onChange={(e) => setChecks(updateVerificationCheck(verification.scripts, check.id, { timeoutSeconds: Number(e.target.value) }))} /> seconds
                </label>
                <div className="flex-1" />
                <button type="button" className="btn" disabled={index === 0} title="Move check up"
                  onClick={() => setChecks(moveVerificationCheck(verification.scripts, check.id, -1))}>Move up</button>
                <button type="button" className="btn" disabled={index === verification.scripts.length - 1} title="Move check down"
                  onClick={() => setChecks(moveVerificationCheck(verification.scripts, check.id, 1))}>Move down</button>
                <button type="button" className="btn-danger" title="Remove this trusted script"
                  onClick={() => setChecks(removeVerificationCheck(verification.scripts, check.id))}>Remove check</button>
              </div>
            </fieldset>
          ))}

          {verificationError && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{verificationError}</p>}
          <div className="flex justify-end">
            <button type="button" className="btn" title="Save verification" onClick={saveVerification}>Save scripts <span className="sr-only">Save verification</span></button>
          </div>
        </section>

        <div className="flex items-center gap-3 rounded-md border border-red-200 p-3 dark:border-red-900/60">
          <div className="flex-1 text-sm">
            <div className="font-medium">Delete this board</div>
            <div className="text-xs text-neutral-500">Removes its tasks and worktree folders. Leftover work is committed to each branch first; branches stay.</div>
          </div>
          <button className="btn-danger shrink-0" onClick={async () => {
            if (!confirm(`Delete board "${board.name}" and all its tasks?`)) return
            if (await act(call('deleteBoard', board.id).then(() => true))) onClose()
          }}>Delete board</button>
        </div>
      </div>
      )}
    </Modal>
  )
}
