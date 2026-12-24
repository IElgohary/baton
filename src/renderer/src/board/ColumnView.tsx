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

export function ColumnView({ column, tasks, archived, restoreIndex, act, meta, epicFilter, verification, workflows, multi, defaultWorkflowId, entry, workflowName, collapsed, onToggleCollapsed, onEdit, onOpenTask }: {
  column: Column; tasks: Task[]; archived: Task[]; restoreIndex: number; act: Act; meta: Meta; epicFilter: number | null
  verification: Map<number, TaskVerification>; workflows: Workflow[]; multi: boolean; defaultWorkflowId: number | null; entry: boolean
  workflowName: (id: number | null) => string | null
  collapsed: boolean; onToggleCollapsed: () => void; onEdit: () => void; onOpenTask: (id: number) => void
}) {
  const sortable = useSortable({ id: `c${column.id}` })
  const [showArchived, setShowArchived] = useState(false)
  const body = useDroppable({ id: `b${column.id}` })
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
    <section ref={sortable.setNodeRef} style={style} className="flex w-72 shrink-0 flex-col rounded-lg bg-neutral-100 dark:bg-neutral-900">
      <div {...sortable.attributes} {...sortable.listeners} className="group cursor-grab touch-pan-y select-none px-3 pt-3 pb-2 [-webkit-touch-callout:none]">
        <div className="flex items-center gap-2">
          <InlineEdit value={column.name} className="text-sm font-semibold" onSave={(v) => act(call('updateColumn', column.id, { name: v }))} />
          <span className="text-xs text-neutral-500">{tasks.length}</span>
          {column.is_done ? <span className={`text-xs ${TONE.success.text}`} title="Done: cards that enter are finished (per the board's finish mode) and their worktrees removed">✓</span> : null}
          {entry ? <span className="text-xs text-indigo-600 dark:text-indigo-400" title="Workflow entry column">▸ entry</span> : null}
          {script ? <VerificationColumnIndicator /> : null}
          <div className="flex-1" />
          {column.is_done && tasks.length > 0 ? (
            <button className="text-xs text-neutral-500 opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100"
              title="Hide this column's cards. They keep their history and can be restored." onClick={() => act(call('archiveDone', column.id))}>Archive all</button>
          ) : null}
          {multi && !column.shared_role ? (
            <button className="text-neutral-500 opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100"
              title="Duplicate column" onClick={() => act(call('duplicateColumn', column.id))}>⧉</button>
          ) : null}
          <button className="text-neutral-500 opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100" title="Collapse column" onClick={onToggleCollapsed}>‹</button>
          <button className="text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100" title="Configure column" onClick={onEdit}>⚙</button>
        </div>
        {t && (
          <div className="mt-1 truncate text-xs text-neutral-500" title={t.prompt}>
            <span className="text-amber-500">⚡</span> {t.harness} · {t.model || 'default model'} · {t.permission === 'read' ? 'read-only' : 'full-auto'}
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
          {tasks.map((x) => <SortableCard key={x.id} task={x} meta={meta} verification={verification.get(x.id)} workflowName={workflowName(x.workflow_id ?? null)} act={act} onOpen={() => onOpenTask(x.id)} />)}
        </SortableContext>
        {multi && column.shared_role === 'backlog'
          ? <AddTaskWorkflow workflows={workflows} defaultWorkflowId={defaultWorkflowId} onAdd={(title, workflowId) => act(call('createTask', column.board_id, title, '', epicFilter, workflowId))} />
          : <AddTask onAdd={(title) => act(call('createTask', column.board_id, column.id, title, '', epicFilter))} />}
        {archived.length > 0 && (
          <button className="mt-1 rounded-md px-2 py-1 text-left text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            onClick={() => setShowArchived(!showArchived)}>{showArchived ? '▾' : '▸'} Archived ({archived.length})</button>
        )}
        {showArchived && archived.map((x) => (
          <div key={x.id} className="relative opacity-60 hover:opacity-100" onClick={() => onOpenTask(x.id)}>
            <CardView task={x} meta={meta} verification={verification.get(x.id)} workflowName={workflowName(x.workflow_id ?? null)} act={act} />
            <button className="btn absolute right-1.5 bottom-1.5 px-1.5 py-0 text-xs" title="Put it back in this column"
              onClick={(e) => { e.stopPropagation(); act(call('moveTask', x.id, column.id, restoreIndex)) }}>Restore</button>
          </div>
        ))}
      </div>
    </section>
  )
}

function SortableCard({ task, meta, verification, workflowName, act, onOpen }: {
  task: Task; meta: Meta; verification?: TaskVerification; workflowName?: string | null; act: Act; onOpen: () => void
}) {
  const s = useSortable({ id: `t${task.id}` })
  return (
    <div ref={s.setNodeRef} {...s.attributes} {...s.listeners} onClick={onOpen}
      className="touch-pan-y select-none [-webkit-touch-callout:none]"
      style={{ transform: CSS.Translate.toString(s.transform), transition: s.transition, opacity: s.isDragging ? 0.4 : 1 }}>
      <CardView task={task} meta={meta} verification={verification} workflowName={workflowName} act={act} />
    </div>
  )
}

function AddTask({ onAdd }: { onAdd: (title: string) => void }) {
  return <AddInline label="+ Add task" placeholder="Task title" onAdd={onAdd} />
}

/** In a multi-workflow board, Backlog creation can pick a lane (and start at its entry column). */
function AddTaskWorkflow({ workflows, defaultWorkflowId, onAdd }: {
  workflows: Workflow[]; defaultWorkflowId: number | null; onAdd: (title: string, workflowId: number | null) => void
}) {
  const [editing, setEditing] = useState(false)
  const [title, setTitle] = useState('')
  const [workflowId, setWorkflowId] = useState<number | null>(null)
  if (!editing) {
    return <button className="rounded-md px-2 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800" onClick={() => setEditing(true)}>+ Add task</button>
  }
  const submit = () => {
    const value = title.trim()
    if (!value) return
    onAdd(value, workflowId)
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
        onBlur={() => setEditing(false)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') submit()
          if (e.key === 'Escape') setEditing(false)
        }} />
    </div>
  )
}
