import { useMobileLayout } from '../ui/useMobileLayout'
import { type Task } from '../../../shared/board/types'
import { EffortSelect } from './EffortSelect'
import { TemperatureInput } from './TemperatureInput'
import { offersTemperature } from '../../../shared/harnesses/temperature'
import { useState } from 'react'
import type { AgentRunnerConfig, Column, Trigger } from '../../../shared/board/types'
import type { BoardScript, ColumnScript, ColumnVerification } from '../../../shared/verification/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { canonicalTrigger, runnerConfigs } from '../../../shared/board/columns'
import { call, type Act } from '../app/api'
import { Modal } from '../ui/Modal'

const VARS = ['task.title', 'task.description', 'task.attachments', 'epic.title', 'epic.description', 'epic.attachments', 'prev.summary', 'review.evidence', 'script.output', 'verification.output', 'artifacts', 'artifact.<name>', 'diff', 'branch', 'base', 'worktree', 'card.files', 'column.name', 'board.name']

interface Props {
  column: Column
  columns: Column[]
  tasks?: readonly Task[]
  harnesses: HarnessInfo[]
  act: Act
  onClose: () => void
  /** The board's trusted scripts, used by the Script step's checkbox list. */
  scripts?: BoardScript[]
  boardScripts?: BoardScript[]
}

/** One atomic updateColumn patch: exactly one execution mode survives, so the DB never sees both. */
export function columnDialogPatch(o: {
  name: string
  isDone: boolean
  finish: boolean
  agentEnabled: boolean
  trigger: Trigger
  verifyEnabled: boolean
  verify: ColumnVerification
  /** Optional canonical script mode; when present, returns `script` instead of the legacy `verify` alias. */
  scriptEnabled?: boolean
  script?: ColumnScript
  reviewRole?: Column['review_role']
}) {
  if (o.scriptEnabled !== undefined || o.script !== undefined) {
    const scriptEnabled = o.scriptEnabled ?? o.verifyEnabled
    return columnDialogScriptPatch({
      name: o.name, isDone: o.isDone, finish: o.finish, agentEnabled: o.agentEnabled, trigger: o.trigger,
      scriptEnabled, script: o.script ?? { ...o.verify }, reviewRole: o.reviewRole
    })
  }
  const noExecutionMode = !o.agentEnabled && !o.verifyEnabled
  return {
    name: o.name,
    is_done: o.isDone ? 1 : 0,
    finish_on_enter: o.finish && noExecutionMode ? 1 : 0,
    trigger: o.agentEnabled && !o.verifyEnabled ? o.trigger : null,
    verify: o.verifyEnabled ? o.verify : null,
    ...(o.reviewRole !== undefined ? { review_role: o.reviewRole } : {})
  }
}

/** The canonical script-mode patch. Kept separate so the legacy `columnDialogPatch` stays source-compatible. */
export function columnDialogScriptPatch(o: {
  name: string
  isDone: boolean
  finish: boolean
  agentEnabled: boolean
  trigger: Trigger
  scriptEnabled: boolean
  script: ColumnScript
  reviewRole?: Column['review_role']
}) {
  const noExecutionMode = !o.agentEnabled && !o.scriptEnabled
  return {
    name: o.name,
    is_done: o.isDone ? 1 : 0,
    finish_on_enter: o.finish && noExecutionMode ? 1 : 0,
    trigger: o.agentEnabled && !o.scriptEnabled ? o.trigger : null,
    script: o.scriptEnabled ? o.script : null,
    ...(o.reviewRole !== undefined ? { review_role: o.reviewRole } : {})
  }
}

/** Build the canonical trigger from the dialog's ordered runner list. */
export function triggerFromRunners(base: Trigger, runners: AgentRunnerConfig[]): Trigger {
  const first = runners[0]
  return canonicalTrigger({
    ...base,
    harness: first.harness,
    model: first.model,
    prompt: first.prompt,
    effort: first.effort,
    temperature: first.temperature,
    runners: runners.length > 1 ? runners : undefined
  })
}

