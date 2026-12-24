import { describe, expect, it } from 'vitest'
import { assertValidRoute, type RouteColumn } from './routes'

// An exclusive stage in workflow 10 on board 1.
const from: RouteColumn = { board_id: 1, workflow_id: 10 }

describe('assertValidRoute', () => {
  it('allows "stay" (null) without looking at a target', () => {
    expect(() => assertValidRoute(from, null, undefined, 'Agent')).not.toThrow()
  })

  it('rejects a target that does not exist', () => {
    expect(() => assertValidRoute(from, 5, undefined, 'Agent')).toThrow('Agent route 5 is not a column on this board')
  })

  it('rejects a target on another board', () => {
    expect(() => assertValidRoute(from, 5, { board_id: 2, workflow_id: 10 }, 'Script'))
      .toThrow('Script route 5 is not a column on this board')
  })

  it('allows a target in the same lane', () => {
    expect(() => assertValidRoute(from, 5, { board_id: 1, workflow_id: 10 }, 'Agent')).not.toThrow()
  })

  it('allows a shared target (no workflow)', () => {
    expect(() => assertValidRoute(from, 5, { board_id: 1, workflow_id: null }, 'Agent')).not.toThrow()
  })

  it('rejects a target in another lane', () => {
    expect(() => assertValidRoute(from, 5, { board_id: 1, workflow_id: 11 }, 'Script'))
      .toThrow('Script route 5 belongs to another workflow')
  })

  it('lets a shared source route to any lane on its board', () => {
    const shared: RouteColumn = { board_id: 1, workflow_id: null }
    expect(() => assertValidRoute(shared, 5, { board_id: 1, workflow_id: 11 }, 'Agent')).not.toThrow()
    expect(() => assertValidRoute(shared, 5, { board_id: 1, workflow_id: null }, 'Agent')).not.toThrow()
  })
})
