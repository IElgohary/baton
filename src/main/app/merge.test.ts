import { describe, expect, it } from 'vitest'
import { mergeUnique } from './merge'

describe('mergeUnique', () => {
  it('merges domain method tables into one flat object, keeping every name', () => {
    const board = { listBoards: () => [1], getBoard: (id: number) => id }
    const settings = { getSettings: () => ({ ok: true }) }
    const merged = mergeUnique(board, settings)
    expect(Object.keys(merged)).toEqual(['listBoards', 'getBoard', 'getSettings'])
    expect(merged.getBoard(7)).toBe(7)
    expect(merged.listBoards()).toEqual([1])
  })

  it('throws when two domains claim the same method name', () => {
    const first = { listBoards: () => [] }
    const second = { getSettings: () => ({}), listBoards: () => [] }
    expect(() => mergeUnique(first, second)).toThrow('Duplicate API method "listBoards"')
  })

  it('throws for a duplicate even when both sides are empty tables except the name', () => {
    expect(() => mergeUnique({ x: 1 }, {}, { x: 2 })).toThrow('Duplicate API method "x"')
  })
})
