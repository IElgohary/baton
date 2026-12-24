import type { BoardData } from '../../../shared/board/types'
import type { Epic, EpicStatus } from '../../../shared/epics/types'
import {
  DEFAULT_EPIC_STATUSES,
  EPIC_STATUSES,
  EPIC_STATUS_LABELS,
  deriveEpicStatuses,
  isEpicStatus,
} from '../../../shared/epics/epicStatus'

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
  const isDefault =
    selected.length === DEFAULT_EPIC_STATUSES.length && DEFAULT_EPIC_STATUSES.every((s) => activeSet.has(s))
  return (
    <>
      <button
        type="button"
        title="Filter epics by status"
        aria-label="Filter epics by status"
        popoverTarget="epic-status-filter"
        className={`relative leading-none [anchor-name:--epic-status-filter] hover:text-neutral-900 dark:hover:text-neutral-100 ${
          isDefault ? '' : 'text-indigo-500'
        }`}
      >
        <svg viewBox="0 0 16 16" width="12" height="12" fill="currentColor" aria-hidden="true">
          <path d="M1.5 2h13l-5 6v5l-3 1.5V8z" />
        </svg>
      </button>
      <div
        id="epic-status-filter"
        popover="auto"
        role="group"
        aria-label="Filter epics by status"
        className="m-0 mt-1 min-w-36 rounded-md border border-neutral-200 bg-white p-1 text-sm font-normal normal-case text-neutral-900 shadow-lg [position-anchor:--epic-status-filter] [position-area:bottom_span-left] dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100"
      >
        {EPIC_STATUSES.map((status) => {
          const active = activeSet.has(status)
          return (
            <button
              key={status}
              type="button"
              aria-pressed={active}
              onClick={() => onToggle(status)}
              className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-neutral-100 dark:hover:bg-neutral-900"
            >
              <span aria-hidden="true" className="w-3 text-xs">{active ? '✓' : ''}</span>
              <span>{EPIC_STATUS_LABELS[status]}</span>
            </button>
          )
        })}
      </div>
    </>
  )
}
