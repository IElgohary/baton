import {
  closestCenter, DndContext, DragOverlay, PointerSensor, pointerWithin, useDroppable, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent
} from '@dnd-kit/core'
import { arrayMove, horizontalListSortingStrategy, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useEffect, useState, type ReactNode } from 'react'
import type { BoardData, Column, Epic, EpicStatus, FinishMode, HarnessInfo, Task } from '../../shared/types'
import { deriveEpicStatuses } from '../../shared/epicStatus'
import { call, type Act } from './api'
import { ColumnDialog } from './ColumnDialog'
import { Modal } from './Modal'
import { ReviewGuideViewer } from './ReviewGuideViewer'
import { ATTENTION, TONE } from './status'
import { Pill, StatusBadge } from './StatusBadge'
import { TaskDialog } from './TaskDialog'

// dnd ids: c<id> = column (sortable), b<id> = column body (drop target), t<id> = task
const num = (dndId: unknown) => Number(String(dndId).slice(1))
const kind = (dndId: unknown) => String(dndId)[0]

/** Tasks only collide with tasks/column bodies; columns only with columns. */
const collision: CollisionDetection = (args) => {
  const dragsColumn = kind(args.active.id) === 'c'
  const scoped = { ...args, droppableContainers: args.droppableContainers.filter((c) => (kind(c.id) === 'c') === dragsColumn) }
  if (dragsColumn) return closestCenter(scoped)
  const hits = pointerWithin(scoped)
  const taskHits = hits.filter((h) => kind(h.id) === 't')
  return taskHits.length ? taskHits : hits.length ? hits : closestCenter(scoped)
}

/** A column's cards in order. Archived cards are hidden and not part of the ordering (same as the main process). */
const tasksIn = (tasks: Task[], columnId: number) =>
  tasks.filter((t) => t.column_id === columnId && !t.archived_at).sort((a, b) => a.position - b.position)
const archivedIn = (tasks: Task[], columnId: number) =>
  tasks.filter((t) => t.column_id === columnId && t.archived_at).sort((a, b) => b.archived_at!.localeCompare(a.archived_at!) || b.id - a.id)

/** Columns the user folded into a narrow strip, remembered per column in this browser. */
const COLLAPSED = 'collapsedColumns'
export function loadCollapsed(): number[] {
  try {
    const v = JSON.parse(localStorage.getItem(COLLAPSED) ?? '[]')
    return Array.isArray(v) ? v.filter(Number.isInteger) : []
  } catch { return [] }
}
const saveCollapsed = (ids: number[]) => { try { localStorage.setItem(COLLAPSED, JSON.stringify(ids)) } catch { /* ignore */ } }

/** Same reordering the main process does, applied locally so the drop doesn't flicker. */
export function moveLocal(tasks: Task[], id: number, columnId: number, index: number): Task[] {
  const moved = tasks.find((t) => t.id === id)!
  const target = tasksIn(tasks, columnId).filter((t) => t.id !== id)
  target.splice(index, 0, { ...moved, column_id: columnId })
  const source = moved.column_id === columnId ? [] : tasksIn(tasks, moved.column_id).filter((t) => t.id !== id)
  const updated = new Map([...target.map((t, i) => ({ ...t, position: i })), ...source.map((t, i) => ({ ...t, position: i }))]
    .map((t) => [t.id, t]))
  return tasks.map((t) => updated.get(t.id) ?? t)
}

/** Filter board tasks for display: selected epic shows all its tasks; All tasks keeps unassigned tasks and filters assigned tasks by enabled epic statuses. */
export function visibleTasks(
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>,
  epicFilter: number | null,
  enabledStatuses: readonly EpicStatus[],
): Task[] {
  if (epicFilter !== null) return data.tasks.filter((t) => t.epic_id === epicFilter)
  const statusMap = deriveEpicStatuses(data)
  const enabled = new Set(enabledStatuses)
  return data.tasks.filter((t) => t.epic_id === null || enabled.has(statusMap.get(t.epic_id)!))
}

interface Props {
  data: BoardData
  setData: (d: BoardData) => void
  harnesses: HarnessInfo[]
  act: Act
  /** Show only this epic's tasks (new tasks join it). */
  epicFilter: number | null
  enabledStatuses: readonly EpicStatus[]
  initialOpenTask?: number | null
  onInitialOpenTaskHandled?: () => void
}

