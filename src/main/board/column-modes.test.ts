import { describe, expect, it } from 'vitest'
import type { Trigger } from '../../shared/board/types'
import type { ColumnScript } from '../../shared/verification/types'
import { assertColumnModes } from './column-modes'

const trigger: Trigger = { harness: 'h', model: '', permission: 'read', prompt: 'p', onSuccess: null, onFailure: null }
const script: ColumnScript = { onSuccess: null, onFailure: null }

describe('assertColumnModes', () => {
  it('allows a plain column', () => {
    expect(() => assertColumnModes(null, null, false)).not.toThrow()
  })

  it('allows an agent column, even one that finishes on entry', () => {
    expect(() => assertColumnModes(trigger, null, false)).not.toThrow()
    expect(() => assertColumnModes(trigger, null, true)).not.toThrow()
  })

  it('allows a script column that does not finish on entry', () => {
    expect(() => assertColumnModes(null, script, false)).not.toThrow()
  })

  it('rejects a column that is both an agent and a script', () => {
    expect(() => assertColumnModes(trigger, script, false)).toThrow('A column cannot both run an agent and a script')
  })

  it('rejects a script column that finishes cards on entry', () => {
    expect(() => assertColumnModes(null, script, true)).toThrow('A script column cannot finish cards on entry')
  })

  it('checks the both-modes rule before the finish rule', () => {
    expect(() => assertColumnModes(trigger, script, true)).toThrow('A column cannot both run an agent and a script')
  })
})
