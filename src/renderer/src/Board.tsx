import {
  closestCenter, DndContext, DragOverlay, MouseSensor, pointerWithin, TouchSensor, useDroppable, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent
} from '@dnd-kit/core'
import { arrayMove, horizontalListSortingStrategy, SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable'
import { CSS } from '@dnd-kit/utilities'
import { useEffect, useState, type ReactNode } from 'react'
import type { Board, BoardData, BoardWorktree, BoardScript, BoardScriptConfig, BoardVerificationConfig, Column, Epic, EpicStatus, HarnessInfo, Settings, Task, TaskVerification, Trigger, VerificationCheck, Workflow } from '../../shared/types'
import { deriveEpicStatuses } from '../../shared/epicStatus'
import { defaultWorkflow, isEntryColumn, laneColumnOrder, laneColumns, orderedWorkflows, sharedColumn } from '../../shared/workflows'
import { WORKFLOW_TEMPLATES, type WorkflowTemplate } from '../../shared/workflowTemplates'
import { isVerifyColumn } from '../../shared/columns'
import { modelLabel } from '../../shared/effort'
import { call, onPush, type Act } from './api'
import { ColumnDialog } from './ColumnDialog'
import { EffortSelect } from './EffortSelect'
import { Modal } from './Modal'
import { ReviewGuideViewer } from './ReviewGuideViewer'
import { ATTENTION, TONE, VERIFICATION_OUTCOME, VERIFICATION_OVERRIDDEN, VERIFICATION_STALE, verificationSummary } from './status'
import { Pill, StatusBadge } from './StatusBadge'
import { TaskDialog } from './TaskDialog'
import { useMobileLayout } from './useMobileLayout'

// dnd ids: c<id> = column (sortable), b<id> = column body (drop target), t<id> = task
const num = (dndId: unknown) => Number(String(dndId).slice(1))
const kind = (dndId: unknown) => String(dndId)[0]

/**
 * Sensor configuration. A mouse drags after 5px. Touch drags after 8px of movement too: a hold would be cancelled
 * by the first bit of finger drift, so a sideways swipe starts the drag instead. Narrow screens use explicit
 * task and column controls instead of drag gestures. Draggable surfaces use `touch-pan-y`, which keeps vertical swipes scrolling and
 * stops the browser from stealing a horizontal one mid-gesture.
 */
export const MOUSE_SENSOR_OPTIONS = { activationConstraint: { distance: 5 } } as const
export const TOUCH_SENSOR_OPTIONS = { activationConstraint: { distance: 8 } } as const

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

/** Columns in display order: original board order for one lane, grouped/shared order when lanes are shown. */
export function columnDisplayOrder(columns: Column[], workflows: Workflow[], laneFilter: number | null): Column[] {
  if (workflows.length <= 1) return [...columns].sort((a, b) => a.position - b.position || a.id - b.id)
  if (laneFilter !== null) return laneColumnOrder(columns, laneFilter)
  const backlog = sharedColumn(columns, 'backlog')
  const done = sharedColumn(columns, 'done')
  return [
    ...(backlog ? [backlog] : []),
    ...orderedWorkflows(workflows, columns).flatMap((w) => laneColumns(columns, w.id)),
    ...(done ? [done] : [])
  ]
}

export interface OpenTaskRequest {
  taskId: number
  tab?: 'overview' | 'activity' | 'artifacts'
  runId?: number
  artifactName?: string
  nonce?: number
}

interface Props {
  data: BoardData
  setData: (d: BoardData) => void
  harnesses: HarnessInfo[]
  act: Act
  /** Show only this epic's tasks (new tasks join it). */
  epicFilter: number | null
  enabledStatuses: readonly EpicStatus[]
  onBrowseEpics?: () => void
  initialOpenTask?: number | OpenTaskRequest | null
  onInitialOpenTaskHandled?: () => void
  onOpenEpic?: (id: number) => void
}

/** Per-card extras: its epic and its board's name (for the number's tooltip). */
export type Meta = Map<number, { epic?: Epic; boardName?: string }>

export function Board({ data, setData, harnesses, act, epicFilter, enabledStatuses, onBrowseEpics, initialOpenTask, onInitialOpenTaskHandled, onOpenEpic }: Props) {
  const { board, columns, tasks } = data
  const mobile = useMobileLayout()
  const [selectedColumnId, setSelectedColumnId] = useState<number | null>(null)
  const [addingColumn, setAddingColumn] = useState(false)
  const workflows = data.workflows ?? []
  const multi = workflows.length > 1
  const [laneFilter, setLaneFilter] = useState<number | null>(null)
  const activeLane = laneFilter !== null && workflows.some((w) => w.id === laneFilter) ? laneFilter : null
  const displayColumns = columnDisplayOrder(columns, workflows, activeLane)
  const selectedColumn = displayColumns.find((c) => c.id === selectedColumnId) ?? displayColumns[0]
  const selectedIndex = displayColumns.findIndex((c) => c.id === selectedColumn?.id)
  const addToWorkflow = activeLane ?? selectedColumn?.workflow_id ?? defaultWorkflow(workflows, columns)?.id
  const meta: Meta = new Map(tasks.map((t) => [t.id, { epic: data.epics.find((e) => e.id === t.epic_id), boardName: board.name }]))
  const visible = visibleTasks(data, epicFilter, enabledStatuses)
  const [dragging, setDragging] = useState<string | null>(null)
  const [editColumn, setEditColumn] = useState<Column | null>(null)
  const [openTask, setOpenTask] = useState<number | null>(null)
  const [taskDeepLink, setTaskDeepLink] = useState<Omit<OpenTaskRequest, 'taskId'> | null>(null)
  const [collapsed, setCollapsed] = useState<number[]>(loadCollapsed)
  const toggleCollapsed = (id: number) => setCollapsed((c) => {
    const next = c.includes(id) ? c.filter((x) => x !== id) : [...c, id]
    saveCollapsed(next)
    return next
  })
  const [reviewGuide, setReviewGuide] = useState<{ taskId: number; artifactName?: string; fromTaskDialog: boolean } | null>(null)
  // Each card's verification snapshot, refreshed on every app change. Empty when the board has no checks.
  const [verification, setVerification] = useState<Map<number, TaskVerification>>(new Map())
  const configuredChecks = boardScripts(board).length
  const taskIds = tasks.map((t) => t.id).join(',')

  useEffect(() => {
    if (!configuredChecks) {
      setVerification(new Map())
      return
    }
    let cancelled = false
    const ids = taskIds ? taskIds.split(',').map(Number) : []
    const load = () => {
      for (const id of ids) {
        act(call('getTaskVerification', id)).then((v) => {
          if (cancelled || !v) return
          setVerification((m) => new Map(m).set(id, v))
        })
      }
    }
    load()
    return onPush((e) => { if (e.type === 'changed') load() })
  }, [taskIds, act, configuredChecks])

  useEffect(() => {
    if (initialOpenTask == null) return
    const req: OpenTaskRequest = typeof initialOpenTask === 'number' ? { taskId: initialOpenTask } : initialOpenTask
    if (!tasks.some((t) => t.id === req.taskId)) return
    setOpenTask(req.taskId)
    const target = tasks.find((t) => t.id === req.taskId)
    if (target) {
      setSelectedColumnId(target.column_id)
      if (!displayColumns.some((c) => c.id === target.column_id)) setLaneFilter(null)
    }
    setTaskDeepLink(req.tab || req.runId != null || req.artifactName != null ? {
      tab: req.tab,
      runId: req.runId,
      artifactName: req.artifactName,
      nonce: req.nonce ?? Date.now()
    } : null)
    onInitialOpenTaskHandled?.()
  }, [initialOpenTask, tasks, onInitialOpenTaskHandled])
  useEffect(() => { setAddingColumn(false) }, [board.id])
  const sensors = useSensors(
    useSensor(MouseSensor, MOUSE_SENSOR_OPTIONS),
    useSensor(TouchSensor, TOUCH_SENSOR_OPTIONS)
  )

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
    const target = columns.find((c) => c.id === columnId)
    const source = columns.find((c) => c.id === task.column_id)
    // Dropping a Backlog card onto a workflow stage is how it enters that lane.
    const workflowId = target?.workflow_id != null && source?.shared_role === 'backlog' ? target.workflow_id : undefined
    setData({ ...data, tasks: moveLocal(tasks, id, columnId, index) })
    act(call('moveTask', id, columnId, index, workflowId))
  }

  const draggedTask = dragging && kind(dragging) === 't' ? tasks.find((t) => t.id === num(dragging)) : null
  const draggedColumn = dragging && kind(dragging) === 'c' ? columns.find((c) => c.id === num(dragging)) : null
  const task = openTask ? tasks.find((t) => t.id === openTask) : null
  const guideTask = reviewGuide ? tasks.find((t) => t.id === reviewGuide.taskId) : null
  const workflowName = (id: number | null) => (multi && id != null ? workflows.find((w) => w.id === id)?.name ?? null : null)
  const renderColumn = (c: Column) => (
    <ColumnView key={c.id} column={c} tasks={tasksIn(visible, c.id)} archived={archivedIn(visible, c.id)} restoreIndex={tasksIn(tasks, c.id).length} harnesses={harnesses} act={act} meta={meta} epicFilter={epicFilter} verification={verification}
      workflows={workflows} multi={multi} defaultWorkflowId={defaultWorkflow(workflows, columns)?.id ?? null}
      entry={isEntryColumn(workflows, c)} workflowName={workflowName}
      mobile={mobile} collapsed={!mobile && collapsed.includes(c.id)} onToggleCollapsed={() => toggleCollapsed(c.id)}
      onEdit={() => setEditColumn(c)} onOpenTask={(id) => { setTaskDeepLink(null); setOpenTask(id) }} />
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BoardHeader data={data} act={act} harnesses={harnesses} laneFilter={activeLane} onLaneFilter={setLaneFilter} />
      {mobile && (
        <div className="shrink-0 space-y-3 border-b border-neutral-200 bg-white px-3 py-3 dark:border-neutral-800 dark:bg-neutral-900">
          <div className="flex items-center justify-between gap-2">
            <button className="btn flex min-w-0 items-center gap-2" onClick={onBrowseEpics}>
              <span className="truncate">{data.epics.find((e) => e.id === epicFilter)?.title ?? 'All tasks'}</span><span aria-hidden="true">⌄</span>
            </button>
            <button className="btn-ghost min-w-0 max-w-[55%] truncate" aria-expanded={addingColumn} onClick={() => setAddingColumn(!addingColumn)}>+ Column{multi && addToWorkflow != null ? ` · ${workflowName(addToWorkflow)}` : ''}</button>
          </div>
          {(addingColumn || !displayColumns.length) && <AddInline label="+ Add column" placeholder="Column name" mobile startEditing onAdd={async (name) => {
            const id = await act(addToWorkflow == null ? call('addColumn', board.id, name) : call('addColumn', board.id, name, addToWorkflow))
            if (id !== undefined) { setSelectedColumnId(id); setAddingColumn(false) }
            return id
          }} onCancel={() => setAddingColumn(false)} />}
          {selectedColumn && (
            <div className="flex items-center gap-2">
              <button className="btn min-w-11 text-lg" aria-label="Previous column" disabled={selectedIndex <= 0} onClick={() => setSelectedColumnId(displayColumns[selectedIndex - 1].id)}>‹</button>
              <label className="min-w-0 flex-1">
                <span className="sr-only">Board column</span>
                <select className="input font-medium" aria-label="Board column" value={selectedColumn.id} onChange={(e) => setSelectedColumnId(Number(e.target.value))}>
                  {displayColumns.map((c) => {
                    const cards = tasksIn(visible, c.id)
                    const questions = cards.filter((t) => t.attention === 'question').length
                    return <option key={c.id} value={c.id}>{multi && c.workflow_id != null ? `${workflowName(c.workflow_id) ?? ''} · ` : ''}{c.name} ({cards.length}){questions ? ` · ${questions} waiting` : ''}</option>
                  })}
                </select>
              </label>
              <button className="btn min-w-11 text-lg" aria-label="Next column" disabled={selectedIndex >= displayColumns.length - 1} onClick={() => setSelectedColumnId(displayColumns[selectedIndex + 1].id)}>›</button>
            </div>
          )}
        </div>
      )}
      <div className="flex min-h-0 flex-1">
      <DndContext sensors={sensors} collisionDetection={collision}
        onDragStart={(e) => setDragging(String(e.active.id))} onDragCancel={() => setDragging(null)} onDragEnd={onDragEnd}>
        <div className="flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-3 md:p-4">
          <SortableContext items={columnDisplayOrder(columns, workflows, activeLane).map((c) => `c${c.id}`)} strategy={horizontalListSortingStrategy}>
            {mobile ? (selectedColumn && renderColumn(selectedColumn)) : multi && activeLane === null ? (
              <>
                {sharedColumn(columns, 'backlog') && renderColumn(sharedColumn(columns, 'backlog')!)}
                {orderedWorkflows(workflows, columns).map((w) => (
                  <div key={w.id} data-workflow-lane={w.name} className="flex shrink-0 flex-col gap-2 rounded-lg border border-dashed border-neutral-300 p-2 dark:border-neutral-700">
                    <div className="flex items-center gap-2 px-1 text-xs font-semibold uppercase tracking-wide text-neutral-500">
                      <span>{w.name}</span>
                      <div className="flex-1" />
                      <AddInline label="+ Add column" placeholder="Column name" onAdd={(name) => act(call('addColumn', board.id, name, w.id))} />
                    </div>
                    <div className="flex gap-3">{laneColumns(columns, w.id).map(renderColumn)}</div>
                  </div>
                ))}
                {sharedColumn(columns, 'done') && renderColumn(sharedColumn(columns, 'done')!)}
              </>
            ) : (
              columnDisplayOrder(columns, workflows, activeLane).map(renderColumn)
            )}
          </SortableContext>
          {!mobile && !multi && <AddColumn onAdd={(name) => act(call('addColumn', board.id, name))} />}
        </div>
        <DragOverlay>
          {draggedTask && (
            <div className="rounded-md shadow-lg ring-2 ring-indigo-500/40">
              <CardView task={draggedTask} meta={meta} verification={verification.get(draggedTask.id)} act={act} />
            </div>
          )}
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
          workflows={workflows}
          epics={data.epics}
          harnesses={harnesses}
          initialTab={taskDeepLink?.tab}
          focusRunId={taskDeepLink?.runId ?? null}
          focusArtifactName={taskDeepLink?.artifactName ?? null}
          focusNonce={taskDeepLink?.nonce ?? 0}
          act={act}
          onMoveColumn={(id) => {
            setSelectedColumnId(id)
            if (!displayColumns.some((c) => c.id === id)) setLaneFilter(null)
          }}
          onOpenEpic={onOpenEpic && ((id) => {
            setOpenTask(null)
            setTaskDeepLink(null)
            onOpenEpic(id)
          })}
          onOpenReviewGuide={(artifactName) => {
            setOpenTask(null)
            setReviewGuide({ taskId: task.id, artifactName, fromTaskDialog: true })
          }}
          onClose={() => { setTaskDeepLink(null); setOpenTask(null) }}
        />
      )}
      </div>
      {editColumn && (
        <ColumnDialog column={editColumn} columns={columns} tasks={tasks} harnesses={harnesses} scripts={boardScripts(board)} act={act} onClose={() => setEditColumn(null)} />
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

/** A column's agent line: harness, model with its effort, and permission. */
export const triggerSummary = (t: Pick<Trigger, 'harness' | 'model' | 'effort' | 'permission'>, harnesses: Pick<HarnessInfo, 'id' | 'name'>[]): string =>
  `${harnesses.find((h) => h.id === t.harness)?.name ?? t.harness} · ${modelLabel(t.model, t.effort)} · ${t.permission === 'read' ? 'read-only' : 'full-auto'}`

export const MAX_VERIFICATION_CHECKS = 100
export const MAX_VERIFICATION_TIMEOUT_SECONDS = 3600
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const GIT_MOUNT_OVERRIDES = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE'])

const boardScripts = (board: Pick<Board, 'verification_checks'> & Partial<Pick<Board, 'scripts'>>): BoardScript[] =>
  board.scripts ?? board.verification_checks ?? []

/** A copy of the board's script config that the settings modal can edit without touching the live board. */
export function scriptDraft(board: Pick<Board, 'verification_required' | 'verification_checks'> & Partial<Pick<Board, 'scripts_required' | 'scripts'>>): BoardScriptConfig {
  return {
    scripts_required: (board.scripts_required ?? board.verification_required) === 1 ? 1 : 0,
    scripts: boardScripts(board).map((script) => ({ ...script, args: [...script.args], env: { ...script.env } }))
  }
}

export const newBoardScript = newVerificationCheck
export const addBoardScript = addVerificationCheck
export const updateBoardScript = updateVerificationCheck
export const moveBoardScript = moveVerificationCheck
export const removeBoardScript = removeVerificationCheck
export const boardScriptError = verificationCheckError
export const boardScriptsError = verificationConfigError
export const boardScriptsSavePayload = verificationSavePayload

/** A copy of the board's config that the settings modal can edit without touching the live board. */
export function verificationDraft(board: Pick<Board, 'verification_required' | 'verification_checks'>): BoardVerificationConfig {
  return {
    verification_required: board.verification_required === 1 ? 1 : 0,
    verification_checks: (board.verification_checks ?? []).map((check) => ({
      ...check,
      args: [...check.args],
      env: { ...check.env }
    }))
  }
}

export function newVerificationCheck(checks: VerificationCheck[]): VerificationCheck {
  const used = new Set(checks.map((check) => check.id))
  let n = 1
  while (used.has(`check-${n}`)) n++
  return { id: `check-${n}`, name: '', cmd: '', args: [], cwd: '', env: {}, required: true, preflight: false, suggestedAction: '', timeoutSeconds: 60 }
}

export function addVerificationCheck(checks: VerificationCheck[]): VerificationCheck[] {
  if (checks.length >= MAX_VERIFICATION_CHECKS) return checks
  return [...checks, newVerificationCheck(checks)]
}

export function updateVerificationCheck(checks: VerificationCheck[], id: string, patch: Partial<VerificationCheck>): VerificationCheck[] {
  return checks.map((check) => (check.id === id ? { ...check, ...patch, id: check.id } : check))
}

export function moveVerificationCheck(checks: VerificationCheck[], id: string, delta: number): VerificationCheck[] {
  const from = checks.findIndex((check) => check.id === id)
  const to = Math.max(0, Math.min(checks.length - 1, from + delta))
  if (from < 0 || from === to) return checks
  const next = [...checks]
  const [moved] = next.splice(from, 1)
  next.splice(to, 0, moved)
  return next
}

export function removeVerificationCheck(checks: VerificationCheck[], id: string): VerificationCheck[] {
  return checks.filter((check) => check.id !== id)
}

/** Arguments are explicit values, one per line; they are never parsed by a shell. */
export const verificationArgs = (text: string): string[] => text.split('\n').filter((arg) => arg.length > 0)
export const boardScriptArgs = verificationArgs

export function verificationCheckError(check: VerificationCheck): string | null {
  if (!check.id.trim()) return 'Every check needs an id'
  if (!check.name.trim()) return `Check "${check.id}" needs a name`
  if (!check.cmd.trim()) return `Check "${check.name}" needs a command`
  if (/\s/.test(check.cmd.trim()) || /[;&|<>`]/.test(check.cmd.trim())) {
    return `Check "${check.name}": the command must be one executable; put arguments in args`
  }
  if (!Array.isArray(check.args) || check.args.some((arg) => typeof arg !== 'string')) {
    return `Check "${check.name}": args must be a list of strings`
  }
  if (check.cwd.includes('\u0000') || /^(?:[A-Za-z]:|[\\/])/.test(check.cwd) || check.cwd.split(/[\\/]+/).includes('..')) {
    return `Check "${check.name}": cwd must be a relative path inside the checkout`
  }
  for (const [key, value] of Object.entries(check.env)) {
    if (!ENV_NAME.test(key)) return `Check "${check.name}": invalid environment variable "${key}"`
    if (GIT_MOUNT_OVERRIDES.has(key.toUpperCase())) return `Check "${check.name}": may not override ${key.toUpperCase()}`
    if (typeof value !== 'string') return `Check "${check.name}": env values must be strings`
  }
  if (typeof check.required !== 'boolean') return `Check "${check.name}": required must be a boolean`
  if (check.preflight !== undefined && typeof check.preflight !== 'boolean') {
    return `Check "${check.name}": preflight must be a boolean`
  }
  if (check.suggestedAction !== undefined) {
    if (typeof check.suggestedAction !== 'string') return `Check "${check.name}": suggested action must be text`
    if (check.suggestedAction.length > 2_000 || check.suggestedAction.includes('\u0000')) {
      return `Check "${check.name}": suggested action is too long`
    }
  }
  if (!Number.isInteger(check.timeoutSeconds) || check.timeoutSeconds < 1 || check.timeoutSeconds > MAX_VERIFICATION_TIMEOUT_SECONDS) {
    return `Check "${check.name}": timeout must be 1..${MAX_VERIFICATION_TIMEOUT_SECONDS} seconds`
  }
  return null
}

/** Client-side guard so an incomplete draft is never sent as a trusted config. */
export function verificationConfigError(config: BoardVerificationConfig): string | null {
  if (config.verification_required !== 0 && config.verification_required !== 1) return 'Invalid verification setting'
  if (!Array.isArray(config.verification_checks)) return 'Verification checks must be a list'
  if (config.verification_checks.length > MAX_VERIFICATION_CHECKS) return `Use at most ${MAX_VERIFICATION_CHECKS} checks`
  const ids = new Set<string>()
  for (const check of config.verification_checks) {
    const error = verificationCheckError(check)
    if (error) return error
    if (ids.has(check.id)) return `Duplicate check id "${check.id}"`
    ids.add(check.id)
  }
  return null
}

/** The exact config an explicit Save sends after client-side validation; an invalid draft produces no config. */
export function verificationSavePayload(config: BoardVerificationConfig): { config?: BoardVerificationConfig; error?: string } {
  const error = verificationConfigError(config)
  if (error) return { error }
  return {
    config: {
      verification_required: config.verification_required,
      verification_checks: config.verification_checks.map((check) => ({ ...check, args: [...check.args], env: { ...check.env } }))
    }
  }
}

export function verificationEnvEntry(env: Record<string, string>, index: number, key: string, value: string): Record<string, string> {
  const rows = Object.entries(env)
  if (!rows[index]) rows.push([key, value])
  else rows[index] = [key, value]
  return Object.fromEntries(rows)
}

export function removeVerificationEnvEntry(env: Record<string, string>, index: number): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((_, i) => i !== index))
}

/** Board name, repo, a one-line summary of its settings, workflow lanes, a subtle verification gate, and settings. */
export function BoardHeader({ data, act, harnesses = [], laneFilter = null, onLaneFilter }: {
  data: BoardData; act: Act; harnesses?: HarnessInfo[]; laneFilter?: number | null; onLaneFilter?: (id: number | null) => void
}) {
  const { board } = data
  const workflows = data.workflows ?? []
  const [settings, setSettings] = useState(false)
  const [addingWorkflow, setAddingWorkflow] = useState(false)
  const checkCount = boardScripts(board).length
  const scriptsRequired = (board.scripts_required ?? board.verification_required) === 1
  const gate = scriptsRequired || checkCount > 0
  const gateLabel = scriptsRequired ? 'Verification required' : 'Verification configured'
  return (
    <header className="flex flex-wrap items-center gap-3 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
      <InlineEdit value={board.name} className="min-w-0 flex-1 text-lg font-semibold md:flex-none md:shrink-0" onSave={(v) => act(call('renameBoard', board.id, v))} />
      <span className="hidden min-w-0 flex-1 truncate text-xs text-neutral-500 md:block" title={board.repo_path}>{board.repo_path}</span>
      {workflows.length > 1 && (
        <div data-workflow-filters className="flex w-full items-center gap-1 overflow-x-auto text-xs md:w-auto md:shrink-0">
          <button className={`shrink-0 rounded px-2 py-0.5 max-md:min-h-10 ${laneFilter === null ? 'bg-neutral-200 font-medium dark:bg-neutral-700' : 'hover:bg-neutral-200 dark:hover:bg-neutral-800'}`}
            onClick={() => onLaneFilter?.(null)}>All lanes</button>
          {orderedWorkflows(workflows, data.columns).map((w) => (
            <button key={w.id} data-workflow-filter={w.name} className={`shrink-0 rounded px-2 py-0.5 max-md:min-h-10 ${laneFilter === w.id ? 'bg-neutral-200 font-medium dark:bg-neutral-700' : 'hover:bg-neutral-200 dark:hover:bg-neutral-800'}`}
              onClick={() => onLaneFilter?.(w.id)}>{w.name}</button>
          ))}
        </div>
      )}
      <button className="shrink-0 rounded-md px-2 py-1 max-md:min-h-11 text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
        title="Add a workflow with its own entry column" onClick={() => setAddingWorkflow(true)}>+ Add workflow</button>
      {gate && (
        <span data-script-gate="true" data-verification-gate="true" className="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-300"
          title={`${gateLabel}: ${checkCount} trusted check${checkCount === 1 ? '' : 's'}`} aria-label={`${gateLabel}: ${checkCount} trusted check${checkCount === 1 ? '' : 's'}`}>
          ✓ <span>Scripts</span>
        </span>
      )}
      <button className="flex shrink-0 items-center gap-2 rounded-md px-2 py-1 text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
        title="Board settings: base branch, scripts, delete" onClick={() => setSettings(true)}>
        <span className="hidden md:inline"><code>{board.base_branch}</code></span><span className="text-sm">⚙</span><span className="md:hidden">Settings</span>
      </button>
      {settings && <BoardSettings data={data} act={act} onClose={() => setSettings(false)} />}
      {addingWorkflow && <AddWorkflowDialog boardId={board.id} act={act} harnesses={harnesses} workflows={workflows} columns={data.columns} onClose={() => setAddingWorkflow(false)} />}
    </header>
  )
}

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
        <label title="Branch tasks start from">
          <span className="label">Base branch</span>
          <select className="input font-mono" value={board.base_branch} onFocus={loadBranches}
            onChange={(e) => act(call('updateBaseBranch', board.id, e.target.value))}>
            {!branches.includes(board.base_branch) && <option value={board.base_branch}>{board.base_branch}{branches.length ? ' (missing)' : ''}</option>}
            {branches.map((b) => <option key={b} value={b}>{b}</option>)}
          </select>
          <span className="mt-1 block text-xs text-neutral-500">New tasks and epic planning start from the latest <code>origin/{board.base_branch}</code>.</span>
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

/**
 * The board's worktree folders and whose each is. A card keeps one until it is finished, archived or deleted;
 * each folder can be removed here, and so can the ones of the finished and archived cards and epics at once.
 */
function BoardWorktrees({ boardId, act }: { boardId: number; act: Act }) {
  const [list, setList] = useState<BoardWorktree[] | null>(null)
  const [purged, setPurged] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const load = () => act(call('listWorktrees', boardId)).then((v) => v && setList(v))
  useEffect(() => { load() }, [boardId])

  /** Remove one worktree: a card's, an epic's, or a folder nothing uses. */
  const remove = async (w: BoardWorktree) => {
    if (w.taskId) await act(call('removeWorktree', w.taskId))
    else if (w.epicId) await act(call('removeEpicWorktree', w.epicId))
    else await act(call('removeUnusedWorktree', boardId, w.path))
    await load()
  }
  /** Delete the worktrees of the board's finished and archived cards and epics. */
  const purge = async () => {
    setBusy(true)
    const n = await act(call('purgeWorktrees', boardId))
    setPurged(n === undefined ? null : n ? `Deleted ${n} worktree${n === 1 ? '' : 's'}.` : 'Nothing to delete.')
    setBusy(false)
    await load()
  }

  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <h3 className="flex-1 font-semibold">Worktrees</h3>
        <button type="button" className="btn shrink-0" disabled={busy} onClick={purge}>{busy ? 'Purging…' : 'Purge finished'}</button>
      </div>
      <p className="text-xs text-neutral-500">
        A card keeps its worktree until it is finished, archived or deleted. Removing a folder stops whatever runs
        from it and deletes it, uncommitted changes included; a card's branch and commits are kept.
      </p>
      {purged && <p className="text-xs text-neutral-500">{purged}</p>}
      {list?.length === 0 && <p className="text-sm text-neutral-500">None.</p>}
      {list && <WorktreeRows list={list} onRemove={remove} />}
    </section>
  )
}

/** The worktree folders: whose each is, and a button to delete it (a session's checkout stays). */
export function WorktreeRows({ list, onRemove }: { list: BoardWorktree[]; onRemove: (w: BoardWorktree) => void }) {
  return (
    <>
      {list.map((w) => (
        <div key={w.path} className="flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1">
            <span className="block truncate">{w.taskId ? `#${w.taskId} ${w.title}` : w.epicId ? `Epic: ${w.title}` : w.session ? 'Session in progress' : 'Not used by any card'}</span>
            <code className="block truncate text-xs text-neutral-500" title={w.path}>{w.path}</code>
          </span>
          {!w.session && (
            <button type="button" className="btn shrink-0" onClick={() => onRemove(w)}>Remove</button>
          )}
        </div>
      ))}
    </>
  )
}