/** Per-card extras: its epic. */
export type Meta = Map<number, { epic?: Epic }>

export function Board({ data, setData, harnesses, act, epicFilter, enabledStatuses, initialOpenTask, onInitialOpenTaskHandled }: Props) {
  const { board, columns, tasks } = data
  const meta: Meta = new Map(tasks.map((t) => [t.id, { epic: data.epics.find((e) => e.id === t.epic_id) }]))
  const visible = visibleTasks(data, epicFilter, enabledStatuses)
  const [dragging, setDragging] = useState<string | null>(null)
  const [editColumn, setEditColumn] = useState<Column | null>(null)
  const [openTask, setOpenTask] = useState<number | null>(null)
  const [collapsed, setCollapsed] = useState<number[]>(loadCollapsed)
  const toggleCollapsed = (id: number) => setCollapsed((c) => {
    const next = c.includes(id) ? c.filter((x) => x !== id) : [...c, id]
    saveCollapsed(next)
    return next
  })
  const [reviewGuide, setReviewGuide] = useState<{ taskId: number; artifactName?: string; fromTaskDialog: boolean } | null>(null)

  useEffect(() => {
    if (initialOpenTask != null) {
      setOpenTask(initialOpenTask)
      onInitialOpenTaskHandled?.()
    }
  }, [initialOpenTask, onInitialOpenTaskHandled])
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }))

  function onDragEnd({ active, over }: DragEndEvent) {
    setDragging(null)
    if (!over) return
    if (kind(active.id) === 'c') {
      const from = columns.findIndex((c) => c.id === num(active.id))
      const to = columns.findIndex((c) => c.id === num(over.id))
      if (from < 0 || to < 0 || from === to) return
      setData({ ...data, columns: arrayMove(columns, from, to) })
      act(call('moveColumn', num(active.id), to))
      return
    }
    const id = num(active.id)
    const task = tasks.find((t) => t.id === id)
    if (!task) return
    let columnId: number, index: number
    if (kind(over.id) === 't') {
      const overTask = tasks.find((t) => t.id === num(over.id))
      if (!overTask) return
      columnId = overTask.column_id
      index = tasksIn(tasks, columnId).findIndex((t) => t.id === overTask.id)
    } else {
      columnId = num(over.id)
      index = tasksIn(tasks, columnId).filter((t) => t.id !== id).length
    }
    if (columnId === task.column_id && index === task.position) return
    setData({ ...data, tasks: moveLocal(tasks, id, columnId, index) })
    act(call('moveTask', id, columnId, index))
  }

  const draggedTask = dragging && kind(dragging) === 't' ? tasks.find((t) => t.id === num(dragging)) : null
  const draggedColumn = dragging && kind(dragging) === 'c' ? columns.find((c) => c.id === num(dragging)) : null
  const task = openTask ? tasks.find((t) => t.id === openTask) : null
  const guideTask = reviewGuide ? tasks.find((t) => t.id === reviewGuide.taskId) : null

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BoardHeader data={data} act={act} />
      <div className="flex min-h-0 flex-1">
      <DndContext sensors={sensors} collisionDetection={collision}
        onDragStart={(e) => setDragging(String(e.active.id))} onDragCancel={() => setDragging(null)} onDragEnd={onDragEnd}>
        <div className="flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-4">
          <SortableContext items={columns.map((c) => `c${c.id}`)} strategy={horizontalListSortingStrategy}>
            {columns.map((c) => (
              <ColumnView key={c.id} column={c} tasks={tasksIn(visible, c.id)} archived={archivedIn(visible, c.id)} restoreIndex={tasksIn(tasks, c.id).length} act={act} meta={meta} epicFilter={epicFilter}
                collapsed={collapsed.includes(c.id)} onToggleCollapsed={() => toggleCollapsed(c.id)}
                onEdit={() => setEditColumn(c)} onOpenTask={setOpenTask} />
            ))}
          </SortableContext>
          <AddColumn onAdd={(name) => act(call('addColumn', board.id, name))} />
        </div>
        <DragOverlay>
          {draggedTask && <CardView task={draggedTask} meta={meta} />}
          {draggedColumn && <div className="rounded-lg bg-white p-3 text-sm font-semibold shadow-lg dark:bg-neutral-800">{draggedColumn.name}</div>}
        </DragOverlay>
      </DndContext>
      {task && (
        <TaskDialog
          key={task.id}
          task={task}
          board={board}
          tasks={tasks}
          columns={columns}
          epics={data.epics}
          harnesses={harnesses}
          act={act}
          onOpenReviewGuide={(artifactName) => {
            setOpenTask(null)
            setReviewGuide({ taskId: task.id, artifactName, fromTaskDialog: true })
          }}
          onClose={() => setOpenTask(null)}
        />
      )}
      </div>
      {editColumn && (
        <ColumnDialog column={editColumn} columns={columns} harnesses={harnesses} act={act} onClose={() => setEditColumn(null)} />
      )}
      {reviewGuide && guideTask && (
        <ReviewGuideViewer
          task={guideTask}
          board={board}
          columns={columns}
          act={act}
          initialArtifactName={reviewGuide.artifactName}
          onBack={
            reviewGuide.fromTaskDialog
              ? () => {
                  const tid = reviewGuide.taskId
                  setReviewGuide(null)
                  setOpenTask(tid)
                }
              : undefined
          }
          onClose={() => setReviewGuide(null)}
        />
      )}
    </div>
  )
}

