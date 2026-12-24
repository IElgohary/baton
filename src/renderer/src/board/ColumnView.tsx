import { triggerSummary } from './trigger-summary'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { useDroppable } from '@dnd-kit/core'
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useState } from 'react'
import type { Column, Task, Workflow } from '../../../shared/board/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, type Act } from '../app/api'
import { AddInline } from '../ui/AddInline'
import { InlineEdit } from '../ui/InlineEdit'
import { TONE } from '../ui/tones'
import { VerificationColumnIndicator } from '../verification/VerificationColumnIndicator'
import { CardView } from './CardView'
import type { Meta } from './board-view'

export function ColumnView({ column, tasks, archived, restoreIndex, harnesses, act, meta, epicFilter, verification, workflows, multi, defaultWorkflowId, entry, workflowName, mobile, collapsed, onToggleCollapsed, onEdit, onOpenTask }: {
  column: Column; tasks: Task[]; archived: Task[]; restoreIndex: number; harnesses: HarnessInfo[]; act: Act; meta: Meta; epicFilter: number | null
  verification: Map<number, TaskVerification>; workflows: Workflow[]; multi: boolean; defaultWorkflowId: number | null; entry: boolean
  workflowName: (id: number | null) => string | null
  mobile: boolean; collapsed: boolean; onToggleCollapsed: () => void; onEdit: () => void; onOpenTask: (id: number) => void
}) {
  const sortable = useSortable({ id: `c${column.id}`, disabled: mobile })
  const [showArchived, setShowArchived] = useState(false)
  const body = useDroppable({ id: `b${column.id}`, disabled: mobile })
  const t = column.trigger
  const script = column.script ?? column.verify
  const style = { transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition, opacity: sortable.isDragging ? 0.4 : 1 }
  const needsYou = tasks.filter((x) => x.attention === 'question').length

  if (collapsed) { // a narrow strip: still a drop target, click to open it again
    return (
      <section ref={sortable.setNodeRef} style={style} className="flex w-10 shrink-0 flex-col rounded-lg bg-neutral-100 dark:bg-neutral-900">
        <div ref={body.setNodeRef} {...sortable.attributes} {...sortable.listeners} onClick={onToggleCollapsed} title={`Expand ${column.name}`}
          className={`flex flex-1 cursor-pointer touch-pan-y select-none flex-col items-center gap-2 rounded-lg py-3 [-webkit-touch-callout:none] hover:bg-neutral-200 dark:hover:bg-neutral-800 ${body.isOver ? 'bg-indigo-50 dark:bg-indigo-950/40' : ''}`}>
          <span className="text-xs text-neutral-500">{tasks.length}</span>
          {needsYou > 0 && <span className={`size-2 rounded-full ${TONE.attention.dot}`} title={`${needsYou} waiting for your answer`} />}
          {script && <VerificationColumnIndicator compact />}
          {entry && <span className="text-[10px] text-indigo-600 dark:text-indigo-400" title="Workflow entry column">▸</span>}
          <span className="text-sm font-semibold [writing-mode:vertical-rl]">{t ? '⚡ ' : ''}{column.name}</span>
        </div>
      </section>
    )
  }

  return (
    <section ref={sortable.setNodeRef} style={style} className="flex w-full min-w-0 flex-col rounded-lg bg-neutral-100 dark:bg-neutral-900 md:w-72 md:shrink-0">
      <div {...(!mobile ? sortable.attributes : {})} {...(!mobile ? sortable.listeners : {})} className={mobile ? "group px-3 pt-3 pb-2" : "group cursor-grab touch-pan-y select-none px-3 pt-3 pb-2 [-webkit-touch-callout:none]"}>
        <div className="flex items-center gap-2">
          <InlineEdit value={column.name} className="text-sm font-semibold" onSave={(v) => act(call('updateColumn', column.id, { name: v }))} />
          <span className="text-xs text-neutral-500">{tasks.length}</span>
          {column.is_done ? <span className={`text-xs ${TONE.success.text}`} title="Done: cards that enter are finished: their work is committed to their branch and the worktree removed">✓</span> : null}
          {entry ? <span className="text-xs text-indigo-600 dark:text-indigo-400" title="Workflow entry column">▸ entry</span> : null}
          {script ? <VerificationColumnIndicator /> : null}
          <div className="flex-1" />
          {column.is_done && tasks.length > 0 ? (
            <button className="text-xs text-neutral-500 md:opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100"
              title="Hide this column's cards. They keep their history and can be restored." onClick={() => act(call('archiveDone', column.id))}>Archive all</button>
          ) : null}
          {multi && !column.shared_role ? (
            <button className="text-neutral-500 md:opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100"
              title="Duplicate column" onClick={() => act(call('duplicateColumn', column.id))}>⧉</button>
          ) : null}
          <button className="hidden text-neutral-500 opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100 md:block" title="Collapse column" onClick={onToggleCollapsed}>‹</button>
          <button className="text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100 max-md:min-h-11 max-md:min-w-11 max-md:text-lg" aria-label="Configure column" title="Configure column" onClick={onEdit}>⚙</button>
        </div>
        {t && (
          <div className="mt-1 truncate text-xs text-neutral-500" title={t.prompt}>
            <span className="text-amber-500">⚡</span> {triggerSummary(t, harnesses)}
          </div>
        )}
        {script && (
          <div className="mt-1 truncate text-xs text-neutral-500" title="Runs the board's trusted scripts, never an agent">
            <span className="text-emerald-600 dark:text-emerald-400">✓</span> scripts
          </div>
        )}
      </div>
      <div ref={body.setNodeRef} className={`flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pt-1 pb-2 ${body.isOver ? 'bg-indigo-50 dark:bg-indigo-950/40' : ''}`}>
        <SortableContext items={tasks.map((x) => `t${x.id}`)} strategy={verticalListSortingStrategy}>
          {tasks.map((x) => <SortableCard key={x.id} mobile={mobile} task={x} meta={meta} verification={verification.get(x.id)} workflowName={workflowName(x.workflow_id ?? null)} act={act} onOpen={() => onOpenTask(x.id)} />)}
        </SortableContext>
        <div className="flex flex-col max-md:order-first">
        {multi && column.shared_role === 'backlog'
          ? <AddTaskWorkflow mobile={mobile} workflows={workflows} defaultWorkflowId={defaultWorkflowId} onAdd={(title, workflowId) => act(call('createTask', column.board_id, title, '', epicFilter, workflowId))} />
          : <AddTask mobile={mobile} onAdd={(title) => act(call('createTask', column.board_id, column.id, title, '', epicFilter))} />}
        </div>
        {mobile && !tasks.length && <p className="py-5 text-center text-sm text-neutral-500">No tasks in this column.</p>}
        {archived.length > 0 && (
          <button className="mt-1 rounded-md px-2 py-1 text-left text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            onClick={() => setShowArchived(!showArchived)}>{showArchived ? '▾' : '▸'} Archived ({archived.length})</button>
        )}
        {showArchived && archived.map((x) => (
          <div key={x.id} className="relative opacity-60 hover:opacity-100" onClick={() => onOpenTask(x.id)}>
            <CardView task={x} meta={meta} verification={verification.get(x.id)} workflowName={workflowName(x.workflow_id ?? null)} act={act} />
            <button className="btn mt-1 w-full px-1.5 py-0 text-xs md:absolute md:right-1.5 md:bottom-1.5 md:mt-0 md:w-auto" title="Put it back in this column"
              onClick={(e) => { e.stopPropagation(); act(call('moveTask', x.id, column.id, restoreIndex)) }}>Restore</button>
          </div>
        ))}
      </div>
    </section>
  )
}

