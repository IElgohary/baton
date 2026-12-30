import { expect, it } from 'vitest'
import { canonicalTrigger, isFanout, isVerifyColumn, runnerConfigs, validateTriggerShape } from './columns'

const trigger = { harness: 'h', model: '', permission: 'full' as const, prompt: 'p', onSuccess: null, onFailure: null }

it('a verify column is a ⚡ column named Verify… or Ad-hoc', () => {
  for (const name of ['Ad-hoc', 'adhoc', 'AD HOC'.replace(' ', '-'), 'Verify', 'Verification']) expect(isVerifyColumn({ name, trigger })).toBe(true)
  expect(isVerifyColumn({ name: 'Ad-hoc', trigger: null })).toBe(false) // no trigger: a card would never run there
  expect(isVerifyColumn({ name: 'Build', trigger })).toBe(false)
})

const agent = { harness: 'claude', model: 'opus', prompt: 'p', permission: 'read' as const, onSuccess: null, onFailure: null }
const json = (t: unknown) => JSON.stringify(t)

it('carries effort for one runner at the top level and inside runners', () => {
  expect(runnerConfigs({ ...agent, effort: 'high' })).toEqual([{ harness: 'claude', model: 'opus', prompt: 'p', effort: 'high' }])
  const group = { ...agent, runners: [{ harness: 'claude', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'codex', model: 'b', prompt: 'two' }] }
  expect(runnerConfigs(group)).toEqual([{ harness: 'claude', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'codex', model: 'b', prompt: 'two' }])
  expect(isFanout(group)).toBe(true)
})

it('canonical trigger mirrors the first runner, including its effort, and clears a stale top-level effort', () => {
  const group = canonicalTrigger({ ...agent, effort: 'max', runners: [{ harness: 'claude', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'codex', model: 'b', prompt: 'two', effort: 'high' }] })
  expect(group).toMatchObject({ harness: 'claude', model: 'a', prompt: 'one', effort: 'low', runners: [
    { harness: 'claude', model: 'a', prompt: 'one', effort: 'low' }, { harness: 'codex', model: 'b', prompt: 'two', effort: 'high' }] })
  const stale = canonicalTrigger({ ...agent, effort: 'max', runners: [{ harness: 'claude', model: 'a', prompt: 'one' }, { harness: 'codex', model: 'b', prompt: 'two' }] })
  expect(stale).not.toHaveProperty('effort')
  expect(stale.runners?.[0]).toEqual({ harness: 'claude', model: 'a', prompt: 'one' })
  const single = canonicalTrigger({ ...agent, effort: 'max' })
  expect(single.effort).toBe('max')
  expect(canonicalTrigger({ ...agent, effort: '' })).not.toHaveProperty('effort')
})

it('canonical trigger without effort keeps the same JSON as before effort existed', () => {
  const plain = { ...agent }
  expect(json(canonicalTrigger(plain))).toBe(json({ harness: 'claude', model: 'opus', prompt: 'p', permission: 'read', onSuccess: null, onFailure: null }))
  const group = { ...agent, runners: [{ harness: 'claude', model: 'a', prompt: 'one' }, { harness: 'codex', model: 'b', prompt: 'two' }] }
  expect(json(canonicalTrigger(group))).toBe(json({ harness: 'claude', model: 'a', prompt: 'one', permission: 'read', onSuccess: null, onFailure: null,
    runners: [{ harness: 'claude', model: 'a', prompt: 'one' }, { harness: 'codex', model: 'b', prompt: 'two' }] }))
  expect(json(canonicalTrigger({ ...agent, effort: '' }))).toBe(json(canonicalTrigger(plain)))
})

it('validation rejects invalid effort at the top level and inside runners', () => {
  for (const effort of ['--foo', 'a b', 42, null]) {
    expect(() => validateTriggerShape({ ...agent, effort })).toThrow(/Invalid effort/)
    expect(() => validateTriggerShape({ ...agent, runners: [{ harness: 'claude', model: '', prompt: 'one', effort }] })).toThrow(/Invalid effort/)
  }
  expect(() => validateTriggerShape({ ...agent, effort: 'high', runners: [{ harness: 'claude', model: '', prompt: 'one', effort: 'low' }] })).not.toThrow()
  expect(() => validateTriggerShape({ ...agent, effort: '' })).not.toThrow()
})

it('carries temperature for one runner at the top level and inside runners, and 0 is kept', () => {
  expect(runnerConfigs({ ...agent, temperature: 0 })).toEqual([{ harness: 'claude', model: 'opus', prompt: 'p', temperature: 0 }])
  const group = { ...agent, runners: [{ harness: 'claude', model: 'a', prompt: 'one', temperature: 0 }, { harness: 'codex', model: 'b', prompt: 'two', temperature: 0.7 }] }
  expect(runnerConfigs(group)).toEqual([{ harness: 'claude', model: 'a', prompt: 'one', temperature: 0 }, { harness: 'codex', model: 'b', prompt: 'two', temperature: 0.7 }])
  expect(isFanout({ ...agent, runners: group.runners })).toBe(true)
})

it('canonical trigger keeps a first-runner temperature of 0 and drops a stale top-level one', () => {
  const group = canonicalTrigger({ ...agent, temperature: 0.7, runners: [{ harness: 'claude', model: 'a', prompt: 'one', temperature: 0 }, { harness: 'codex', model: 'b', prompt: 'two' }] })
  expect(group).toMatchObject({ temperature: 0, runners: [{ harness: 'claude', model: 'a', prompt: 'one', temperature: 0 }, { harness: 'codex', model: 'b', prompt: 'two' }] })
  const stale = canonicalTrigger({ ...agent, temperature: 0.7, runners: [{ harness: 'claude', model: 'a', prompt: 'one' }, { harness: 'codex', model: 'b', prompt: 'two' }] })
  expect(stale).not.toHaveProperty('temperature')
  expect(canonicalTrigger({ ...agent, temperature: 0 }).temperature).toBe(0)
  expect(canonicalTrigger({ ...agent, temperature: 0.1, runners: [{ harness: 'claude', model: 'a', prompt: 'one', temperature: 0.3 }] }).temperature).toBe(0.3)
})

it('canonical trigger without temperature keeps the same JSON as before temperature existed', () => {
  const plain = canonicalTrigger({ ...agent })
  expect(json(canonicalTrigger({ ...agent, temperature: undefined }))).toBe(json(plain))
  expect(json(canonicalTrigger({ ...agent, runners: [{ harness: 'claude', model: 'a', prompt: 'one' }, { harness: 'codex', model: 'b', prompt: 'two' }] })))
    .not.toContain('temperature')
})

it('validation rejects invalid temperature at the top level and inside runners, including null', () => {
  for (const temperature of [-0.1, 2.01, NaN, Infinity, '0.1', null]) {
    expect(() => validateTriggerShape({ ...agent, temperature })).toThrow(/Invalid temperature/)
    expect(() => validateTriggerShape({ ...agent, runners: [{ harness: 'claude', model: '', prompt: 'one', temperature }] })).toThrow(/Invalid temperature/)
  }
  expect(() => validateTriggerShape({ ...agent, temperature: 0 })).not.toThrow()
  expect(() => validateTriggerShape({ ...agent, temperature: 2 })).not.toThrow()
  expect(() => validateTriggerShape({ ...agent, runners: [{ harness: 'claude', model: '', prompt: 'one', temperature: 0 }, { harness: 'claude', model: '', prompt: 'two' }] })).not.toThrow()
})