const FINISH_MODES: { value: FinishMode; label: string }[] = [
  { value: 'pr', label: 'pull request (stacked for epics)' },
  { value: 'merge', label: 'local merge' },
  { value: 'publish', label: 'publish branch' },
  { value: 'notify', label: 'notify only' }
]

/** Board name, repo, a one-line summary of its settings, and the button that opens them. */
export function BoardHeader({ data, act }: { data: BoardData; act: Act }) {
  const { board } = data
  const [settings, setSettings] = useState(false)
  const mode = FINISH_MODES.find((m) => m.value === board.finish_mode)?.label ?? board.finish_mode
  return (
    <header className="flex items-center gap-3 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
      <InlineEdit value={board.name} className="shrink-0 text-lg font-semibold" onSave={(v) => act(call('renameBoard', board.id, v))} />
      <span className="min-w-0 flex-1 truncate text-xs text-neutral-500" title={board.repo_path}>{board.repo_path}</span>
      <button className="flex shrink-0 items-center gap-2 rounded-md px-2 py-1 text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
        title="Board settings: base branch, finish mode, delete" onClick={() => setSettings(true)}>
        <code>{board.base_branch}</code><span>·</span><span>{mode}</span><span className="text-sm">⚙</span>
      </button>
      {settings && <BoardSettings data={data} act={act} onClose={() => setSettings(false)} />}
    </header>
  )
}

/** Everything about the board itself in one place; deleting it lives here, out of the way. */
export function BoardSettings({ data: { board }, act, onClose }: { data: BoardData; act: Act; onClose: () => void }) {
  const [branches, setBranches] = useState<string[]>([])
  const loadBranches = () => act(call('listBranches', board.id)).then((b) => b && setBranches(b))
  useEffect(() => { loadBranches() }, [board.id])
  return (
    <Modal title={`Board settings: ${board.name}`} onClose={onClose}>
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
    </Modal>
  )
}

