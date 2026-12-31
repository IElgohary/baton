import { expect, it } from 'vitest'
import { TEMPERATURE_MAX, TEMPERATURE_MIN, TEMPERATURE_PRESETS, effectiveTemperature, formatTemperature, isTemperature } from './temperature'

it('the range is 0 to 2', () => {
  expect([TEMPERATURE_MIN, TEMPERATURE_MAX]).toEqual([0, 2])
})

it('isTemperature accepts finite numbers from 0 to 2 inclusive, 0 included', () => {
  for (const v of [0, 0.1, 1, 2]) expect(isTemperature(v)).toBe(true)
})

it('isTemperature rejects out-of-range, non-finite and non-number values', () => {
  for (const v of [-0.1, 2.01, NaN, Infinity, -Infinity, '0.1', '0', null, undefined, true, {}, [0]]) {
    expect(isTemperature(v)).toBe(false)
  }
})

it('presets are the four goal-based values, each a valid temperature', () => {
  expect(TEMPERATURE_PRESETS.map((p) => p.value)).toEqual([0, 0.1, 0.3, 0.7])
  expect(TEMPERATURE_PRESETS.map((p) => p.label)).toEqual(['Deterministic', 'Strict', 'Balanced', 'Exploratory'])
  for (const p of TEMPERATURE_PRESETS) {
    expect(isTemperature(p.value)).toBe(true)
    expect(p.recommendation).not.toBe('')
  }
})

it('effectiveTemperature prefers the card, and a card value of 0 overrides the trigger', () => {
  const trigger = { harness: 'opencode', temperature: 0.7 }
  expect(effectiveTemperature({ temperature: 0 }, trigger, 'opencode')).toBe(0)
  expect(effectiveTemperature({ temperature: 0.1 }, trigger, 'opencode')).toBe(0.1)
})

it('effectiveTemperature inherits when the card is null or undefined', () => {
  const trigger = { harness: 'opencode', temperature: 0.3 }
  expect(effectiveTemperature({ temperature: null }, trigger, 'opencode')).toBe(0.3)
  expect(effectiveTemperature({}, trigger, 'opencode')).toBe(0.3)
})

it('effectiveTemperature inherits a trigger value of 0', () => {
  expect(effectiveTemperature({ temperature: null }, { harness: 'opencode', temperature: 0 }, 'opencode')).toBe(0)
})

it('effectiveTemperature gives undefined on a harness mismatch, with no trigger, or with no trigger value', () => {
  const trigger = { harness: 'opencode', temperature: 0.3 }
  expect(effectiveTemperature({ temperature: null }, trigger, 'claude')).toBeUndefined()
  expect(effectiveTemperature({ temperature: null }, null, 'opencode')).toBeUndefined()
  expect(effectiveTemperature({ temperature: null }, undefined, 'opencode')).toBeUndefined()
  expect(effectiveTemperature({ temperature: null }, { harness: 'opencode' }, 'opencode')).toBeUndefined()
})

it('effectiveTemperature applies a card value even when the harness does not match the trigger', () => {
  expect(effectiveTemperature({ temperature: 0.7 }, { harness: 'opencode', temperature: 0.3 }, 'claude')).toBe(0.7)
})

it('formatTemperature shows integers with one decimal place and other values as they are', () => {
  expect(formatTemperature(0)).toBe('0.0')
  expect(formatTemperature(1)).toBe('1.0')
  expect(formatTemperature(2)).toBe('2.0')
  expect(formatTemperature(0.1)).toBe('0.1')
  expect(formatTemperature(0.25)).toBe('0.25')
})

it('formatTemperature is empty for null and undefined', () => {
  expect(formatTemperature(null)).toBe('')
  expect(formatTemperature(undefined)).toBe('')
})
