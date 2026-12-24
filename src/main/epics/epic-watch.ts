import { EPIC_STATUS_LABELS, deriveEpicStatuses } from '../../shared/epics/epicStatus'
import type { EpicStatus } from '../../shared/epics/types'
import type { NotifyKind } from '../../shared/settings/types'
import type { PushEvent } from '../../shared/app/types'
import type { EpicsRepository } from './repository'
import type { BoardRepository } from '../board'

type Db = Pick<BoardRepository, 'listBoards' | 'getBoard'> & Pick<EpicsRepository, 'setEpicState'>

export interface EpicWatchDeps {
  db: Db
  push: (e: PushEvent) => void
  /** True while a card's finish is running: its epic's state isn't settled yet. */
  isFinishing?: (taskId: number) => boolean
  notify?: (kind: NotifyKind, title: string, body: string) => void
}

/**
 * Watches every epic's derived lifecycle state (`Created` / `Ready` / `In progress` / `Done`) across boards.
 * When an epic moves from one state to another, marks `epic.attention` and sends a desktop notification.
 * Synchronous bursts (e.g. approving a draft + adding a verify card) coalesce onto one microtask check.
 */
export function createEpicWatcher(d: EpicWatchDeps) {
  const last = new Map<number, EpicStatus>()
  let pending = false

  /** Snapshot current epic states without notifying (used on startup after recovery). */
  function seed() {
    last.clear()
    for (const b of d.db.listBoards()) {
      const board = d.db.getBoard(b.id)
      for (const [id, status] of deriveEpicStatuses(board)) last.set(id, status)
    }
  }
  seed()

  /** Compare current epic states against the last snapshot; returns true if any epic's unread mark changed. */
  function check(): boolean {
    const alive = new Set<number>()
    let updated = false
    for (const b of d.db.listBoards()) {
      const board = d.db.getBoard(b.id)
      const statuses = deriveEpicStatuses(board)
      for (const epic of board.epics) {
        alive.add(epic.id)
        if (board.tasks.some((t) => t.epic_id === epic.id && d.isFinishing?.(t.id))) continue // the finish pushes again when it ends
        const next = statuses.get(epic.id)!
        // A newly created epic starts in 'created'; if tasks were added before the first check, it moved from 'created'.
        const prev = last.get(epic.id) ?? 'created'
        last.set(epic.id, next)
        if (prev === next) continue
        if (epic.attention !== 'question') {
          d.db.setEpicState(epic.id, { attention: 'done' })
          updated = true
        }
        d.notify?.(
          'epic',
          `Epic ${EPIC_STATUS_LABELS[next].toLowerCase()}: ${epic.title}`,
          `${EPIC_STATUS_LABELS[prev]} \u2192 ${EPIC_STATUS_LABELS[next]}`
        )
      }
    }
    for (const id of last.keys()) if (!alive.has(id)) last.delete(id)
    if (updated) d.push({ type: 'changed' })
    return updated
  }

  /** Wrap `push` so every `{ type: 'changed' }` schedules one coalesced check at the end of the turn. */
  function wrapPush(e: PushEvent) {
    d.push(e)
    if (e.type === 'changed' && !pending) {
      pending = true
      queueMicrotask(() => {
        pending = false
        check()
      })
    }
  }

  return { seed, check, push: wrapPush }
}

export type EpicWatcher = ReturnType<typeof createEpicWatcher>