function ColumnView({ column, tasks, archived, restoreIndex, act, meta, epicFilter, collapsed, onToggleCollapsed, onEdit, onOpenTask }: {
  column: Column; tasks: Task[]; archived: Task[]; restoreIndex: number; act: Act; meta: Meta; epicFilter: number | null
  collapsed: boolean; onToggleCollapsed: () => void; onEdit: () => void; onOpenTask: (id: number) => void
}) {
  const sortable = useSortable({ id: `c${column.id}` })
  const [showArchived, setShowArchived] = useState(false)
  const body = useDroppable({ id: `b${column.id}` })
  const t = column.trigger
  const style = { transform: CSS.Translate.toString(sortable.transform), transition: sortable.transition, opacity: sortable.isDragging ? 0.4 : 1 }
  const needsYou = tasks.filter((x) => x.attention === 'question').length

  if (collapsed) { // a narrow strip: still a drop target, click to open it again
    return (
      <section ref={sortable.setNodeRef} style={style} className="flex w-10 shrink-0 flex-col rounded-lg bg-neutral-100 dark:bg-neutral-900">
        <div ref={body.setNodeRef} {...sortable.attributes} {...sortable.listeners} onClick={onToggleCollapsed} title={`Expand ${column.name}`}
          className={`flex flex-1 cursor-pointer flex-col items-center gap-2 rounded-lg py-3 hover:bg-neutral-200 dark:hover:bg-neutral-800 ${body.isOver ? 'bg-indigo-50 dark:bg-indigo-950/40' : ''}`}>
          <span className="text-xs text-neutral-500">{tasks.length}</span>
          {needsYou > 0 && <span className={`size-2 rounded-full ${TONE.attention.dot}`} title={`${needsYou} waiting for your answer`} />}
          <span className="text-sm font-semibold [writing-mode:vertical-rl]">{t ? '⚡ ' : ''}{column.name}</span>
        </div>
      </section>
    )
  }

  return (
    <section ref={sortable.setNodeRef} style={style} className="flex w-72 shrink-0 flex-col rounded-lg bg-neutral-100 dark:bg-neutral-900">
      <div {...sortable.attributes} {...sortable.listeners} className="group cursor-grab px-3 pt-3 pb-2">
        <div className="flex items-center gap-2">
          <InlineEdit value={column.name} className="text-sm font-semibold" onSave={(v) => act(call('updateColumn', column.id, { name: v }))} />
          <span className="text-xs text-neutral-500">{tasks.length}</span>
          {column.is_done ? <span className={`text-xs ${TONE.success.text}`} title="Done column: cards here count as finished">✓</span> : null}
          {column.finish_on_enter ? <span className="text-xs text-neutral-500" title="Finishes cards that enter (per the board's finish mode)">⇡</span> : null}
          <div className="flex-1" />
          {column.is_done && tasks.length > 0 ? (
            <button className="text-xs text-neutral-500 opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100"
              title="Hide this column's cards. They keep their history and can be restored." onClick={() => act(call('archiveDone', column.id))}>Archive all</button>
          ) : null}
          <button className="text-neutral-500 opacity-0 group-hover:opacity-100 hover:text-neutral-900 dark:hover:text-neutral-100" title="Collapse column" onClick={onToggleCollapsed}>‹</button>
          <button className="text-neutral-500 hover:text-neutral-900 dark:hover:text-neutral-100" title="Configure column" onClick={onEdit}>⚙</button>
        </div>
        {t && (
          <div className="mt-1 truncate text-xs text-neutral-500" title={t.prompt}>
            <span className="text-amber-500">⚡</span> {t.harness} · {t.model || 'default model'} · {t.permission === 'read' ? 'read-only' : 'full-auto'}
          </div>
        )}
      </div>
      <div ref={body.setNodeRef} className={`flex min-h-16 flex-1 flex-col gap-2 overflow-y-auto px-2 pt-1 pb-2 ${body.isOver ? 'bg-indigo-50 dark:bg-indigo-950/40' : ''}`}>
        <SortableContext items={tasks.map((x) => `t${x.id}`)} strategy={verticalListSortingStrategy}>
          {tasks.map((x) => <SortableCard key={x.id} task={x} meta={meta} onOpen={() => onOpenTask(x.id)} />)}
        </SortableContext>
        <AddTask onAdd={(title) => act(call('createTask', column.board_id, column.id, title, '', epicFilter))} />
        {archived.length > 0 && (
          <button className="mt-1 rounded-md px-2 py-1 text-left text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
            onClick={() => setShowArchived(!showArchived)}>{showArchived ? '▾' : '▸'} Archived ({archived.length})</button>
        )}
        {showArchived && archived.map((x) => (
          <div key={x.id} className="relative opacity-60 hover:opacity-100" onClick={() => onOpenTask(x.id)}>
            <CardView task={x} meta={meta} />
            <button className="btn absolute right-1.5 bottom-1.5 px-1.5 py-0 text-xs" title="Put it back in this column"
              onClick={(e) => { e.stopPropagation(); act(call('moveTask', x.id, column.id, restoreIndex)) }}>Restore</button>
          </div>
        ))}
      </div>
    </section>
  )
}

function SortableCard({ task, meta, onOpen }: { task: Task; meta: Meta; onOpen: () => void }) {
  const s = useSortable({ id: `t${task.id}` })
  return (
    <div ref={s.setNodeRef} {...s.attributes} {...s.listeners} onClick={onOpen}
      style={{ transform: CSS.Translate.toString(s.transform), transition: s.transition, opacity: s.isDragging ? 0.4 : 1 }}>
      <CardView task={task} meta={meta} />
    </div>
  )
}

