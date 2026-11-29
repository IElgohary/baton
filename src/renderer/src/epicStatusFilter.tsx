import type { BoardData, Epic, EpicStatus } from '../../shared/types'
import {
  DEFAULT_EPIC_STATUSES,
  EPIC_STATUSES,
  EPIC_STATUS_LABELS,
  deriveEpicStatuses,
  isEpicStatus,
} from '../../shared/epicStatus'

export const EPIC_STATUS_FILTER_KEY = 'epicStatusFilter'

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

function getDefaultStorage(): StorageLike | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined
}

export function loadEpicStatuses(storage: StorageLike | undefined = getDefaultStorage()): EpicStatus[] {
  try {
    const raw = storage?.getItem(EPIC_STATUS_FILTER_KEY)
    if (raw == null) return [...DEFAULT_EPIC_STATUSES]
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed) || !parsed.every(isEpicStatus)) {
      return [...DEFAULT_EPIC_STATUSES]
    }
    const selected = new Set(parsed)
    return EPIC_STATUSES.filter((status) => selected.has(status))
  } catch {
    return [...DEFAULT_EPIC_STATUSES]
  }
}

export function saveEpicStatuses(
  statuses: readonly EpicStatus[],
  storage: StorageLike | undefined = getDefaultStorage(),
): void {
  try {
    storage?.setItem(EPIC_STATUS_FILTER_KEY, JSON.stringify(statuses))
  } catch {
    /* ignore */
  }
}

export function toggleEpicStatus(current: readonly EpicStatus[], status: EpicStatus): EpicStatus[] {
  const next = new Set(current)
  if (next.has(status)) {
    next.delete(status)
  } else {
    next.add(status)
  }
  return EPIC_STATUSES.filter((s) => next.has(s))
}

export function filterEpicsByStatus(
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>,
  enabledStatuses: readonly EpicStatus[],
): Epic[] {
  const statusMap = deriveEpicStatuses(data)
  const enabled = new Set(enabledStatuses)
  return data.epics.filter((epic) => {
    const status = statusMap.get(epic.id)
    return status !== undefined && enabled.has(status)
  })
}

export function EpicStatusFilter({
  selected,
  onToggle,
}: {
  selected: readonly EpicStatus[]
  onToggle: (status: EpicStatus) => void
}) {
  const activeSet = new Set(selected)
  return (
    <div role="group" aria-label="Filter epics by status" className="grid grid-cols-2 gap-1 px-1 py-0.5">
      {EPIC_STATUSES.map((status) => {
        const active = activeSet.has(status)
        return (
          <button
            key={status}
            type="button"
            aria-pressed={active}
            onClick={() => onToggle(status)}
            className={`rounded px-1.5 py-0.5 text-[11px] font-medium transition-colors ${
              active
                ? 'bg-neutral-200 text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100'
                : 'text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-900'
            }`}
          >
            {EPIC_STATUS_LABELS[status]}
          </button>
        )
      })}
    </div>
  )
}
