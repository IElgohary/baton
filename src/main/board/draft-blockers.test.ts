import { describe, expect, it } from 'vitest'
import { draftBlockers } from './draft-blockers'

describe('draftBlockers', () => {
  it('keeps an earlier task in the draft', () => {
    expect(draftBlockers([0], 1)).toEqual([0])
  })

  it('drops a task blocking itself', () => {
    expect(draftBlockers([2], 2)).toEqual([])
  })

  it('drops a later task', () => {
    expect(draftBlockers([3], 2)).toEqual([])
  })

  it('drops a negative index', () => {
    expect(draftBlockers([-1], 2)).toEqual([])
  })

  it('drops a non-integer index', () => {
    expect(draftBlockers([0.5, NaN], 2)).toEqual([])
  })

  it('keeps each earlier blocker once, in first-seen order', () => {
    expect(draftBlockers([2, 0, 2, 1, 0], 3)).toEqual([2, 0, 1])
  })

  it('keeps only the valid entries of a mixed list', () => {
    expect(draftBlockers([1, 3, -2, 0, 2.5], 2)).toEqual([1, 0])
  })
})
