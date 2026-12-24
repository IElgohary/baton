import type { Settings } from '../../../shared/settings/types'
import { useEffect } from 'react'
import { EffortSelect } from './EffortSelect'
import { useState } from 'react'
import type { Column, Workflow } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { isVerifyColumn } from '../../../shared/board/columns'
import { WORKFLOW_TEMPLATES, type WorkflowTemplate } from '../../../shared/board/workflowTemplates'
import { call, type Act } from '../app/api'
import { Modal } from '../ui/Modal'

/** A name no workflow on the board uses yet: the template's, or the template's with a number. */
export function freeWorkflowName(name: string, workflows: Pick<Workflow, 'name'>[]): string {
  const taken = new Set(workflows.map((w) => w.name.toLowerCase()))
  if (!taken.has(name.toLowerCase())) return name
  for (let n = 2; ; n++) if (!taken.has(`${name} ${n}`.toLowerCase())) return `${name} ${n}`
}

/** Start blank (a name and an entry column) or from a built-in template, optionally adapting its AGENTS.md section. */
export function AddWorkflowDialog({ boardId, act, onClose, harnesses = [], workflows = [], columns = [] }: {
  boardId: number; act: Act; onClose: () => void; harnesses?: HarnessInfo[]; workflows?: Workflow[]; columns?: Column[]
}) {
  const [template, setTemplate] = useState<WorkflowTemplate | null>(null)
  const [name, setName] = useState('')
  const [entry, setEntry] = useState('')
  const [updateAgents, setUpdateAgents] = useState(true)
  const [harness, setHarness] = useState(() => (harnesses.find((h) => h.loggedIn) ?? harnesses[0])?.id ?? '')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [saving, setSaving] = useState(false)
  const picked = harnesses.find((h) => h.id === harness)
  const adhoc = columns.find(isVerifyColumn)
  const sessions = Math.max(1, ...(template?.stages ?? []).map((s) => s.agent?.runners.length ?? 1))
  const [settings, setSettings] = useState<Settings | null>(null)
  useEffect(() => { void act(call('getSettings')).then((s) => s && setSettings(s)) }, [])
  const raise = settings !== null && sessions > settings.maxConcurrency

  function pick(t: WorkflowTemplate | null) {
    setTemplate(t)
    setName(t ? freeWorkflowName(t.name, workflows) : '')
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault()
    const workflowName = name.trim()
    if (!workflowName || saving) return
    setSaving(true)
    try {
      if (raise && !(await act(call('saveSettings', { ...settings, maxConcurrency: sessions }).then(() => true)))) return
      const created = template
        ? await act(call('createWorkflowFromTemplate', boardId, template.id, workflowName, updateAgents && harness ? { harness, model: model.trim(), effort } : null))
        : await act(call('createWorkflow', boardId, workflowName, { name: entry.trim() || workflowName }))
      if (created) onClose()
    } finally {
      setSaving(false)
    }
  }

  const choice = (t: WorkflowTemplate | null, label: string, hint: string) => (
    <button key={label} type="button" aria-pressed={template === t} data-workflow-template={t?.id ?? 'blank'} onClick={() => pick(t)}
      className={`rounded-md border px-3 py-2 text-left text-xs ${template === t ? 'border-indigo-500 bg-indigo-50 dark:bg-indigo-950/40' : 'border-neutral-200 hover:bg-neutral-100 dark:border-neutral-800 dark:hover:bg-neutral-900'}`}>
      <div className="text-sm font-medium">{label}</div>
      <div className="mt-0.5 text-neutral-500">{hint}</div>
    </button>
  )

  return (
    <Modal title="Add workflow" onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <div>
          <span className="label">Start from</span>
          <div className="mt-1 grid grid-cols-2 gap-2">
            {choice(null, 'Blank', 'A name and one entry column; add stages yourself.')}
            {WORKFLOW_TEMPLATES.map((t) => choice(t, t.name, t.description))}
          </div>
        </div>
        {template && (
          <p className="text-xs text-neutral-500">
            <b>Stages:</b> {template.stages.map((s) => s.name).join(' → ')}{template.stages.at(-1)?.agent?.onSuccess === 'done' ? ' → Done' : ''}
            <br /><b>Cards:</b> {template.cards}
            {raise && <><br /><b>Needs</b> {sessions} sessions at once; your limit is {settings.maxConcurrency}. Adding it raises the limit for all boards.</>}
          </p>
        )}
        <label className="block"><span className="label">Workflow name</span>
          <input className="input" autoFocus required value={name} onChange={(e) => setName(e.target.value)} placeholder="Quick fix" />
        </label>
        {!template && (
          <label className="block"><span className="label">Entry column name</span>
            <input className="input" value={entry} onChange={(e) => setEntry(e.target.value)} placeholder={name.trim() || 'Same as workflow name'} />
          </label>
        )}
        {template && (
          <fieldset className="space-y-2 rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={updateAgents} onChange={(e) => setUpdateAgents(e.target.checked)} />
              {template.setup ? 'Set up this workflow in the repository: agree the tooling with an agent, then add its guidance to AGENTS.md' : "Add this workflow's guidance to the repository's AGENTS.md"}
            </label>
            {updateAgents && (
              <>
                <p className="text-xs text-neutral-500">
                  {template.setup ? 'The agent first asks you which tools, dependencies and settings to use, builds what you agree, and ' : 'An agent '}adapts the section below to this repository (real commands, paths and conventions) and commits it,
                  as a card {adhoc ? <>that starts in <b>{adhoc.name}</b></> : <>in <b>Backlog</b> (the board has no Ad-hoc column)</>}.
                  {adhoc && <>This workflow&apos;s new cards wait for it and start with the guidance. </>}Review and finish it like any card.
                </p>
                <div className="grid grid-cols-3 gap-2">
                  <label className="block"><span className="label">Agent</span>
                    <select className="input" value={harness} onChange={(e) => { setHarness(e.target.value); setModel(''); setEffort('') }}>
                      {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}{h.loggedIn ? '' : ' (not signed in)'}</option>)}
                    </select>
                  </label>
                  <label className="block"><span className="label">Model</span>
                    <input className="input" list="agents-md-models" placeholder="Harness default" value={model} onChange={(e) => setModel(e.target.value)} />
                    <datalist id="agents-md-models">{picked?.models.map((m) => <option key={m} value={m} />)}</datalist>
                  </label>
                  <EffortSelect harness={picked} model={model.trim()} value={effort} onChange={setEffort} />
                </div>
                <details className="text-xs">
                  <summary className="cursor-pointer text-neutral-500">Preview the AGENTS.md section</summary>
                  <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap rounded bg-neutral-100 p-2 dark:bg-neutral-900">{template.agentsMd}</pre>
                </details>
              </>
            )}
          </fieldset>
        )}
        <div className="flex gap-2">
          <button type="submit" className="btn" disabled={!name.trim() || saving || (Boolean(template) && updateAgents && !harness)}>{saving ? 'Adding…' : raise ? `Raise to ${sessions} and add` : 'Add workflow'}</button>
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
        </div>
      </form>
    </Modal>
  )
}
