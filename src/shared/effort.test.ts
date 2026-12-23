import { expect, it } from 'vitest'
import { effectiveEffort, isEffort, modelLabel } from './effort'

it('isEffort accepts the empty default and plain level names, including levels no list names', () => {
  for (const v of ['', 'low', 'high', 'xhigh', 'max', 'extra-high', 'level_9', 'Medium', 'a', 'a'.repeat(32)]) {
    expect(isEffort(v)).toBe(true)
  }
})

it('isEffort rejects anything that could read as a flag, contain spaces or not be a string', () => {
  for (const v of ['--foo', '-x', 'a b', 'high ', ' high', 'high\n', '9lives', '_low', 'a'.repeat(33), 'hi;rm', 42, null, undefined, {}, ['high']]) {
    expect(isEffort(v)).toBe(false)
  }
})

it('modelLabel names the default model and shows effort only when set', () => {
  expect(modelLabel('opus', 'high')).toBe('opus · high effort')
  expect(modelLabel('opus', '')).toBe('opus')
  expect(modelLabel('opus', undefined)).toBe('opus')
  expect(modelLabel('', 'low')).toBe('default model · low effort')
  expect(modelLabel('', '')).toBe('default model')
})

it('effectiveEffort prefers the card, then the trigger on the same harness, else the harness default', () => {
  const trigger = { harness: 'claude', effort: 'low' }
  expect(effectiveEffort({ effort: 'high' }, trigger, 'codex')).toBe('high')
  expect(effectiveEffort({ effort: null }, trigger, 'claude')).toBe('low')
  expect(effectiveEffort({ effort: null }, trigger, 'codex')).toBe('')
  expect(effectiveEffort({ effort: null }, { harness: 'claude' }, 'claude')).toBe('')
  expect(effectiveEffort({ effort: null }, null, 'claude')).toBe('')
  expect(effectiveEffort({ effort: null }, undefined, 'claude')).toBe('')
  expect(effectiveEffort({ effort: '' }, trigger, 'claude')).toBe('low') // an empty card value counts as not set
})
