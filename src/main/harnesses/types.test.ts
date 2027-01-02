import { expect, test } from 'vitest'
import { supportedEffort, supportedTemperature } from './types'

test('supportedEffort: the chosen level only when the harness has effort levels', () => {
  expect(supportedEffort({ efforts: ['low', 'high'] }, 'm', 'high')).toBe('high')
  expect(supportedEffort({ efforts: ['low', 'high'] }, 'm', '')).toBe('')
  expect(supportedEffort({ efforts: ['low', 'high'] }, 'm', undefined)).toBe('')
  // no effort setting (absent or empty list): nothing is claimed, whatever was chosen
  expect(supportedEffort({}, 'm', 'high')).toBe('')
  expect(supportedEffort({ efforts: [] }, 'm', 'high')).toBe('')
  // the model's own levels, where the harness knows them
  const perModel = { efforts: ['low', 'high'], effortsOf: (model: string) => ({ none: [], some: ['low'] } as Record<string, string[]>)[model] }
  expect(['none', 'some', 'unknown'].map((model) => supportedEffort(perModel, model, 'high'))).toEqual(['', '', 'high'])
  expect(supportedEffort(perModel, 'some', 'low')).toBe('low')
})

test('supportedTemperature: the chosen value only when the harness accepts it', () => {
  const harness = { temperature: { min: 0, max: 2 } }
  expect(supportedTemperature(harness, 'm', 0)).toBe(0)
  expect(supportedTemperature(harness, 'm', 0.7)).toBe(0.7)
  expect(supportedTemperature(harness, 'm', 2)).toBe(2)
  expect(supportedTemperature(harness, 'm', undefined)).toBeUndefined()
  expect(supportedTemperature(harness, 'm', null)).toBeUndefined()
  expect(supportedTemperature(harness, 'm', NaN)).toBeUndefined()
  expect(supportedTemperature(harness, 'm', -0.1)).toBeUndefined()
  expect(supportedTemperature(harness, 'm', 2.1)).toBeUndefined()
  // no temperature setting: nothing is claimed, whatever was chosen
  expect(supportedTemperature({}, 'm', 0.7)).toBeUndefined()
  // the model rejects it
  expect(supportedTemperature({ ...harness, acceptsTemperature: (model) => model !== 'm' }, 'm', 0.7)).toBeUndefined()
  expect(supportedTemperature({ ...harness, acceptsTemperature: (model) => model !== 'm' }, 'n', 0)).toBe(0)
})
