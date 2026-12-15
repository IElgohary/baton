import { useEffect, useRef, useState } from 'react'
import { isVerifyColumn } from '../../shared/columns'
import type { Breakdown, Column, DraftTask, Epic, HarnessInfo, Workflow } from '../../shared/types'
import { call, onPush, type Act } from './api'
import { AnswerBox } from './AnswerBox'
import { Modal } from './Modal'
import { Transcript } from './Transcript'

interface Props {
  epic: Epic
  /** The board's columns: verify cards need a Verify / Ad-hoc ⚡ column. */
  columns: Column[]
  harnesses: HarnessInfo[]
  act: Act
  onClose: () => void
}

export function EpicDialog({ epic, columns, harnesses, act, onClose }: Props) {
  const [title, setTitle] = useState(epic.title)
  const [description, setDescription] = useState(epic.description)
  const [color, setColor] = useState(epic.color)
  const [harness, setHarness] = useState(harnesses[0]?.id ?? '')
  const [model, setModel] = useState('')
  const [bd, setBd] = useState<Breakdown>({ running: false, events: [], error: null, question: null })
  const [draft, setDraft] = useState<DraftTask[] | null>(epic.draft)
  const [workflows, setWorkflows] = useState<Workflow[]>([])
  const [workflowsLoaded, setWorkflowsLoaded] = useState(false)
  const [approvalError, setApprovalError] = useState('')
  const [verify, setVerify] = useState(true)
  const dirty = title !== epic.title || description !== epic.description || color !== epic.color
  const prevDescription = useRef(epic.description)

  useEffect(() => {
    if (!epic.attention) return
    const markSeen = () => {
      if (typeof document === 'undefined' || document.hasFocus()) act(call('seenEpic', epic.id))
    }
    markSeen()
    window.addEventListener('focus', markSeen)
    return () => window.removeEventListener('focus', markSeen)
  }, [epic.id, epic.attention, act])

  // A brainstorm rewrites the epic description in the main process. Show it, but keep unsaved manual edits made while idle.
  useEffect(() => {
    const prev = prevDescription.current
    prevDescription.current = epic.description
    if (epic.description !== prev) setDescription((cur) => (cur === prev ? epic.description : cur))
  }, [epic.description])

  useEffect(() => {
    const load = () => act(call('getBreakdown', epic.id)).then((b) => b && setBd(b))
    load()
    return onPush((e) => {
      if (e.type === 'changed') { load(); void refreshWorkflows() }
      if (e.type === 'breakdown' && e.epicId === epic.id) setBd((b) => ({ ...b, events: [...b.events, e.event] }))
    })
  }, [epic.id, act])
  const refreshWorkflows = async () => {
    const rows = await act(call('listWorkflows', epic.board_id))
    if (rows) { setWorkflows(rows); setWorkflowsLoaded(true) }
  }
  useEffect(() => { void refreshWorkflows() }, [epic.board_id, act])
  const savedDraft = JSON.stringify(epic.draft)
  useEffect(() => setDraft(JSON.parse(savedDraft)), [savedDraft]) // a finished breakdown delivers a new draft; refetches don't reset edits

  const save = () => act(call('updateEpic', epic.id, { title, description, color }).then(() => true))
  async function saveAndClose() {
    if (await save()) onClose()
  }
  async function breakDown() {
    if (dirty) await save() // the agent reads the saved description
    await act(call('startBreakdown', epic.id, harness, model))
  }
  async function brainstorm() {
    if (dirty) await save() // the agent starts from the saved title and description
    await act(call('startBrainstorm', epic.id, harness, model))
  }
  /** Verify cards wait in an Ad-hoc ⚡ column: offer to add one when the board has none. False = not added. */
  async function ensureVerifyColumn(): Promise<boolean> {
    if (columns.some(isVerifyColumn)) return true
    if (!confirm('Verify cards wait in an Ad-hoc ⚡ column, and this board has none.\n\nCreate one now? It goes at the end of the board and uses the same agent as your other ⚡ columns.')) return false
    return (await act(call('addAdhocColumn', epic.board_id))) !== undefined
  }
  async function addVerify() {
    if (await ensureVerifyColumn()) await act(call('addVerifyTask', epic.id))
  }
  async function approve() {
    if (!draft || hasInvalidWorkflow) return
    if (verify && !(await ensureVerifyColumn())) return
    setApprovalError('')
    const ids = await act(call('approveDraft', epic.id, draft, verify).catch(async (error: Error) => {
      setApprovalError(error.message)
      await refreshWorkflows()
      return undefined
    }))
    if (ids) setDraft(null)
  }
  async function remove() {
    if (!confirm(`Delete epic "${epic.title}"? Its tasks stay on the board.`)) return
    if (await act(call('deleteEpic', epic.id).then(() => true))) onClose()
  }
  const setRow = (i: number, patch: Partial<DraftTask>) => setDraft(draft!.map((t, j) => (j === i ? { ...t, ...patch } : t)))
  const workflowValue = (value: unknown) => value === undefined ? '' : typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : 'invalid'
  const isValidWorkflow = (value: unknown) => {
    if (value === undefined) return true
    if (typeof value !== 'number' || !Number.isSafeInteger(value)) return false
    const workflow = workflows.find((item) => item.id === value)
    const entry = workflow && columns.find((column) => column.id === workflow.entry_column_id)
    return !!workflow && workflow.board_id === epic.board_id && !!entry && entry.board_id === epic.board_id && workflow.column_ids.includes(entry.id)
  }
  const hasInvalidWorkflow = workflowsLoaded && !!draft?.some((t) => t.title.trim() && !isValidWorkflow(t.workflow))
  const approvalDefault = (() => {
    const entry = columns.find((column) => !column.trigger && !column.is_done) ?? columns[0]
    return entry ? `Default: ${entry.name}` : 'Board default'
  })()
  const removeRow = (i: number) => setDraft(draft!.filter((_, j) => j !== i).map((t) => ({
    ...t, blockedBy: t.blockedBy.filter((b) => b !== i).map((b) => (b > i ? b - 1 : b)) // keep indexes pointing at the same tasks
  })))
  useEffect(() => { if (!harness && harnesses[0]) setHarness(harnesses[0].id) }, [harness, harnesses]) // harnesses load async
  const h = harnesses.find((x) => x.id === harness)

  return (
    <Modal wide onClose={onClose} title={<span className="flex items-center gap-2"><span className="h-3 w-3 rounded-full" style={{ background: color }} />Epic: {epic.title}</span>}
      footer={<>
        <button className="btn-danger" onClick={remove}>Delete epic</button>
        <div className="flex-1" />
        <button className="btn" title="A card that runs once every task in this epic is done: builds, tests, and asks you to check"
          onClick={addVerify}>✓ Add verify card</button>
        <button className="btn-primary" disabled={!dirty} onClick={saveAndClose}>Save</button>
      </>}>
      <div className="flex flex-col gap-4">
        <div className="flex gap-3">
          <label className="flex-1">
            <span className="label">Title</span>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            <span className="label">Color</span>
            <input type="color" className="h-8 w-12 cursor-pointer rounded" value={color} onChange={(e) => setColor(e.target.value)} />
          </label>
        </div>
        <label>
          <span className="label">Description</span>
          <textarea className="input h-40" placeholder="What should this epic achieve? Goals, constraints, acceptance criteria…"
            value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>

        <section className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
          <div className="mb-2 text-sm font-semibold">Break down into tasks</div>
          <div className="flex items-end gap-3">
            <label className="flex-1">
              <span className="label">Harness</span>
              <select className="input" value={harness} onChange={(e) => { setHarness(e.target.value); setModel('') }}>
                {harnesses.map((x) => <option key={x.id} value={x.id}>{x.name}{x.path ? '' : ' (not installed)'}</option>)}
              </select>
            </label>
            <label className="flex-1">
              <span className="label">Model</span>
              <input className="input" list="epic-models" placeholder="Harness default" value={model} onChange={(e) => setModel(e.target.value)} />
              <datalist id="epic-models">{h?.models.map((m) => <option key={m} value={m} />)}</datalist>
            </label>
            {bd.running
              ? <button className="btn" onClick={() => act(call('stopBreakdown', epic.id))}>■ Stop</button>
              : <>
                <button className="btn-primary" disabled={!description.trim() || !!bd.question} onClick={breakDown}>✨ Break down</button>
                <button className="btn" disabled={!!bd.question} title="Interview me, then write the epic description" onClick={brainstorm}>💬 Brainstorm</button>
              </>}
          </div>
          <p className="mt-1 text-xs text-neutral-500">Runs a read-only agent session in the repository. Break down proposes tasks for you to review; brainstorm asks you questions and saves the epic description.</p>
          {bd.error && <div className="mt-2 rounded bg-red-50 p-2 text-sm whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{bd.error}</div>}
          {bd.question && (
            <div className="mt-2">
              <AnswerBox question={bd.question} onSend={(text) => act(call('answerBreakdown', epic.id, text).then(() => true))}
                onDiscard={() => act(call('stopBreakdown', epic.id))} />
            </div>
          )}
          {(bd.running || bd.events.length > 0) && (
            <details open={bd.running || !!bd.question} className="mt-2 overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
              <summary className="cursor-pointer px-3 py-1.5 text-xs">Session {bd.running ? '● live' : ''}</summary>
              <Transcript events={bd.events} live={bd.running} />
            </details>
          )}
        </section>

        {draft && (
          <section className="rounded-md border border-indigo-300 p-3 dark:border-indigo-800">
            <div className="mb-2 flex items-center">
              <span className="flex-1 text-sm font-semibold">Proposed tasks ({draft.length})</span>
              <button className="btn mr-2" onClick={() => setDraft([...draft, { title: '', description: '', blockedBy: [] }])}>+ Add</button>
              <button className="btn mr-2" onClick={() => act(call('discardDraft', epic.id)).then(() => setDraft(null))}>Discard</button>
              <label className="mr-3 flex items-center gap-1 text-xs" title="Adds a card that runs once every task is done: builds, tests, and asks you to check">
                <input type="checkbox" checked={verify} onChange={(e) => setVerify(e.target.checked)} /> + verify card
              </label>
              <button className="btn-primary" disabled={hasInvalidWorkflow} onClick={approve}>Create {draft.filter((t) => t.title.trim()).length} tasks</button>
            </div>
            {approvalError && <div role="alert" className="mb-2 rounded bg-red-50 p-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">{approvalError}. Correct or reset the affected workflow choice, then retry.</div>}
            <ol className="flex flex-col gap-2">
              {draft.map((t, i) => (
                <li key={i} className="rounded-md border border-neutral-200 p-2 dark:border-neutral-800">
                  <div className="flex items-center gap-2">
                    <span className="w-6 text-right text-xs text-neutral-500">{i + 1}.</span>
                    <input className="input" value={t.title} placeholder="Task title" onChange={(e) => setRow(i, { title: e.target.value })} />
                    <button className="text-neutral-500 hover:text-red-600" title="Remove" onClick={() => removeRow(i)}>✕</button>
                  </div>
                  <textarea className="input mt-1 h-16 text-xs" value={t.description} placeholder="Description"
                    onChange={(e) => setRow(i, { description: e.target.value })} />
                  <label className="mt-1 flex items-center gap-2 text-xs text-neutral-500">
                    Workflow
                    <select className="input max-w-xs" value={workflowValue(t.workflow)} onChange={(e) => {
                      const value = e.target.value
                      setRow(i, { workflow: value === '' ? undefined : value === 'invalid' ? t.workflow : Number(value) })
                    }}>
                      <option value="">Inherit approval default ({approvalDefault})</option>
                      {t.workflow !== undefined && workflowValue(t.workflow) === 'invalid' && (
                        <option value="invalid">{typeof t.workflow === 'string' ? `Unresolved: ${t.workflow}` : 'Invalid workflow choice — select or clear'}</option>
                      )}
                      {typeof t.workflow === 'number' && !workflows.some((workflow) => workflow.id === t.workflow) && (
                        <option value={String(t.workflow)}>Unavailable workflow #{t.workflow}</option>
                      )}
                      {workflows.filter((workflow) => workflow.board_id === epic.board_id && columns.some((column) => column.id === workflow.entry_column_id && column.board_id === epic.board_id && workflow.column_ids.includes(column.id))).map((workflow) => <option key={workflow.id} value={String(workflow.id)}>{workflow.name} → {columns.find((column) => column.id === workflow.entry_column_id)?.name}</option>)}
                    </select>
                  </label>
                  {t.title.trim() && t.workflow !== undefined && workflowsLoaded && !isValidWorkflow(t.workflow) && <div role="alert" className="ml-8 text-xs text-red-600">This workflow is unavailable or has an invalid entry column. Choose a valid workflow or reset to the approval default.</div>}
                  {i > 0 && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                      Blocked by:
                      {draft.slice(0, i).map((b, j) => (
                        <label key={j} className="flex items-center gap-1">
                          <input type="checkbox" checked={t.blockedBy.includes(j)}
                            onChange={(e) => setRow(i, { blockedBy: e.target.checked ? [...t.blockedBy, j] : t.blockedBy.filter((x) => x !== j) })} />
                          {j + 1}. {b.title.slice(0, 30) || '…'}
                        </label>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
    </Modal>
  )
}
