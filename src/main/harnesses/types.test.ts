import { expect, test } from 'vitest'
import { supportedEffort } from './types'

test('supportedEffort: the chosen level only when the harness has effort levels', () => {
  expect(supportedEffort({ efforts: ['low', 'high'] }, 'high')).toBe('high')
  expect(supportedEffort({ efforts: ['low', 'high'] }, '')).toBe('')
  expect(supportedEffort({ efforts: ['low', 'high'] }, undefined)).toBe('')
  // no effort setting (absent or empty list): nothing is claimed, whatever was chosen
  expect(supportedEffort({}, 'high')).toBe('')
  expect(supportedEffort({ efforts: [] }, 'high')).toBe('')
})
