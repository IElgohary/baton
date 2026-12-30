import { expect, test } from 'vitest'
import { supportedEffort, supportedTemperature } from './types'

test('supportedEffort: the chosen level only when the harness has effort levels', () => {
  expect(supportedEffort({ efforts: ['low', 'high'] }, 'high')).toBe('high')
  expect(supportedEffort({ efforts: ['low', 'high'] }, '')).toBe('')
  expect(supportedEffort({ efforts: ['low', 'high'] }, undefined)).toBe('')
  // no effort setting (absent or empty list): nothing is claimed, whatever was chosen
  expect(supportedEffort({}, 'high')).toBe('')
  expect(supportedEffort({ efforts: [] }, 'high')).toBe('')
})

test('supportedTemperature: the chosen value only when the harness accepts it', () => {
  const harness = { temperature: { min: 0, max: 2 } }
  expect(supportedTemperature(harness, 0)).toBe(0)
  expect(supportedTemperature(harness, 0.7)).toBe(0.7)
  expect(supportedTemperature(harness, 2)).toBe(2)
  for (const value of [undefined, null, NaN, -0.1, 2.1]) expect(supportedTemperature(harness, value)).toBeUndefined()
  // no temperature setting: nothing is claimed, whatever was chosen
  expect(supportedTemperature({}, 0.7)).toBeUndefined()
})
