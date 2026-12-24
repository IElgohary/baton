import { describe, expect, it } from 'vitest'
import type { Attention } from '../../shared/board/types'
import type { OverviewSection } from '../../shared/overview/types'
import { compareOverviewItems, sectionOf, SECTION_ORDER } from './sections'

const ATTENTION: (Attention | null)[] = [null, 'question', 'blocked', 'failed', 'done']

describe('sectionOf', () => {
  it('puts a card with a question or a block in "needs"', () => {
    expect(sectionOf({ kind: 'task', attention: 'question' })).toBe('needs')
    expect(sectionOf({ kind: 'task', attention: 'blocked' })).toBe('needs')
  })

  it('puts a failed card in "failed" and a finished card in "finished"', () => {
    expect(sectionOf({ kind: 'task', attention: 'failed' })).toBe('failed')
    expect(sectionOf({ kind: 'task', attention: 'done' })).toBe('finished')
  })

  it('puts a card without attention in "running"', () => {
    expect(sectionOf({ kind: 'task', attention: null })).toBe('running')
  })

  it('puts an epic with a question or a block in "needs" too', () => {
    expect(sectionOf({ kind: 'epic', attention: 'question' })).toBe('needs')
    expect(sectionOf({ kind: 'epic', attention: 'blocked' })).toBe('needs')
  })

  it('puts an epic with a failure or a finish in the same section as a card', () => {
    expect(sectionOf({ kind: 'epic', attention: 'failed' })).toBe('failed')
    expect(sectionOf({ kind: 'epic', attention: 'done' })).toBe('finished')
  })

  it('puts an epic without attention in "active", not "running"', () => {
    expect(sectionOf({ kind: 'epic', attention: null })).toBe('active')
  })

  it('covers every attention value for both kinds', () => {
    for (const attention of ATTENTION) {
      expect(SECTION_ORDER).toContain(sectionOf({ kind: 'task', attention }))
      expect(SECTION_ORDER).toContain(sectionOf({ kind: 'epic', attention }))
    }
  })
})

describe('compareOverviewItems', () => {
  const item = (section: OverviewSection, boardId: number, id: number) => ({ section, board: { id: boardId }, id })

  it('sorts by section first, then board id, then item id', () => {
    const items = [
      item('running', 1, 1),
      item('needs', 2, 1),
      item('active', 1, 3),
      item('needs', 1, 9),
      item('needs', 1, 2),
      item('failed', 1, 1),
      item('running', 1, 1)
    ]
    expect([...items].sort(compareOverviewItems)).toEqual([
      item('needs', 1, 2),
      item('needs', 1, 9),
      item('needs', 2, 1),
      item('failed', 1, 1),
      item('running', 1, 1),
      item('running', 1, 1),
      item('active', 1, 3)
    ])
  })

  it('keeps the order of equal items (the stable sort decides a task/epic tie)', () => {
    const a = { ...item('active', 1, 5), kind: 'epic' }
    const b = { ...item('active', 1, 5), kind: 'task' }
    expect([a, b].sort(compareOverviewItems)).toEqual([a, b])
    expect([b, a].sort(compareOverviewItems)).toEqual([b, a])
  })
})