export function ColumnDialog({ column, columns, tasks = [], harnesses, act, onClose, scripts: scriptsProp, boardScripts }: Props) {
  const fallback: Trigger = {
    harness: harnesses[0]?.id ?? '', model: '', prompt: 'Task: {{task.title}}\n\n{{task.description}}\n\n',
    permission: 'read', onSuccess: null, onFailure: null
  }
  const initial = column.trigger ?? fallback
  const mobile = useMobileLayout()
  const [position, setPosition] = useState(columns.findIndex((c) => c.id === column.id))
  const [name, setName] = useState(column.name)
  const [isDone, setIsDone] = useState(!!column.is_done)
  const [finish] = useState(!!column.finish_on_enter) // legacy flag, kept as is: Done is what finishes cards now
  const [enabled, setEnabled] = useState(!!column.trigger)
  const [verifyEnabled, setVerifyEnabled] = useState(!!(column.script ?? column.verify))
  const [t, setT] = useState<Trigger>(initial)
  const [runners, setRunners] = useState<AgentRunnerConfig[]>(() => runnerConfigs(initial))
  const initialScript: ColumnScript = column.script ?? (column.verify ? { ...column.verify } : { onSuccess: null, onFailure: null })
  const [v, setV] = useState<ColumnScript>(initialScript)
  const [stageRole, setStageRole] = useState<'' | 'review' | 'pr-review'>(column.review_role ?? '')
  const [deleteMessage, setDeleteMessage] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const boardScriptsList = scriptsProp ?? boardScripts ?? []
  const selectableScripts = boardScriptsList.filter((script) => script.preflight !== true)
  const selectedIds = v.scriptIds ?? selectableScripts.map((script) => script.id)
  const allSelected = v.scriptIds === undefined || selectedIds.length === selectableScripts.length
  // A persisted invalid fan-out can still reach the dialog in tests or an old draft: show it immediately.
  const [error, setError] = useState<string | null>(() =>
    initial.permission === 'full' && runnerConfigs(initial).length > 1
      ? 'Full-auto columns can only run one agent. Remove the extra runners first, or keep Read-only.'
      : null)
  const set = (patch: Partial<Trigger>) => setT({ ...t, ...patch })
  const setVerify = (patch: Partial<ColumnScript>) => setV({ ...v, ...patch })
  const setAgentMode = (on: boolean) => { setEnabled(on); if (on) setVerifyEnabled(false) }
  const setVerificationMode = (on: boolean) => { setVerifyEnabled(on); if (on) setEnabled(false) }
  const others = columns.filter((c) => c.id !== column.id)

  const setRunner = (index: number, patch: Partial<AgentRunnerConfig>) =>
    setRunners((rs) => rs.map((r, i) => (i === index ? { ...r, ...patch } : r)))
  const addRunner = () => {
    if (t.permission === 'full') {
      setError('Full-auto columns can only run one agent. Switch to Read-only to add another runner.')
      return
    }
    const base = runners[runners.length - 1]
    setError(null)
    setRunners([...runners, { ...base }])
  }
  const removeRunner = (index: number) => {
    if (runners.length <= 1) return
    setError(null)
    setRunners(runners.filter((_, i) => i !== index))
  }
  const setPermission = (permission: Trigger['permission']) => {
    if (permission === 'full' && runners.length > 1) {
      setError('Full-auto columns can only run one agent. Remove the extra runners first, or keep Read-only.')
      return
    }
    setError(null)
    set({ permission })
  }

  async function save() {
    if (enabled) {
      if (t.permission === 'full' && runners.length > 1) {
        setError('Full-auto columns can only run one agent. Remove the extra runners first, or keep Read-only.')
        return
      }
      const empty = runners.findIndex((r) => !r.prompt.trim())
      if (empty >= 0) {
        setError(`Runner ${empty + 1} needs a prompt.`)
        return
      }
    }
    setError(null)
    const trigger = triggerFromRunners(t, runners)
    const patch = columnDialogScriptPatch({
      name, isDone, finish, agentEnabled: enabled, trigger, scriptEnabled: verifyEnabled, script: v,
      reviewRole: stageRole || null
    })
    const ok = await act(call('updateColumn', column.id, patch).then(() => true))
    if (!ok) return
    if (mobile && position !== columns.findIndex((c) => c.id === column.id)) {
      if (!await act(call('moveColumn', column.id, position).then(() => true))) return
    }
    onClose()
  }

  function confirmRemoval() {
    let message = `Delete column "${column.name}"?`
    if (column.workflow_id != null && !others.some((c) => c.workflow_id === column.workflow_id)) {
      message += '\n\nThis also deletes the workflow.'
      const assigned = tasks.filter((task) => task.workflow_id === column.workflow_id && task.column_id !== column.id)
      if (assigned.length) message += ' Its cards in other columns keep their history and lose their workflow assignment.'
      if (assigned.some((task) => task.auto_start)) message += ' Pending auto-starts for those cards will be canceled.'
    }
    setError(null)
    setDeleteMessage(message)
  }

  async function remove() {
    setDeleting(true)
    try {
      await call('deleteColumn', column.id)
      onClose()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setDeleting(false)
    }
  }

  if (deleteMessage !== null) {
    const cancelRemoval = () => {
      if (deleting) return
      setError(null)
      setDeleteMessage(null)
    }
    return (
      <Modal title="Delete column" onClose={cancelRemoval} footer={<>
        <button className="btn" onClick={cancelRemoval} disabled={deleting}>Cancel</button>
        <button className="btn-danger" onClick={remove} disabled={deleting}>Delete column</button>
      </>}>
        <p className="whitespace-pre-line text-sm">{deleteMessage}</p>
        {error && <p role="alert" className="mt-3 text-sm text-red-600 dark:text-red-400">{error}</p>}
      </Modal>
    )
  }

  const target = (label: string, value: number | null, onChange: (v: number | null) => void) => (
    <label className="flex-1">
      <span className="label">{label}</span>
      <select className="input" value={value ?? ''} onChange={(e) => onChange(e.target.value ? Number(e.target.value) : null)}>
        <option value="">Stay in this column</option>
        {others.map((c) => <option key={c.id} value={c.id}>Move to {c.name}</option>)}
      </select>
    </label>
  )

  return (
    <Modal title={`Column: ${column.name}`} onClose={onClose} footer={<>
      <button className="btn-danger" onClick={confirmRemoval}>Delete column</button>
      <div className="flex-1" />
      <button className="btn" onClick={onClose}>Cancel</button>
      <button className="btn-primary" onClick={save}>Save</button>
    </>}>
      <div className="flex flex-col gap-4">
        <label>
          <span className="label">Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        {mobile && <label>
          <span className="label">Column position</span>
          <select className="input" value={position} onChange={(e) => setPosition(Number(e.target.value))}>
            {columns.map((c, index) => <option key={c.id} value={index}>{index + 1}{c.id === column.id ? ' (current)' : ` · ${c.name}`}</option>)}
          </select>
        </label>}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={isDone} onChange={(e) => setIsDone(e.target.checked)} />
          Done column <span className="text-xs text-neutral-500">(cards that enter are finished and their worktrees removed)</span>
        </label>
        <label className="flex items-center gap-2 text-sm">
          Stage purpose
          <select className="input" value={stageRole} onChange={(e) => setStageRole(e.target.value as typeof stageRole)}>
            <option value="">Automatic</option>
            <option value="review">Review stage</option>
            <option value="pr-review">PR review stage</option>
          </select>
        </label>
        <div data-step-type className="flex flex-wrap items-center gap-4 rounded-md border border-neutral-200 p-3 text-sm dark:border-neutral-800">
          <span className="font-medium">Step type</span>
          <label className="flex items-center gap-1.5">
            <input type="radio" name={`step-type-${column.id}`} checked={enabled} onChange={() => setAgentMode(true)} /> Agent
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" name={`step-type-${column.id}`} checked={verifyEnabled} onChange={() => setVerificationMode(true)} /> Script
          </label>
          <label className="flex items-center gap-1.5">
            <input type="radio" name={`step-type-${column.id}`} checked={!enabled && !verifyEnabled} onChange={() => { setEnabled(false); setVerifyEnabled(false) }} /> None
          </label>
        </div>


        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={enabled} onChange={(e) => setAgentMode(e.target.checked)} />
          ⚡ Run an agent when a card enters this column
        </label>

        {enabled && (
          <div className="flex flex-col gap-4 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
            <div>
              <span className="label">Permissions</span>
              <div className="flex gap-4 text-sm">
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={t.permission === 'read'} onChange={() => setPermission('read')} /> Read-only
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" checked={t.permission === 'full'} onChange={() => setPermission('full')} />
                  Full-auto <span className="text-xs text-amber-600">⚠ edits files and runs commands without asking</span>
                </label>
              </div>
              <p className="mt-1 text-xs text-neutral-500">
                Read-only columns can run several reviewers in parallel on the same card. Full-auto runs exactly one.
              </p>
            </div>

            <div className="flex flex-col gap-3" data-runner-list>
              {runners.map((r, i) => {
                const harness = harnesses.find((h) => h.id === r.harness)
                return (
                  <div key={i} data-runner-index={i} className="flex flex-col gap-3 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium">Runner {i + 1}</span>
                      <span className="flex-1" />
                      {runners.length > 1 && (
                        <button type="button" className="text-xs text-red-600 underline" onClick={() => removeRunner(i)}>Remove</button>
                      )}
                    </div>
                    <div className="flex gap-3">
                      <label className="flex-1">
                        <span className="label">Harness</span>
                        <select className="input" value={r.harness} onChange={(e) => setRunner(i, { harness: e.target.value, model: '', effort: undefined, temperature: undefined })}>
                          {harnesses.map((h) => (
                            <option key={h.id} value={h.id}>{h.name}{h.path ? '' : ' (not installed)'}</option>
                          ))}
                        </select>
                      </label>
                      <label className="flex-1">
                        <span className="label">Model {harness && !harness.loggedIn && <span className="text-red-600">· {harness.authDetail}</span>}</span>
                        <input className="input" list={`harness-models-${i}`} placeholder="Harness default" value={r.model}
                          onChange={(e) => setRunner(i, { model: e.target.value })} />
                        <datalist id={`harness-models-${i}`}>
                          {harness?.models.map((m) => <option key={m} value={m} />)}
                        </datalist>
                      </label>
                      <EffortSelect className="w-40" harness={harness} model={r.model} value={r.effort ?? ''}
                        onChange={(effort) => setRunner(i, { effort: effort || undefined })} />
                    </div>
                    {offersTemperature(harness, r.model) && (
                      <TemperatureInput value={r.temperature ?? null}
                        onChange={(temperature) => setRunner(i, { temperature: temperature ?? undefined })} />
                    )}
                    <label>
                      <span className="label">Prompt</span>
                      <textarea className="input h-32 font-mono" value={r.prompt} onChange={(e) => setRunner(i, { prompt: e.target.value })} />
                    </label>
                  </div>
                )
              })}
            </div>
            <div className="flex items-center gap-2">
              <button type="button" className="btn" disabled={t.permission === 'full'} onClick={addRunner}>+ Add runner</button>
              {t.permission === 'full' && <span className="text-xs text-neutral-500">Full-auto columns run one agent.</span>}
            </div>
            <span className="block text-xs text-neutral-500">
              Variables: {VARS.map((v) => <code key={v} className="mr-1.5">{`{{${v}}}`}</code>)}
            </span>

            {error && <div role="alert" className="rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</div>}

            <div className="flex gap-3">
              {target('On success', t.onSuccess, (value) => set({ onSuccess: value }))}
              {target('On failure', t.onFailure, (value) => set({ onFailure: value }))}
            </div>
          </div>
        )}

        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" checked={verifyEnabled} onChange={(e) => setVerificationMode(e.target.checked)} />
          Run board scripts <span className="text-xs font-normal text-neutral-500">(Run verification checks)</span>
        </label>

        {verifyEnabled && (
          <div data-script-column-config="true" data-verification-column-config className="flex flex-col gap-3 rounded-md border border-emerald-200 p-3 dark:border-emerald-900/70">
            <p className="text-xs text-neutral-500">
              Runs this board's trusted scripts in the card's worktree. No agent runs in this column. Scripts may have side
              effects; a script that leaves the worktree dirty still follows the exit-code route, and its evidence is stale.
            </p>
            <div data-script-selection className="flex flex-col gap-2">
              <div className="text-sm font-medium">Scripts to run</div>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={allSelected} aria-label="All scripts"
                  onChange={(e) => setVerify({ scriptIds: e.target.checked ? undefined : [] })} />
                All scripts <span className="text-xs text-neutral-500">(every non-preflight board script)</span>
              </label>
              {selectableScripts.length === 0 && <p className="text-xs text-neutral-500">This board has no non-preflight scripts yet.</p>}
              {selectableScripts.map((script) => {
                const checked = selectedIds.includes(script.id)
                return (
                  <label key={script.id} data-script-option={script.id} className="ml-4 flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={checked} aria-label={`Run script ${script.name || script.id}`}
                      onChange={(e) => {
                        const next = e.target.checked
                          ? [...selectedIds.filter((id) => id !== script.id), script.id]
                          : selectedIds.filter((id) => id !== script.id)
                        // Selecting every script is the same as the legacy all-scripts default.
                        setVerify({ scriptIds: next.length === selectableScripts.length ? undefined : next })
                      }} />
                    {script.name || script.id} <span className="font-mono text-xs text-neutral-500">{script.cmd}</span>
                  </label>
                )
              })}
              <p className="text-xs text-neutral-500">
                {v.scriptIds === undefined ? 'Running all non-preflight scripts.' : `Running ${selectedIds.length} selected script${selectedIds.length === 1 ? '' : 's'}.`}
              </p>
            </div>
            <div className="flex gap-3">
              {target('On success', v.onSuccess, (value) => setVerify({ onSuccess: value }))}
              {target('On failure', v.onFailure, (value) => setVerify({ onFailure: value }))}
            </div>
          </div>
        )}
      </div>
    </Modal>
  )
}
