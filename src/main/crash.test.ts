import { expect, test, vi } from 'vitest'
import { onProcessError } from './crash'

test('a started app logs and survives uncaught errors', () => {
  const log = vi.fn()
  const exit = vi.fn()
  expect(onProcessError('uncaughtException', new Error('x'), { started: true, log, exit })).toBe('handled')
  expect(log).toHaveBeenCalled()
  expect(exit).not.toHaveBeenCalled()
})

test('an unhandled rejection after startup is also contained', () => {
  const log = vi.fn()
  const exit = vi.fn()
  expect(onProcessError('unhandledRejection', new Error('x'), { started: true, log, exit })).toBe('handled')
  expect(log).toHaveBeenCalled()
  expect(exit).not.toHaveBeenCalled()
})

test('a startup error is fatal', () => {
  const log = vi.fn()
  const exit = vi.fn()
  expect(onProcessError('unhandledRejection', new Error('x'), { started: false, log, exit })).toBe('fatal')
  expect(exit).toHaveBeenCalledWith(1)
})
