import { describe, expect, it } from 'vitest'
import type { TaskStatus } from '../../shared/board/types'
import { assertStatusChange } from './task-status'

const STATUSES: TaskStatus[] = ['idle', 'queued', 'running', 'waiting', 'succeeded', 'failed', 'blocked']

// The lifecycle, written out: every change the runner, recovery and the user may make.
const ALLOWED: [TaskStatus, TaskStatus][] = [
  ['idle', 'queued'],
  ['queued', 'queued'], ['queued', 'running'], ['queued', 'idle'], ['queued', 'blocked'],
  ['running', 'queued'], ['running', 'idle'], ['running', 'waiting'], ['running', 'succeeded'], ['running', 'failed'], ['running', 'blocked'],
  ['waiting', 'queued'], ['waiting', 'idle'], ['waiting', 'failed'],
  ['succeeded', 'queued'],
  ['failed', 'queued'],
  ['blocked', 'queued'], ['blocked', 'idle'], ['blocked', 'failed']
]

describe('assertStatusChange', () => {
  it('has 19 allowed changes out of 49 pairs', () => {
    expect(ALLOWED).toHaveLength(19)
    expect(STATUSES.length * STATUSES.length).toBe(49)
  })

  for (const from of STATUSES) {
    for (const to of STATUSES) {
      const allowed = ALLOWED.some(([a, b]) => a === from && b === to)
      it(`${allowed ? 'allows' : 'rejects'} ${from} → ${to}`, () => {
        if (allowed) {
          expect(() => assertStatusChange(7, from, to)).not.toThrow()
        } else {
          expect(() => assertStatusChange(7, from, to)).toThrow(`Task 7: status can't change ${from} → ${to}`)
        }
      })
    }
  }
})
