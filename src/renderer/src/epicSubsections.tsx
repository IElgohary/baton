import type { BoardData, Epic, EpicStatus } from '../../shared/types'
import {
  EPIC_STATUSES,
  EPIC_STATUS_LABELS,
  deriveEpicStatuses,
  isEpicStatus,
} from '../../shared/epicStatus'
import { type StorageLike, toggleEpicStatus } from './epicStatusFilter'

export const COLLAPSED_EPIC_SUBSECTIONS_KEY = 'collapsedEpicSubsections'

export interface EpicSubsection {
  status: EpicStatus
  label: string
  epics: Epic[]
}

function getDefaultStorage(): StorageLike | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined
}

export function groupEpicsByStatus(
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>,
  enabledStatuses: readonly EpicStatus[],
): EpicSubsection[] {
  const statusMap = deriveEpicStatuses(data)
  const enabled = new Set(enabledStatuses)
  const buckets = new Map<EpicStatus, Epic[]>()
  for (const status of EPIC_STATUSES) {
    buckets.set(status, [])
  }
  for (const epic of data.epics) {
    const status = statusMap.get(epic.id)
    if (status !== undefined && enabled.has(status)) {
      buckets.get(status)?.push(epic)
    }
  }
  const subsections: EpicSubsection[] = []
  for (const status of EPIC_STATUSES) {
    if (!enabled.has(status)) continue
    const epics = buckets.get(status) ?? []
    if (epics.length === 0) continue
    subsections.push({
      status,
      label: EPIC_STATUS_LABELS[status],
      epics,
    })
  }
  return subsections
}

export function loadCollapsedEpicSubsections(
  storage: StorageLike | undefined = getDefaultStorage(),
): EpicStatus[] {
  try {
    const raw = storage?.getItem(COLLAPSED_EPIC_SUBSECTIONS_KEY)
    if (raw == null) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every(isEpicStatus)) {
      return []
    }
    const collapsed = new Set(parsed)
    return EPIC_STATUSES.filter((status) => collapsed.has(status))
  } catch {
    return []
  }
}

export function saveCollapsedEpicSubsections(
  collapsed: readonly EpicStatus[],
  storage: StorageLike | undefined = getDefaultStorage(),
): void {
  try {
    storage?.setItem(COLLAPSED_EPIC_SUBSECTIONS_KEY, JSON.stringify(collapsed))
  } catch {
    /* ignore */
  }
}

export function toggleEpicSubsection(current: readonly EpicStatus[], status: EpicStatus): EpicStatus[] {
  return toggleEpicStatus(current, status)
}

export function EpicSubsections({
  data,
  enabledStatuses,
  collapsedStatuses,
  epicFilter,
  onToggleCollapse,
  onSelectEpic,
  onEditEpic,
}: {
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>
  enabledStatuses: readonly EpicStatus[]
  collapsedStatuses: readonly EpicStatus[]
  epicFilter: number | null
  onToggleCollapse: (status: EpicStatus) => void
  onSelectEpic: (epicId: number) => void
  onEditEpic: (epicId: number) => void
}) {
  const subsections = groupEpicsByStatus(data, enabledStatuses)
  const collapsedSet = new Set(collapsedStatuses)
  const doneColumnIds = new Set(data.columns.filter((c) => c.is_done === 1).map((c) => c.id))

  return (
    <>
      {subsections.map((subsection) => {
        const isCollapsed = collapsedSet.has(subsection.status)
        return (
          <div key={subsection.status} className="flex flex-col gap-0.5">
            <button
              type="button"
              aria-expanded={!isCollapsed}
              onClick={() => onToggleCollapse(subsection.status)}
              className="flex items-center gap-1 rounded px-2 py-0.5 text-left text-[11px] font-medium text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-900"
            >
              <span aria-hidden="true" className="w-2.5 shrink-0 text-[10px] leading-none">
                {isCollapsed ? '▸' : '▾'}
              </span>
              <span className="flex-1 truncate">{subsection.label}</span>
              <span>{subsection.epics.length}</span>
            </button>
            {!isCollapsed &&
              subsection.epics.map((e) => {
                const epicTasks = data.tasks.filter((t) => t.epic_id === e.id)
                const done = epicTasks.filter((t) => doneColumnIds.has(t.column_id)).length
                return (
                  <div
                    key={e.id}
                    className={`group flex items-center rounded-md ${
                      epicFilter === e.id
                        ? 'bg-neutral-200 dark:bg-neutral-800'
                        : 'hover:bg-neutral-100 dark:hover:bg-neutral-900'
                    }`}
                  >
                    <button
                      type="button"
                      className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1 text-left text-sm"
                      onClick={() => onSelectEpic(e.id)}
                    >
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: e.color }} />
                      <span className="truncate">{e.title}</span>
                      <span className="ml-auto text-xs text-neutral-500">
                        {e.draft ? '✨' : `${done}/${epicTasks.length}`}
                      </span>
                    </button>
                    <button
                      type="button"
                      className="px-1.5 text-neutral-500 opacity-0 group-hover:opacity-100"
                      title="Edit epic"
                      onClick={() => onEditEpic(e.id)}
                    >
                      ✎
                    </button>
                  </div>
                )
              })}
          </div>
        )
      })}
    </>
  )
}