function SortableCard({ task, meta, verification, workflowName, act, mobile, onOpen }: {
  task: Task; meta: Meta; verification?: TaskVerification; workflowName?: string | null; act: Act; mobile: boolean; onOpen: () => void
}) {
  const s = useSortable({ id: `t${task.id}`, disabled: mobile })
  if (mobile) return <div role="button" tabIndex={0} onClick={onOpen} onKeyDown={(e) => {
    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen() }
  }}><CardView task={task} meta={meta} verification={verification} workflowName={workflowName} act={act} /></div>
  return (
    <div ref={s.setNodeRef} {...s.attributes} {...s.listeners} onClick={onOpen}
      className="touch-pan-y select-none [-webkit-touch-callout:none]"
      style={{ transform: CSS.Translate.toString(s.transform), transition: s.transition, opacity: s.isDragging ? 0.4 : 1 }}>
      <CardView task={task} meta={meta} verification={verification} workflowName={workflowName} act={act} />
    </div>
  )
}

function AddTask({ onAdd, mobile }: { onAdd: (title: string) => Promise<unknown>; mobile: boolean }) {
  return <AddInline label="+ Add task" placeholder="Task title" mobile={mobile} onAdd={onAdd} />
}

/** In a multi-workflow board, Backlog creation can pick a lane (and start at its entry column). */
function AddTaskWorkflow({ workflows, defaultWorkflowId, onAdd, mobile }: {
  workflows: Workflow[]; defaultWorkflowId: number | null; onAdd: (title: string, workflowId: number | null) => Promise<unknown>; mobile: boolean
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [workflowId, setWorkflowId] = useState<number | null>(null)
  const [adding, setAdding] = useState(false)
  if (!editing) {
    return <button className="rounded-md px-2 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800" onClick={() => setEditing(true)}>+ Add task</button>
  }
  const submit = async () => {
    const value = title.trim()
    if (!value || adding) return
    setAdding(true)
    const result = await onAdd(value, workflowId)
    setAdding(false)
    if (result === undefined) return
    setTitle('')
    setEditing(false)
  }
  return (
    <div className="flex flex-col gap-1">
      <select className="input" aria-label="Workflow" value={workflowId ?? ''} onChange={(e) => setWorkflowId(e.target.value ? Number(e.target.value) : null)}>
        <option value="">Backlog (choose later)</option>
        {workflows.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
      </select>
      <input autoFocus className="input" placeholder="Task title" value={title} onChange={(e) => setTitle(e.target.value)}
        onBlur={() => { if (!mobile) setEditing(false) }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
          if (e.key === 'Escape') setEditing(false)
        }} />
      {mobile && <div className="flex gap-2"><button className="btn-primary" disabled={!title.trim() || adding} onClick={() => void submit()}>Add</button><button className="btn" disabled={adding} onClick={() => setEditing(false)}>Cancel</button></div>}
    </div>
  )
}
