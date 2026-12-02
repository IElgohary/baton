import { spawn } from 'node:child_process'
import { expect, test, vi } from 'vitest'
import type { Harness } from './harnesses/types'
import { startSession } from './session'

test("a harness's env reaches the session process", async () => {
  const h: Harness = {
    id: 'env', name: 'Env', bin: 'node', loginArgs: [], env: { BATON_TEST_ENV: 'yes' },
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', `process.stdin.once('data', () => console.log(process.env.BATON_TEST_ENV + ' [DONE]'))`],
    encodeTurn: (t) => t,
    parser: () => ({ line: (l) => [{ kind: 'turn_end', ok: true, response: l }] })
  }
  const s = startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read', firstTurn: 'go', maxTurns: 1,
    idleTimeoutMin: 1, spawn, onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {} })
  expect(await s.result).toEqual({ type: 'done', text: 'yes' })
})

test('a throwing onEvent callback does not crash the session', async () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const h: Harness = {
    id: 'boom', name: 'Boom', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', `process.stdin.once('data', () => console.log('ok [DONE]'))`],
    encodeTurn: (t) => t,
    parser: () => ({ line: (l) => [{ kind: 'turn_end', ok: true, response: l }] })
  }
  const s = startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read', firstTurn: 'go', maxTurns: 1,
    idleTimeoutMin: 1, spawn, onEvent: () => { throw new Error('boom') }, onSessionId: () => {}, onArtifact: () => {} })
  expect(await s.result).toEqual({ type: 'done', text: 'ok' })
  expect(err).toHaveBeenCalled() // the callback error was logged, not thrown
  err.mockRestore()
})

test('throwing onSessionId and onArtifact callbacks do not crash the session', async () => {
  const err = vi.spyOn(console, 'error').mockImplementation(() => {})
  const h: Harness = {
    id: 'boom2', name: 'Boom2', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', `process.stdin.once('data', () => { console.log('S s1'); console.log('ok <artifact name="a.md">hi</artifact> [DONE]') })`],
    encodeTurn: (t) => t,
    parser: () => ({
      line: (l) => l.startsWith('S ')
        ? [{ kind: 'session', id: l.slice(2) }]
        : [{ kind: 'turn_end', ok: true, response: l }]
    })
  }
  const s = startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read', firstTurn: 'go', maxTurns: 1,
    idleTimeoutMin: 1, spawn, onEvent: () => { throw new Error('boom') }, onSessionId: () => { throw new Error('boom') }, onArtifact: () => { throw new Error('boom') } })
  expect((await s.result).type).toBe('done')
  expect(err).toHaveBeenCalled()
  err.mockRestore()
})