/** Ring for a card with news the user hasn't opened yet, in the shared status colors. */
const RING: Record<NonNullable<Task['attention']>, string> = {
  question: 'ring-2 ring-amber-400',
  failed: 'ring-2 ring-red-400',
  done: 'ring-2 ring-green-400'
}

/** Where the card's work went, if it has been finished: one pill. */
function finishState(task: Task): string | null {
  if (task.merged_at) return 'Merged'
  if (task.pr_number != null || task.pr_url) return task.pr_number != null ? `PR #${task.pr_number}` : 'PR'
  if (task.published_at) return 'Published'
  if (task.finished_at) return 'Finished'
  return null
}

/** A card: its title and one status line. The epic is the colored left edge. */
export function CardView({ task, meta }: { task: Task; meta: Meta }) {
  const epic = meta.get(task.id)?.epic
  const finish = finishState(task)
  const a = task.attention ? ATTENTION[task.attention] : null
  const pr = task.pr_url
  return (
    <div data-card title={[epic && `Epic: ${epic.title}`, a?.label].filter(Boolean).join(' · ') || undefined}
      style={epic ? { borderLeftColor: epic.color } : undefined}
      className={`cursor-pointer rounded-md border border-neutral-200 bg-white px-2.5 py-2 shadow-sm hover:border-neutral-300 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-neutral-700 ${epic ? 'border-l-[3px]' : ''} ${task.attention ? RING[task.attention] : ''}`}>
      <div className="text-sm leading-snug">{task.title}</div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-neutral-500 empty:hidden">
        {!(finish && task.status === 'succeeded') && <StatusBadge status={task.status} />}
        {finish && (pr
          ? <button type="button" className="hover:underline" title={pr} onClick={(e) => { e.stopPropagation(); void call('openPr', task.id) }}><Pill tone="neutral" label={finish} /></button>
          : <Pill tone="neutral" label={finish} />)}
        {task.finish_error && <span className={TONE.danger.text} title={task.finish_error}>⚠ finish failed</span>}
        {(task.attachment_count ?? 0) > 0 && <span title={`${task.attachment_count} attached file${task.attachment_count === 1 ? '' : 's'}`}>📎 {task.attachment_count}</span>}
        {task.blocked && <span title={task.auto_start ? 'Moves to the next ⚡ column and starts once every blocker has succeeded or is done' : 'Waiting for blockers'}>🔒 {task.auto_start ? 'auto-start' : 'blocked'}</span>}
      </div>
    </div>
  )
}

function AddTask({ onAdd }: { onAdd: (title: string) => void }) {
  return <AddInline label="+ Add task" placeholder="Task title" onAdd={onAdd} />
}

function AddColumn({ onAdd }: { onAdd: (name: string) => void }) {
  return <div className="w-72 shrink-0"><AddInline label="+ Add column" placeholder="Column name" onAdd={onAdd} /></div>
}

function AddInline({ label, placeholder, onAdd }: { label: string; placeholder: string; onAdd: (v: string) => void }) {
  const [editing, setEditing] = useState(false)
  if (!editing) {
    return <button className="rounded-md px-2 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800" onClick={() => setEditing(true)}>{label}</button>
  }
  return (
    <input autoFocus className="input" placeholder={placeholder}
      onBlur={() => setEditing(false)}
      onKeyDown={(e) => {
        const v = e.currentTarget.value.trim()
        if (e.key === 'Enter' && v) { onAdd(v); e.currentTarget.value = '' }
        if (e.key === 'Escape') setEditing(false)
      }} />
  )
}

/** Text that turns into an input on double-click; saves on Enter/blur. */
function InlineEdit({ value, onSave, className }: { value: string; onSave: (v: string) => void; className?: string }): ReactNode {
  const [editing, setEditing] = useState(false)
  if (!editing) return <span className={`cursor-text truncate ${className ?? ''}`} onDoubleClick={() => setEditing(true)} title="Double-click to edit">{value}</span>
  const save = (v: string) => { setEditing(false); if (v.trim() && v.trim() !== value) onSave(v.trim()) }
  return (
    <input autoFocus defaultValue={value} className={`input w-auto ${className ?? ''}`}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={(e) => save(e.currentTarget.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') save(e.currentTarget.value); if (e.key === 'Escape') setEditing(false) }} />
  )
}
