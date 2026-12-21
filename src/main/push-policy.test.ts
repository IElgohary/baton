import { expect, test } from 'vitest'
import { emitsChanged } from './push-policy'

test('reads never ask the renderer to refetch', () => {
  expect(emitsChanged('getLimits')).toBe(false)
  expect(emitsChanged('getBrowserState')).toBe(false)
  expect(emitsChanged('getBoardAnalytics')).toBe(false)
  expect(emitsChanged('listBoards')).toBe(false)
  expect(emitsChanged('listHarnesses')).toBe(false)
})

test('board mutations still emit the renderer-wide changed event', () => {
  expect(emitsChanged('moveTask')).toBe(true)
  expect(emitsChanged('saveSettings')).toBe(true)
  expect(emitsChanged('updateColumn')).toBe(true)
})

test('a limits refresh returns its own snapshot instead of emitting changed', () => {
  expect(emitsChanged('refreshLimits')).toBe(false)
})

test('browser mutations use browser pushes', () => {
  for (const name of ['browserNewTab', 'browserCloseTab', 'browserSelectTab', 'browserNavigate', 'browserBack', 'browserForward', 'browserReload']) {
    expect(emitsChanged(name), name).toBe(false)
  }
})
