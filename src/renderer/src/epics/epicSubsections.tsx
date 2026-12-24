import { isTaskDone } from '../../../shared/epics/epicStatus'
import type { Attention, BoardData, Task } from '../../../shared/board/types'
import type { Epic, EpicStatus } from '../../../shared/epics/types'
import {
  EPIC_STATUSES,
  EPIC_STATUS_LABELS,
  deriveEpicStatuses,
  isEpicStatus,
} from '../../../shared/epics/epicStatus'
import { type StorageLike, toggleEpicStatus } from './epicStatusFilter'

export const COLLAPSED_EPIC_SUBSECTIONS_KEY = 'collapsedEpicSubsections'

export interface EpicSubsection {
  status: EpicStatus
  label: string
  epics: Epic[]
}

const EPIC_ATTENTION = {
  question: { dot: 'bg-amber-500 animate-pulse', label: 'Waiting for your answer' },
  taskQuestion: { dot: 'bg-amber-500 animate-pulse', label: 'A task in this epic is waiting for your answer' },
  blocked: { dot: 'bg-amber-500', label: 'A task in this epic is environment-blocked' },
  failed: { dot: 'bg-red-500', label: 'Session failed: open epic to see why' },
  done: { dot: 'bg-green-500', label: 'Unread epic update' },
} as const

export function getEpicAttention(
  epic: Epic,
  epicTasks: readonly Task[],
): { kind: Attention; dot: string; label: string } | null {
  if (epic.attention === 'question') {
    return { kind: 'question', ...EPIC_ATTENTION.question }
  }
  if (epicTasks.some((t) => !t.archived_at && t.attention === 'question')) {
    return { kind: 'question', ...EPIC_ATTENTION.taskQuestion }
  }
  if (epic.attention === 'blocked') {
    return { kind: 'blocked', ...EPIC_ATTENTION.blocked }
  }
  if (epicTasks.some((t) => !t.archived_at && t.attention === 'blocked')) {
    return { kind: 'blocked', ...EPIC_ATTENTION.blocked }
  }
  if (epic.attention === 'failed') {
    return { kind: 'failed', ...EPIC_ATTENTION.failed }
  }
  if (epic.attention === 'done') {
    return {
      kind: 'done',
      dot: EPIC_ATTENTION.done.dot,
      label: epic.draft ? 'Breakdown ready to review' : EPIC_ATTENTION.done.label,
    }
  }
  return null
}

export function epicSelectAction(
  epic: Epic | undefined,
  hasTasks: boolean,
): 'open_dialog' | 'mark_seen' | 'none' {
  if (!epic?.attention) return 'none'
  if (
    epic.attention === 'question' ||
    epic.attention === 'blocked' ||
    epic.attention === 'failed' ||
    epic.draft !== null ||
    !hasTasks
  ) {
    return 'open_dialog'
  }
  return 'mark_seen'
}

function getDefaultStorage(): StorageLike | undefined {
  return typeof localStorage !== 'undefined' ? localStorage : undefined
}

export function groupEpicsByStatus(
  data: Pick<BoardData, 'epics' | 'columns' | 'tasks'>,
  enabledStatuses: readonly EpicStatus[],
  selectedEpicId: number | null = null,
): EpicSubsection[] {
  const statusMap = deriveEpicStatuses(data)
  const enabled = new Set(enabledStatuses)
  const buckets = new Map<EpicStatus, Epic[]>()
  for (const status of EPIC_STATUSES) {
    buckets.set(status, [])
  }
  for (const epic of data.epics) {
    const status = statusMap.get(epic.id)
    if (
      status !== undefined &&
      (enabled.has(status) || epic.attention !== null || epic.id === selectedEpicId)
    ) {
      buckets.get(status)?.push(epic)
    }
  }
  const subsections: EpicSubsection[] = []
  for (const status of EPIC_STATUSES) {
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
  const subsections = groupEpicsByStatus(data, enabledStatuses, epicFilter)
  const collapsedSet = new Set(collapsedStatuses)
  const doneColumnIds = new Set(data.columns.filter((c) => c.is_done === 1).map((c) => c.id))

  return (
    <>
      {subsections.map((subsection) => {
        const isCollapsed = collapsedSet.has(subsection.status)
        const rows = subsection.epics.map((e) => {
          const epicTasks = data.tasks.filter((t) => t.epic_id === e.id)
          return { epic: e, epicTasks, attn: getEpicAttention(e, epicTasks) }
        })
        const collapsedAttn = isCollapsed
          ? rows.find((r) => r.attn?.kind === 'question')?.attn ??
            rows.find((r) => r.attn?.kind === 'blocked')?.attn ??
            rows.find((r) => r.attn?.kind === 'failed')?.attn ??
            rows.find((r) => r.attn)?.attn ??
            null
          : null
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
              {collapsedAttn && (
                <span
                  aria-label={collapsedAttn.label}
                  title={collapsedAttn.label}
                  className={`h-2 w-2 shrink-0 rounded-full ${collapsedAttn.dot}`}
                />
              )}
              <span>{subsection.epics.length}</span>
            </button>
            {!isCollapsed &&
              rows.map(({ epic: e, epicTasks, attn }) => {
                const done = epicTasks.filter((t) => isTaskDone(t, doneColumnIds)).length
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
                      title={epicTasks.length > 0 ? epicTasks.map((t) => `#${t.number} ${t.title}`).join('\n') : undefined}
                      onClick={() => onSelectEpic(e.id)}
                    >
                      <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: e.color }} />
                      <span className="truncate">{e.title}</span>
                      <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-neutral-500">
                        {attn && (
                          <span
                            aria-label={attn.label}
                            title={attn.label}
                            className={`h-2 w-2 rounded-full ${attn.dot}`}
                          />
                        )}
                        <span>{e.draft ? '✨' : `${done}/${epicTasks.length}`}</span>
                      </span>
                    </button>
                    <button
                      type="button"
                      className="px-1.5 text-neutral-500 md:opacity-0 group-hover:opacity-100"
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
