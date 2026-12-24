import {
  closestCenter, DndContext, DragOverlay, MouseSensor, pointerWithin, TouchSensor, useSensor, useSensors,
  type CollisionDetection, type DragEndEvent
} from '@dnd-kit/core'
import { arrayMove, horizontalListSortingStrategy, SortableContext } from '@dnd-kit/sortable'
import { useEffect, useState } from 'react'
import type { BoardData, Column } from '../../../shared/board/types'
import type { EpicStatus } from '../../../shared/epics/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { defaultWorkflow, isEntryColumn, laneColumns, orderedWorkflows, sharedColumn } from '../../../shared/board/workflows'
import { call, onPush, type Act } from '../app/api'
import { ReviewGuideViewer } from '../review/ReviewGuideViewer'
import { AddInline } from '../ui/AddInline'
import { boardScripts } from '../verification/script-config'
import { ColumnDialog } from './ColumnDialog'
import { TaskDialog } from './TaskDialog'
import { BoardHeader } from './BoardHeader'
import { CardView } from './CardView'
import { ColumnView } from './ColumnView'
import { archivedIn, columnDisplayOrder, moveLocal, tasksIn, visibleTasks, type Meta } from './board-view'

// dnd ids: c<id> = column (sortable), b<id> = column body (drop target), t<id> = task
const num = (dndId: unknown) => Number(String(dndId).slice(1))
const kind = (dndId: unknown) => String(dndId)[0]

/**
 * Sensor configuration. A mouse drags after 5px. Touch drags after 8px of movement too: a hold would be cancelled
 * by the first bit of finger drift (the app is laid out at desktop width and scaled down on a phone), so a sideways
 * swipe starts the drag instead. Draggable surfaces use `touch-pan-y`, which keeps vertical swipes scrolling and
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

/** Columns the user folded into a narrow strip, remembered per column in this browser. */
const COLLAPSED = 'collapsedColumns'
export function loadCollapsed(): number[] {
  try {
    const v = JSON.parse(localStorage.getItem(COLLAPSED) ?? '[]')
    return Array.isArray(v) ? v.filter(Number.isInteger) : []
  } catch { return [] }
}
const saveCollapsed = (ids: number[]) => { try { localStorage.setItem(COLLAPSED, JSON.stringify(ids)) } catch { /* ignore */ } }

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
  initialOpenTask?: number | OpenTaskRequest | null
  onInitialOpenTaskHandled?: () => void
}

export function Board({ data, setData, harnesses, act, epicFilter, enabledStatuses, initialOpenTask, onInitialOpenTaskHandled }: Props) {
  const { board, columns, tasks } = data
  const workflows = data.workflows ?? []
  const multi = workflows.length > 1
  const [laneFilter, setLaneFilter] = useState<number | null>(null)
  const activeLane = laneFilter !== null && workflows.some((w) => w.id === laneFilter) ? laneFilter : null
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
    setTaskDeepLink(req.tab || req.runId != null || req.artifactName != null ? {
      tab: req.tab,
      runId: req.runId,
      artifactName: req.artifactName,
      nonce: req.nonce ?? Date.now()
    } : null)
    onInitialOpenTaskHandled?.()
  }, [initialOpenTask, tasks, onInitialOpenTaskHandled])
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
    <ColumnView key={c.id} column={c} tasks={tasksIn(visible, c.id)} archived={archivedIn(visible, c.id)} restoreIndex={tasksIn(tasks, c.id).length} act={act} meta={meta} epicFilter={epicFilter} verification={verification}
      workflows={workflows} multi={multi} defaultWorkflowId={defaultWorkflow(workflows, columns)?.id ?? null}
      entry={isEntryColumn(workflows, c)} workflowName={workflowName}
      collapsed={collapsed.includes(c.id)} onToggleCollapsed={() => toggleCollapsed(c.id)}
      onEdit={() => setEditColumn(c)} onOpenTask={(id) => { setTaskDeepLink(null); setOpenTask(id) }} />
  )

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <BoardHeader data={data} act={act} harnesses={harnesses} laneFilter={activeLane} onLaneFilter={setLaneFilter} />
      <div className="flex min-h-0 flex-1">
      <DndContext sensors={sensors} collisionDetection={collision}
        onDragStart={(e) => setDragging(String(e.active.id))} onDragCancel={() => setDragging(null)} onDragEnd={onDragEnd}>
        <div className="flex min-h-0 min-w-0 flex-1 gap-3 overflow-x-auto p-4">
          <SortableContext items={columnDisplayOrder(columns, workflows, activeLane).map((c) => `c${c.id}`)} strategy={horizontalListSortingStrategy}>
            {multi && activeLane === null ? (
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
          {!multi && <AddColumn onAdd={(name) => act(call('addColumn', board.id, name))} />}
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
          epics={data.epics}
          harnesses={harnesses}
          initialTab={taskDeepLink?.tab}
          focusRunId={taskDeepLink?.runId ?? null}
          focusArtifactName={taskDeepLink?.artifactName ?? null}
          focusNonce={taskDeepLink?.nonce ?? 0}
          act={act}
          onOpenReviewGuide={(artifactName) => {
            setOpenTask(null)
            setReviewGuide({ taskId: task.id, artifactName, fromTaskDialog: true })
          }}
          onClose={() => { setTaskDeepLink(null); setOpenTask(null) }}
        />
      )}
      </div>
      {editColumn && (
        <ColumnDialog column={editColumn} columns={columns} harnesses={harnesses} scripts={boardScripts(board)} act={act} onClose={() => setEditColumn(null)} />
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

function AddColumn({ onAdd }: { onAdd: (name: string) => void }) {
  return <div className="w-72 shrink-0"><AddInline label="+ Add column" placeholder="Column name" onAdd={onAdd} /></div>
}
