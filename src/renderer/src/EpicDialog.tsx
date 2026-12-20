import { useEffect, useRef, useState } from 'react'
import type { Attachment, Breakdown, Column, DraftTask, Epic, HarnessInfo, Task, Workflow } from '../../shared/types'
import { defaultWorkflow, orderedWorkflows } from '../../shared/workflows'
import { call, onPush, type Act } from './api'
import { AnswerBox } from './AnswerBox'
import { AttachmentList, pastedFiles, uploadFiles, useFileDrop } from './Attachments'
import { Modal } from './Modal'
import { Transcript } from './Transcript'

interface Props {
  epic: Epic
  columns: Column[]
  tasks?: Task[]
  /** The board's workflows: a breakdown can be created in a chosen lane. */
  workflows?: Workflow[]
  harnesses: HarnessInfo[]
  act: Act
  onOpenTask?: (id: number) => void
  onClose: () => void
}

export function EpicDialog({ epic, columns, tasks = [], workflows = [], harnesses, act, onOpenTask, onClose }: Props) {
  const [title, setTitle] = useState(epic.title)
  const [description, setDescription] = useState(epic.description)
  const [color, setColor] = useState(epic.color)
  const [harness, setHarness] = useState(harnesses[0]?.id ?? '')
  const [model, setModel] = useState('')
  const [bd, setBd] = useState<Breakdown>({ running: false, events: [], error: null, question: null })
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [draft, setDraft] = useState<DraftTask[] | null>(epic.draft)
  const [creatingContextTask, setCreatingContextTask] = useState(false)
  const [contextTaskError, setContextTaskError] = useState<string | null>(null)
  const [chatMessage, setChatMessage] = useState('')
  const [sendingChat, setSendingChat] = useState(false)
  const [workflowId, setWorkflowId] = useState<number | null>(() => workflows.length > 1 ? defaultWorkflow(workflows, columns)?.id ?? null : null)
  useEffect(() => {
    if (workflowId === null && workflows.length > 1) setWorkflowId(defaultWorkflow(workflows, columns)?.id ?? null)
  }, [workflowId, workflows, columns])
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
    const load = () => {
      act(call('getBreakdown', epic.id)).then((b) => b && setBd(b))
      act(call('listEpicAttachments', epic.id)).then((a) => a && setAttachments(a))
    }
    load()
    return onPush((e) => {
      if (e.type === 'changed') load()
      if (e.type === 'breakdown' && e.epicId === epic.id) setBd((b) => ({ ...b, events: [...b.events, e.event] }))
    })
  }, [epic.id, act])

  const uploadEpicFiles = async (files: File[]) => {
    const added = await uploadFiles(act, files, (f) => call('addEpicAttachment', epic.id, f))
    if (added.length) setAttachments((cur) => [...cur, ...added])
  }
  const pickEpicFiles = async () => {
    const added = await act(call('pickEpicAttachments', epic.id))
    if (added?.length) setAttachments((cur) => [...cur, ...added])
  }
  const removeEpicAttachment = async (id: number) => {
    const ok = await act(call('deleteAttachment', id).then(() => true))
    if (ok) setAttachments((cur) => cur.filter((x) => x.id !== id))
  }
  const epicDrop = useFileDrop(uploadEpicFiles)
  const savedDraft = JSON.stringify(epic.draft)
  const prevSavedDraft = useRef(savedDraft)
  const proposedRef = useRef<HTMLElement>(null)
  const pendingReveal = useRef(false)
  useEffect(() => {
    const next: DraftTask[] | null = JSON.parse(savedDraft)
    setDraft(next) // a finished breakdown delivers a new draft; refetches don't reset edits
    if (savedDraft !== prevSavedDraft.current && next !== null) pendingReveal.current = true
    prevSavedDraft.current = savedDraft
  }, [savedDraft])
  useEffect(() => {
    if (!pendingReveal.current || bd.running || !draft) return
    pendingReveal.current = false
    proposedRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [bd.running, draft])

  const save = () => act(call('updateEpic', epic.id, { title, description, color }).then(() => true))
  async function saveAndClose() {
    if (await save()) onClose()
  }
  async function createContextTask() {
    setCreatingContextTask(true)
    setContextTaskError(null)
    try {
      if (dirty && !(await save())) return
      const id = await call('createEpicContextTask', epic.id)
      onClose()
      onOpenTask?.(id)
    } catch (error) {
      setContextTaskError(error instanceof Error ? error.message : String(error))
    } finally {
      setCreatingContextTask(false)
    }
  }
  async function breakDown() {
    if (dirty) await save() // the agent reads the saved description
    await act(call('startBreakdown', epic.id, harness, model))
  }
  async function sendChat() {
    const message = chatMessage.trim()
    if (!message || sendingChat) return
    setSendingChat(true)
    try {
      if (dirty && !(await save())) return
      if (await act(call('sendEpicChat', epic.id, harness, model, message).then(() => true))) setChatMessage('')
    } finally {
      setSendingChat(false)
    }
  }
  async function approve(start: boolean) {
    const ids = await act(call('approveDraft', epic.id, draft!, start, workflowId))
    if (ids) setDraft(null)
  }
  async function remove() {
    if (!confirm(`Delete epic "${epic.title}"? Its tasks stay on the board.`)) return
    if (await act(call('deleteEpic', epic.id).then(() => true))) onClose()
  }
  const setRow = (i: number, patch: Partial<DraftTask>) => setDraft(draft!.map((t, j) => (j === i ? { ...t, ...patch } : t)))
  const newTasks = draft?.filter((t) => t.title.trim()).length ?? 0
  const validWorkflow = (t: DraftTask) => t.workflow === undefined || workflows.some((w) => w.id === t.workflow)
  const invalidWorkflow = !!draft?.some((t) => t.title.trim() && !validWorkflow(t))
  const epicCards = tasks.filter((card) => card.epic_id === epic.id).sort((a, b) => a.number - b.number)
  const combined = epicCards.filter((card) => card.uses_epic_context && !card.archived_at && !columns.find((c) => c.id === card.column_id)?.is_done).at(-1)
  const unfinished = epicCards.filter((card) => card.finish_error)
  const cardNumbers = new Set(epicCards.map((card) => card.number))
  const invalidBlockers = !!draft?.some((t) => t.title.trim() && t.blockedByCards?.some((number) => !cardNumbers.has(number)))
  const columnName = (id: number) => columns.find((c) => c.id === id)?.name ?? '?'
  const removeRow = (i: number) => setDraft(draft!.filter((_, j) => j !== i).map((t) => ({
    ...t, blockedBy: t.blockedBy.filter((b) => b !== i).map((b) => (b > i ? b - 1 : b)) // keep indexes pointing at the same tasks
  })))
  useEffect(() => { if (!harness && harnesses[0]) setHarness(harnesses[0].id) }, [harness, harnesses]) // harnesses load async
  const h = harnesses.find((x) => x.id === harness)

  return (
    <Modal wide onClose={onClose} title={<span className="flex items-center gap-2"><span className="h-3 w-3 rounded-full" style={{ background: color }} />Epic: {epic.title}</span>}
      footer={<div className="flex min-w-0 flex-1 flex-col gap-2">
        {contextTaskError && (
          <div role="alert" className="max-h-24 overflow-y-auto break-words text-sm text-red-700 dark:text-red-300">
            {contextTaskError}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn-danger" onClick={remove}>Delete epic</button>
          <div className="flex-1" />
          {combined && onOpenTask
            ? <button className="btn" onClick={() => { onClose(); onOpenTask(combined.id) }}
                title="The card that combines the epic branches and resolves merge conflicts">Open combined card</button>
            : <button className="btn" disabled={creatingContextTask || !epicCards.length} onClick={() => void createContextTask()}
                title="Queue a card that combines the epic branches and resolves merge conflicts">
                {creatingContextTask ? 'Creating combined card…' : 'Create combined card'}
              </button>}
          <button className="btn-primary" disabled={!dirty} onClick={saveAndClose}>Save</button>
        </div>
      </div>}>
      <div className="flex flex-col gap-4">
        {unfinished.length > 0 && (
          <div role="status" className="flex flex-wrap items-center gap-2 rounded bg-red-50 p-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
            <span>{unfinished.length === 1 ? "1 card couldn't finish:" : `${unfinished.length} cards couldn't finish:`}</span>
            {unfinished.map((card) => (
              <button key={card.id} type="button" className="underline" title={card.finish_error ?? undefined}
                onClick={() => { onClose(); onOpenTask?.(card.id) }}>#{card.number} {card.title}</button>
            ))}
          </div>
        )}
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
        <div {...epicDrop.dropProps}
          className={`flex flex-col gap-2 rounded-md transition-colors ${epicDrop.dragging ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30' : ''}`}>
          <label>
            <span className="label">Description</span>
            <textarea className="input h-40 overflow-y-hidden focus:overflow-y-auto" placeholder="What should this epic achieve? Goals, constraints, acceptance criteria…"
              value={description} onChange={(e) => setDescription(e.target.value)}
              onPaste={(e) => { const files = pastedFiles(e); if (files) void uploadEpicFiles(files) }} />
          </label>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="label mb-0">Attachments {attachments.length > 0 ? `(${attachments.length})` : ''}</span>
              <button type="button" className="btn px-2 py-0.5 text-xs" onClick={() => void pickEpicFiles()}>📎 Attach photo or doc</button>
            </div>
            {attachments.length > 0
              ? <AttachmentList attachments={attachments} onRemove={(id) => void removeEpicAttachment(id)} act={act} />
              : <p className="text-xs text-neutral-400">Drop files here or paste screenshots into Description.</p>}
          </div>
        </div>

        {epic.worktree_path && (
          <section className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
            <div className="mb-2 text-sm font-semibold">Combined worktree</div>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <code className="min-w-0 flex-1 truncate text-xs text-neutral-500" title={epic.worktree_path}>{epic.worktree_path}</code>
              <button className="btn" onClick={() => act(call('openEpicWorktree', epic.id))}>Open worktree</button>
              <button className="btn" onClick={() => navigator.clipboard.writeText(epic.worktree_path!)}>Copy path</button>
              <button className="btn" onClick={() => {
                if (confirm('Remove the combined worktree? The task branches are kept.')) act(call('removeEpicWorktree', epic.id))
              }}>Remove worktree</button>
            </div>
            <p className="mt-1 text-xs text-neutral-500">All finished task branches merged into one folder. Made by an older version, which left out branches that conflicted: use the combined card instead.</p>
          </section>
        )}

        <section className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
          <h2 className="mb-2 text-sm font-semibold">Epic chat</h2>
          <div className="flex flex-wrap items-end gap-3">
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
              : <button className="btn" disabled={!description.trim() || !!bd.question || sendingChat} onClick={breakDown}>Break down</button>}
          </div>
          {bd.error && <div className="mt-2 rounded bg-red-50 p-2 text-sm whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{bd.error}</div>}
          {bd.question && (
            <div className="mt-2">
              <AnswerBox question={bd.question} target={{ kind: 'epic', id: epic.id }} act={act}
                onSend={(text, attachmentIds) => act(call('answerBreakdown', epic.id, text, attachmentIds).then(() => true))}
                onDiscard={() => act(call('stopBreakdown', epic.id))} />
            </div>
          )}
          {(bd.running || bd.events.length > 0) && (
            <details open={bd.mode === 'chat' || bd.running || !!bd.question} className="mt-2 overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
              <summary className="cursor-pointer px-3 py-1.5 text-xs">Session {bd.running ? '● live' : ''}</summary>
              <Transcript events={bd.events} live={bd.running} />
            </details>
          )}
          {!bd.question && (
            <form className="mt-2 flex flex-col items-end gap-2" onSubmit={(e) => { e.preventDefault(); void sendChat() }}>
              <textarea className="input" aria-label="Message to the epic agent" value={chatMessage}
                onChange={(e) => setChatMessage(e.target.value)} placeholder="Ask about the epic, update its description, or propose tickets…" />
              <button className="btn-primary" disabled={!chatMessage.trim() || !harness || bd.running || sendingChat}>
                {sendingChat ? 'Sending…' : bd.mode === 'chat' ? 'Send' : 'Start epic chat'}
              </button>
            </form>
          )}
        </section>

        {draft && (
          <section ref={proposedRef} data-proposed-tasks className="rounded-md border border-indigo-300 p-3 dark:border-indigo-800">
            <div className="mb-2 flex flex-wrap items-center gap-y-2">
              <span className="w-full flex-1 text-sm font-semibold max-md:basis-full">Proposed tasks ({draft.length})</span>
              <button className="btn mr-2" onClick={() => setDraft([...draft, { title: '', description: '', blockedBy: [] }])}>+ Add</button>
              <button className="btn mr-2" onClick={() => act(call('discardDraft', epic.id)).then(() => setDraft(null))}>Discard</button>
              {workflows.length > 1 && (
                <label className="mr-3 flex items-center gap-1 text-xs" title="Which workflow the approved tasks enter, unless a task has its own">
                  Workflow
                  <select className="input" aria-label="Workflow" value={workflowId ?? ''} onChange={(e) => setWorkflowId(e.target.value ? Number(e.target.value) : null)}>
                    {orderedWorkflows(workflows, columns).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                </label>
              )}
              <button className="btn-primary" disabled={invalidWorkflow || invalidBlockers} onClick={() => approve(true)}>Create &amp; start {newTasks} {newTasks === 1 ? 'task' : 'tasks'}</button>
              <button className="btn" disabled={invalidWorkflow || invalidBlockers} title="Nothing starts until you move the cards"
                onClick={() => approve(false)}>Create in Backlog</button>
            </div>
            <ol className="flex flex-col gap-2">
              {draft.map((t, i) => (
                <li key={i} className="rounded-md border border-neutral-200 p-2 dark:border-neutral-800">
                  <div className="flex items-center gap-2">
                    <span className="w-6 text-right text-xs text-neutral-500">{i + 1}.</span>
                    <input className="input" value={t.title} placeholder="Task title" onChange={(e) => setRow(i, { title: e.target.value })} />
                    <button className="text-neutral-500 hover:text-red-600" title="Remove" onClick={() => removeRow(i)}>✕</button>
                  </div>
                  <DraftTaskDescription value={t.description} onChange={(description) => setRow(i, { description })} />
                  {(workflows.length > 1 || t.workflow !== undefined) && (
                    <label className="mt-1 flex items-center gap-2 text-xs text-neutral-500">
                      Workflow
                      <select className="input w-auto" aria-label={`Task ${i + 1} workflow`} value={t.workflow ?? ''}
                        onChange={(e) => setRow(i, { workflow: e.target.value ? Number(e.target.value) : undefined })}>
                        <option value="">Same as above{workflowId !== null ? ` (${workflows.find((w) => w.id === workflowId)?.name ?? '?'})` : ''}</option>
                        {!validWorkflow(t) && <option value={t.workflow}>Unavailable: {t.workflow}</option>}
                        {orderedWorkflows(workflows, columns).map((w) => <option key={w.id} value={w.id}>{w.name} → {columnName(w.entry_column_id)}</option>)}
                      </select>
                      {!validWorkflow(t) && <span role="alert" className="text-red-600 dark:text-red-400">This board doesn't have this workflow. Choose another.</span>}
                    </label>
                  )}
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
                  {(epicCards.length > 0 || !!t.blockedByCards?.length) && (
                    <details className="mt-1 text-xs text-neutral-500" open={t.blockedByCards?.length ? true : undefined}>
                      <summary className="cursor-pointer">Existing blockers ({t.blockedByCards?.length ?? 0})</summary>
                      <div className="mt-1 flex flex-wrap gap-2">
                        {[...cardNumbers, ...(t.blockedByCards ?? []).filter((number) => !cardNumbers.has(number))].map((number) => {
                          const card = epicCards.find((candidate) => candidate.number === number)
                          const selected = t.blockedByCards ?? []
                          return (
                            <label key={number} className="flex items-center gap-1">
                              <input type="checkbox" checked={selected.includes(number)} onChange={(e) => setRow(i, {
                                blockedByCards: e.target.checked ? [...selected, number] : selected.filter((n) => n !== number)
                              })} />
                              #{number} {card?.title ?? 'Unavailable'}
                            </label>
                          )
                        })}
                      </div>
                    </details>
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

/** Auto-sized task description so proposed-task textareas never capture wheel/touch scroll inside the modal. */
function DraftTaskDescription({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return
    el.style.height = 'auto'
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
  }, [value])
  return (
    <textarea
      ref={ref}
      rows={3}
      className="input mt-1 field-sizing-content min-h-16 resize-none overflow-hidden text-xs"
      value={value}
      placeholder="Description"
      onChange={(e) => onChange(e.target.value)}
    />
  )
}
