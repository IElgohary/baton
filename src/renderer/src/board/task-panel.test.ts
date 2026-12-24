// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest'
import { closesPanel } from './task-panel'

describe('closesPanel', () => {
  const el = (matches: string[] = []) => ({ closest: (sel: string) => (sel.split(', ').some((s) => matches.includes(s)) ? {} : null) }) as unknown as Element
  const panel = (inside: Element | null) => ({ contains: (n: Node | null) => n === inside })

  it('closes on a press outside the panel, but not inside it, on a card, or in a dialog on top', () => {
    const board = el()
    expect(closesPanel(board, panel(null))).toBe(true)
    const field = el()
    expect(closesPanel(field, panel(field))).toBe(false)
    expect(closesPanel(el(['[data-card]']), panel(null))).toBe(false) // switches to that card instead
    expect(closesPanel(el(['[aria-modal="true"]']), panel(null))).toBe(false)
    expect(closesPanel(null, panel(null))).toBe(false)
  })
})
