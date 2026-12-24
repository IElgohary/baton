import { expect, it } from 'vitest'
import { isVerifyColumn } from './columns'

const trigger = { harness: 'h', model: '', permission: 'full' as const, prompt: 'p', onSuccess: null, onFailure: null }

it('a verify column is a ⚡ column named Verify… or Ad-hoc', () => {
  for (const name of ['Ad-hoc', 'adhoc', 'AD HOC'.replace(' ', '-'), 'Verify', 'Verification']) expect(isVerifyColumn({ name, trigger })).toBe(true)
  expect(isVerifyColumn({ name: 'Ad-hoc', trigger: null })).toBe(false) // no trigger: a card would never run there
  expect(isVerifyColumn({ name: 'Build', trigger })).toBe(false)
})
