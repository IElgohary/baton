import { spawn } from 'node:child_process'
import { expect, test } from 'vitest'
import type { Harness, ParsedEvent } from './harnesses/types'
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

test('a parser can queue a turn until the session knows where to send it', async () => {
  // Like Codex: the turn needs the session id that a startup reply carries, so parser.turn() returns [] at first.
  const CLI = `
    let buf = '', ready = false
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', (c) => {
      buf += c
      const lines = buf.split('\\n'); buf = lines.pop()
      for (const l of lines) {
        const m = JSON.parse(l)
        if (m.method === 'ready') { ready = true; console.log(JSON.stringify({ ready: true })) }
        else if (m.method === 'turn') console.log(JSON.stringify({ turn: m.text }))
      }
    })
  `
  const seenOpts: unknown[] = []
  const h: Harness = {
    id: 'queued', name: 'Queued', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: (o) => (seenOpts.push(o), ['-e', CLI]),
    parser: (o) => {
      seenOpts.push(o)
      let ready = false
      const queued: string[] = []
      return {
        startup: [JSON.stringify({ method: 'ready' })],
        turn(text) {
          if (!ready) { queued.push(text); return [] }
          return [JSON.stringify({ method: 'turn', text })]
        },
        line(l): ParsedEvent[] {
          const e = JSON.parse(l)
          if (e.ready) {
            ready = true
            return [{ kind: 'session', id: 's1' }, ...queued.map((text): ParsedEvent => ({ kind: 'reply', line: JSON.stringify({ method: 'turn', text }) }))]
          }
          return [{ kind: 'turn_end', ok: true, response: e.turn + ' [DONE]' }]
        }
      }
    }
  }
  const ids: string[] = []
  const s = startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: 'm1', permission: 'read', firstTurn: 'go', maxTurns: 1,
    idleTimeoutMin: 1, spawn, onEvent: () => {}, onSessionId: (id) => ids.push(id), onArtifact: () => {} })
  expect(await s.result).toEqual({ type: 'done', text: 'go' })
  expect(ids).toEqual(['s1'])
  expect(seenOpts).toEqual([{ model: 'm1', permission: 'read', resume: undefined }, { model: 'm1', permission: 'read', resume: undefined }])
})
