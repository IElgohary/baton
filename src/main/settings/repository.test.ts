import { expect, test } from 'vitest'
import { createDb } from '../app/db'
import { setup } from '../../../test/db-helpers'

test('settings saved before notification switches existed get them all on', () => {
  const db = createDb(':memory:')
  expect(db.getSettings().browserEnabled).toBe(true)
  db.saveSettings({ maxConcurrency: 2, idleTimeoutMin: 5, maxTurns: 4, binPaths: {} })
  expect(db.getSettings().browserEnabled).toBe(true)
  expect(db.getSettings().notifications).toEqual({ question: true, done: true, failed: true, finished: true, epic: true, blocked: true })
  db.saveSettings({ notifications: { done: false } as never })
  expect(db.getSettings().notifications).toEqual({ question: true, done: false, failed: true, finished: true, epic: true, blocked: true })
})

test('getSettings defaults maxFailureBounces to 3 on fresh and legacy databases', () => {
  const { db } = setup()
  expect(db.getSettings().maxFailureBounces).toBe(3)
  db.saveSettings({ maxConcurrency: 2, idleTimeoutMin: 5, maxTurns: 4, binPaths: {}, notifications: { question: true, done: true, failed: true, finished: true } } as never)
  expect(db.getSettings().maxFailureBounces).toBe(3)
})
