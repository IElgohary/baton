import { describe, expect, it } from 'vitest'
import type { Column, Trigger } from '../../shared/board/types'
import { decideRoute, limitMessage } from './routing'

const trigger = { harness: 'fake', model: '', permission: 'full', prompt: '', onSuccess: null, onFailure: null } as unknown as Trigger

/** A column with only the fields routing reads. */
const col = (over: Partial<Column> & { id: number }) => ({
  board_id: 1, name: `col ${over.id}`, trigger: null, script: null, verify: null, is_done: 0, finish_on_enter: 0,
  ...over
}) as unknown as Column

const columns = [
  col({ id: 10 }), // a plain column: nothing runs, so entering it rests the card
  col({ id: 11, trigger }), // an agent column
  col({ id: 12, is_done: 1 }), // a done column
  col({ id: 13, finish_on_enter: 1 }), // a finish-on-enter column
  col({ id: 14, script: { onSuccess: null, onFailure: null } }), // a script column
  col({ id: 20, board_id: 2 }), // a column on another board
  col({ id: 21, trigger, is_done: 0, board_id: 1 })
]
const byId = (id: number) => columns.find((c) => c.id === id)

const base = {
  current: { board_id: 1 },
  column: byId,
  limit: 3
}

describe('decideRoute', () => {
  it('bounces a failure to its route while under the limit', () => {
    const out = decideRoute({ ...base, ok: false, routes: { onSuccess: null, onFailure: 11 }, bounces: 1 })
    expect(out).toEqual({ target: byId(11), bounces: 2, limitReached: false, rests: false })
  })

  it('moves a success to its route without resetting the count when the target runs something', () => {
    const out = decideRoute({ ...base, ok: true, routes: { onSuccess: 11, onFailure: null }, bounces: 2 })
    expect(out).toEqual({ target: byId(11), bounces: null, limitReached: false, rests: false })
  })

  it('does not bounce at the limit: it stays, with the limit flag set', () => {
    const out = decideRoute({ ...base, ok: false, routes: { onSuccess: null, onFailure: 11 }, bounces: 3 })
    expect(out).toEqual({ target: undefined, bounces: null, limitReached: true, rests: true })
  })

  it('stays at the limit when the count is above it', () => {
    const out = decideRoute({ ...base, ok: false, routes: { onSuccess: null, onFailure: 11 }, bounces: 5 })
    expect(out.target).toBeUndefined()
    expect(out.limitReached).toBe(true)
  })

  it('treats a limit of 0 as no bounce at all', () => {
    const out = decideRoute({ ...base, limit: 0, ok: false, routes: { onSuccess: null, onFailure: 11 }, bounces: 0 })
    expect(out).toEqual({ target: undefined, bounces: null, limitReached: true, rests: true })
  })

  it('has no target and no limit note for a failure without a failure route id', () => {
    const out = decideRoute({ ...base, ok: false, routes: { onSuccess: 11, onFailure: null }, bounces: 0 })
    expect(out).toEqual({ target: undefined, bounces: null, limitReached: false, rests: true })
  })

  it('has no target for a route id whose column is missing', () => {
    const out = decideRoute({ ...base, ok: true, routes: { onSuccess: 999, onFailure: null }, bounces: 2 })
    expect(out).toEqual({ target: undefined, bounces: 0, limitReached: false, rests: true })
  })

  it('ignores a route to a column on another board', () => {
    const out = decideRoute({ ...base, ok: false, routes: { onSuccess: null, onFailure: 20 }, bounces: 0 })
    expect(out).toEqual({ target: undefined, bounces: null, limitReached: false, rests: true })
  })

  it('treats undefined routes as no route, on success and failure', () => {
    expect(decideRoute({ ...base, ok: false, routes: undefined, bounces: 1 })).toEqual({
      target: undefined, bounces: null, limitReached: false, rests: true
    })
    expect(decideRoute({ ...base, ok: true, routes: undefined, bounces: 1 })).toEqual({
      target: undefined, bounces: 0, limitReached: false, rests: true
    })
  })

  it('resets the count when a success enters a column that finishes the card', () => {
    const done = decideRoute({ ...base, ok: true, routes: { onSuccess: 12, onFailure: null }, bounces: 2 })
    expect(done).toEqual({ target: byId(12), bounces: 0, limitReached: false, rests: false })
    // Finish-on-enter without a trigger or script still rests here: only `is_done` suppresses the card's own notice.
    const finish = decideRoute({ ...base, ok: true, routes: { onSuccess: 13, onFailure: null }, bounces: 2 })
    expect(finish).toEqual({ target: byId(13), bounces: 0, limitReached: false, rests: true })
  })

  it('resets the count when a success enters a column with nothing to run', () => {
    const out = decideRoute({ ...base, ok: true, routes: { onSuccess: 10, onFailure: null }, bounces: 2 })
    expect(out).toEqual({ target: byId(10), bounces: 0, limitReached: false, rests: true })
  })

  it('does not reset the count when a success enters a script column', () => {
    const out = decideRoute({ ...base, ok: true, routes: { onSuccess: 14, onFailure: null }, bounces: 2 })
    expect(out).toEqual({ target: byId(14), bounces: null, limitReached: false, rests: false })
  })

  it('keeps the bounce chain going into an agent column on success', () => {
    const out = decideRoute({ ...base, ok: true, routes: { onSuccess: 21, onFailure: null }, bounces: 0 })
    expect(out.bounces).toBeNull()
    expect(out.rests).toBe(false)
  })

  it('names the limit in the message', () => {
    expect(limitMessage(3)).toBe('Stopped: reached failure-bounce limit (3).')
  })
})