/** The verification step's header mark, distinct from the amber agent ⚡ mark (and shown when collapsed). */
export function VerificationColumnIndicator({ compact = false }: { compact?: boolean }) {
  return (
    <span data-verification-column="true" className="text-xs text-emerald-600 dark:text-emerald-400"
      title="Runs the board's trusted scripts">
      ✓{compact ? '' : ' script'}{compact ? '' : <span className="sr-only"> verify</span>}
    </span>
  )
}

/** Script terminology alias of the column indicator. */
export const ScriptColumnIndicator = VerificationColumnIndicator

function ColumnView({ column, tasks, archived, restoreIndex, harnesses, act, meta, epicFilter, verification, workflows, multi, defaultWorkflowId, entry, workflowName, mobile, collapsed, onToggleCollapsed, onEdit, onOpenTask }: {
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

/** Ring for a card with news the user hasn't opened yet, in the shared status colors. */
const RING: Record<NonNullable<Task['attention']>, string> = {
  question: 'ring-2 ring-amber-400',
  failed: 'ring-2 ring-red-400',
  done: 'ring-2 ring-green-400',
  blocked: 'ring-2 ring-amber-400'
}

/** The card's pull request, or that it has been finished: one pill. */
function finishState(task: Task): string | null {
  if (task.pr_number != null || task.pr_url) return task.pr_number != null ? `PR #${task.pr_number}` : 'PR'
  if (task.finished_at) return 'Finished'
  return null
}

/** A card: its title and one status line. The epic is the colored left edge. */
export function CardView({ task, meta, verification, workflowName, act, boardName }: {
  task: Task; meta: Meta; verification?: TaskVerification | null; workflowName?: string | null; act?: Act; boardName?: string
}) {
  const epic = meta.get(task.id)?.epic
  const name = boardName ?? meta.get(task.id)?.boardName
  const finish = finishState(task)
  const a = task.attention ? ATTENTION[task.attention] : null
  const pr = task.pr_url
  const summary = verificationSummary(verification)
  const blocker = task.blocker
  return (
    <div data-card title={[epic && `Epic: ${epic.title}`, a?.label].filter(Boolean).join(' · ') || undefined}
      style={epic ? { borderLeftColor: epic.color } : undefined}
      className={`cursor-pointer rounded-md border border-neutral-200 bg-white px-3 py-3 shadow-sm md:px-2.5 md:py-2 hover:border-neutral-300 dark:border-neutral-800 dark:bg-neutral-950 dark:hover:border-neutral-700 ${epic ? 'border-l-[3px]' : ''} ${task.attention ? RING[task.attention] : ''}`}>
      <div className="break-words text-sm leading-snug max-md:text-base">{task.title}</div>
      {epic && <div className="mt-1 truncate text-xs text-neutral-500 md:hidden">{epic.title}</div>}
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs text-neutral-500 empty:hidden">
        {workflowName && <span data-card-workflow={workflowName} className="rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] text-indigo-700 dark:bg-indigo-950/40 dark:text-indigo-300">{workflowName}</span>}
        {task.number != null && <Pill tone="neutral" label={`#${task.number}`} title={name ? `${name} #${task.number}` : `#${task.number}`} />}
        {!(finish && task.status === 'succeeded') && <StatusBadge status={task.status} />}
        {finish && (pr
          ? <button type="button" className="hover:underline" title={pr} onClick={(e) => { e.stopPropagation(); void call('openPr', task.id) }}><Pill tone="neutral" label={finish} /></button>
          : <Pill tone="neutral" label={finish} />)}
        {summary && (
          <span data-card-verification={summary.outcome} className="inline-flex flex-wrap items-center gap-1.5">
            <Pill tone={VERIFICATION_OUTCOME[summary.outcome].tone} label={VERIFICATION_OUTCOME[summary.outcome].label} />
            {summary.stale && <Pill tone={VERIFICATION_STALE.tone} label={VERIFICATION_STALE.label} />}
            {summary.overridden && <Pill tone={VERIFICATION_OVERRIDDEN.tone} label={VERIFICATION_OVERRIDDEN.label} />}
          </span>
        )}
        {task.finish_error && <span className={TONE.danger.text} title={task.finish_error}>⚠ finish failed</span>}
        {(task.attachment_count ?? 0) > 0 && <span title={`${task.attachment_count} attached file${task.attachment_count === 1 ? '' : 's'}`}>📎 {task.attachment_count}</span>}
        {task.blocked && <span title={task.auto_start ? 'Moves to the next ⚡ column and starts once every blocker has succeeded or is done' : 'Waiting for blockers'}>🔒 {task.auto_start ? 'auto-start' : 'blocked'}</span>}
      </div>
      {blocker && (
        <div data-card-blocker={blocker.check_id} className="mt-1.5 rounded border border-amber-200 bg-amber-50 p-1.5 text-xs text-amber-900 dark:border-amber-900/70 dark:bg-amber-950/40 dark:text-amber-200">
          <div className="font-medium">{blocker.check_name || blocker.check_id} · {blocker.outcome}{blocker.exit_code === null ? '' : ` (exit ${blocker.exit_code})`}</div>
          <div className="text-[11px] text-amber-800 dark:text-amber-300">
            {blocker.commit_sha ? `at ${blocker.commit_sha.slice(0, 12)} · ` : ''}seen {blocker.occurrence_count}×
          </div>
          {blocker.evidence && <pre className="mt-1 max-h-20 overflow-hidden text-[11px] whitespace-pre-wrap">{blocker.evidence}</pre>}
          <div className="mt-1 text-[11px]">Suggested: {blocker.suggested_action}</div>
          {act && (
            <button type="button" className="btn mt-1 px-2 py-0.5 text-xs" title="Rerun preflight, then continue this step"
              onClick={(e) => { e.stopPropagation(); void act(call('resumeBlockedTask', task.id)) }}>Resume</button>
          )}
        </div>
      )}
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

function AddColumn({ onAdd }: { onAdd: (name: string) => Promise<unknown> }) {
  return <div className="w-72 shrink-0"><AddInline label="+ Add column" placeholder="Column name" onAdd={onAdd} /></div>
}

function AddInline({ label, placeholder, onAdd, mobile, startEditing, onCancel }: {
  label: string; placeholder: string; onAdd: (v: string) => Promise<unknown>; mobile?: boolean; startEditing?: boolean; onCancel?: () => void
}) {
  const [editing, setEditing] = useState(!!startEditing)
  const [value, setValue] = useState('')
  const [adding, setAdding] = useState(false)
  if (!editing) {
    return <button className="rounded-md px-2 py-1 text-left text-sm text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800 max-md:border max-md:border-dashed max-md:border-neutral-300 max-md:py-3 max-md:font-medium max-md:text-indigo-600 dark:max-md:border-neutral-700 dark:max-md:text-indigo-400" onClick={() => setEditing(true)}>{label}</button>
  }
  if (mobile) return (
    <form className="flex flex-wrap gap-2" onSubmit={async (e) => {
      e.preventDefault()
      if (!value.trim() || adding) return
      setAdding(true)
      const result = await onAdd(value.trim())
      setAdding(false)
      if (result !== undefined) { setValue(''); setEditing(false) }
    }}>
      <input autoFocus className="input min-w-0 flex-1" aria-label={placeholder} placeholder={placeholder} value={value} onChange={(e) => setValue(e.target.value)} />
      <button type="submit" className="btn-primary" disabled={!value.trim() || adding}>{adding ? 'Adding…' : 'Add'}</button>
      <button type="button" className="btn-ghost" disabled={adding} onClick={() => { setEditing(false); setValue(''); onCancel?.() }}>Cancel</button>
    </form>
  )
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
  const mobile = useMobileLayout()
  if (!editing) return <span className={`cursor-text truncate ${className ?? ''}`} onDoubleClick={() => setEditing(true)} onClick={() => { if (mobile) setEditing(true) }} title={mobile ? "Tap to edit" : "Double-click to edit"}>{value}</span>
  const save = (v: string) => { setEditing(false); if (v.trim() && v.trim() !== value) onSave(v.trim()) }
  return (
    <input autoFocus defaultValue={value} className={`input w-auto select-text ${className ?? ''}`}
      onMouseDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
      onBlur={(e) => save(e.currentTarget.value)}
      onKeyDown={(e) => { if (e.key === 'Enter') save(e.currentTarget.value); if (e.key === 'Escape') setEditing(false) }} />
  )
}
