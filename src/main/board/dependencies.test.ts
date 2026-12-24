import { describe, expect, it } from 'vitest'
import { assertBlockerAllowed } from './dependencies'

const task = { id: 1, board_id: 1 }
const blocker = (id: number, board_id = 1) => ({ id, board_id, title: `T${id}` })
/** blockedBy edges: a key depends on each id in its list. */
const edges = (entries: Record<number, number[]>) => new Map(Object.entries(entries).map(([k, v]) => [Number(k), v]))

describe('assertBlockerAllowed', () => {
  it('allows a blocker when nothing depends back', () => {
    expect(() => assertBlockerAllowed(task, blocker(2), edges({}))).not.toThrow()
  })

  it('rejects a task that blocks itself', () => {
    expect(() => assertBlockerAllowed(task, blocker(1), edges({}))).toThrow('A task cannot block itself')
  })

  it('rejects a blocker on another board', () => {
    expect(() => assertBlockerAllowed(task, blocker(2, 2), edges({}))).toThrow('Blocker is on another board')
  })

  it('rejects a direct cycle: the blocker already depends on this task', () => {
    expect(() => assertBlockerAllowed(task, blocker(2), edges({ 2: [1] })))
      .toThrow('"T2" already depends on this task')
  })

  it('rejects an indirect cycle over several hops', () => {
    // 1 wants 4; 4 ← 3 ← 2 ← 1
    expect(() => assertBlockerAllowed(task, blocker(4), edges({ 4: [3], 3: [2], 2: [1] })))
      .toThrow('"T4" already depends on this task')
  })

  it('allows a diamond: two paths that meet at a task outside the cycle', () => {
    // 1 wants 4; 4 ← {2, 3} ← 5. Nothing reaches 1.
    expect(() => assertBlockerAllowed(task, blocker(4), edges({ 4: [2, 3], 2: [5], 3: [5] }))).not.toThrow()
  })

  it('allows a blocker whose chain only reaches other tasks', () => {
    expect(() => assertBlockerAllowed(task, blocker(2), edges({ 2: [3], 3: [4] }))).not.toThrow()
  })

  it('terminates when the stored data already contains a cycle that does not reach this task', () => {
    expect(() => assertBlockerAllowed(task, blocker(2), edges({ 2: [3], 3: [2] }))).not.toThrow()
  })

  it('finds a cycle through a loop in the stored data', () => {
    expect(() => assertBlockerAllowed(task, blocker(2), edges({ 2: [3], 3: [2, 1] })))
      .toThrow('"T2" already depends on this task')
  })
})
