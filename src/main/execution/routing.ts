import type { Column } from '../../shared/board/types'
import { columnScript } from '../../shared/verification/verification'

/** Where a finished step may send its card on success or failure. A null id means no route. */
export interface Routes {
  onSuccess: number | null
  onFailure: number | null
}

export interface RouteInput {
  ok: boolean
  /** The step's routes, or undefined when it may not route (no column trigger, or the card has moved). */
  routes: Routes | undefined
  /** Only the card's board matters: a route to another board is ignored. */
  current: { board_id: number }
  /** The card's consecutive failure bounces so far. */
  bounces: number
  limit: number
  column: (id: number) => Column | undefined
}

export interface RouteDecision {
  /** The column to move to, or undefined to stay. */
  target: Column | undefined
  /** The new `failure_bounces` to write, or null to leave it unchanged. */
  bounces: number | null
  /** A failure wanted to bounce but the limit stopped it; the caller records the note. */
  limitReached: boolean
  /** The card stops here and waits for the user: no target, or a target that neither runs nor finishes. */
  rests: boolean
}

export function limitMessage(limit: number): string {
  return `Stopped: reached failure-bounce limit (${limit}).`
}

/** Entering this column ends the bounce chain: it finishes the card or has nothing to run. */
function resetsBounces(target: Column): boolean {
  return (!target.trigger && !columnScript(target)) || Boolean(target.is_done) || Boolean(target.finish_on_enter)
}

/**
 * The one routing rule for a finished step (agent, fan-out or script). A failure bounces to its route while under the
 * limit; at the limit it stays put and `limitReached` is set. A success resets the bounce count when its target does
 * not run anything. Missing columns, other boards and absent routes all mean "no target".
 */
export function decideRoute(i: RouteInput): RouteDecision {
  const nextId = i.routes ? (i.ok ? i.routes.onSuccess : i.routes.onFailure) : null
  const next = nextId ? i.column(nextId) : undefined
  let target = next && next.board_id === i.current.board_id ? next : undefined
  let bounces: number | null = null
  let limitReached = false
  if (!i.ok && target) {
    if (i.bounces < i.limit) bounces = i.bounces + 1
    else {
      target = undefined
      limitReached = true
    }
  }
  if (i.ok && (!target || resetsBounces(target))) bounces = 0
  const rests = !target?.trigger && !columnScript(target) && !target?.is_done
  return { target, bounces, limitReached, rests }
}
