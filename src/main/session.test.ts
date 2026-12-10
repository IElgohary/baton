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

import type { UsageObservation } from '../shared/analytics'
import { buildTicketChatAttribution } from '../shared/analytics'

/** A tiny harness that emits scripted usage lines and then a turn end. */
function usageHarness(script: string): Harness {
  return {
    id: 'usage', name: 'Usage', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', script],
    encodeTurn: (t) => t,
    parser: () => ({
      line(l) {
        const e = JSON.parse(l)
        if (e.t === 'session') return [{ kind: 'session', id: e.id }]
        if (e.t === 'usage') return [{ kind: 'usage', usage: e.usage }]
        return [{ kind: 'turn_end', ok: true, response: e.v ?? 'ok' }]
      }
    })
  }
}

const usageEvent = (overrides: Record<string, unknown> = {}) => ({
  eventId: 'u-1',
  sessionId: null,
  observedAt: null,
  durationMs: null,
  tokens: { input: 10, output: 5, cache_read: 0, cache_write: null, reasoning: null },
  charge: { amount: 0.01, currency: 'USD', source: 'harness' },
  model: { provider: 'anthropic', requestedModel: null, resolvedModel: 'claude-opus-4-5' },
  semantics: 'incremental',
  billingBasis: 'metered',
  ...overrides
})

const waitUntil = async (done: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 10))
  }
}

test('usage is persisted immediately, before the turn ends', async () => {
  const observations: UsageObservation[] = []
  const events: string[] = []
  let finished = false
  const h = usageHarness(`
    process.stdin.once('data', () => {
      console.log(JSON.stringify({ t: 'session', id: 's-live' }))
      console.log(JSON.stringify({ t: 'usage', usage: ${JSON.stringify(usageEvent())} }))
      setTimeout(() => console.log(JSON.stringify({ t: 'end', v: '[DONE]' })), 400)
    })
  `)
  const s = startSession({
    harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read',
    firstTurn: 'go', maxTurns: 1, idleTimeoutMin: 1, spawn,
    onEvent: (e) => events.push(e.kind), onSessionId: () => {}, onArtifact: () => {},
    usage: {
      attribution: buildTicketChatAttribution({ boardId: 1, taskId: 2, trigger: 'column_trigger' }),
      runId: 7,
      requestedModel: 'opus',
      harnessVersion: '1.2.3',
      allocateAttempt: () => 1,
      onObservation: (o) => observations.push(o)
    }
  })
  await waitUntil(() => observations.length === 1)
  expect(finished).toBe(false) // the turn has not ended yet
  expect(events).not.toContain('usage') // usage is accounting data, not a transcript event
  expect(await s.result).toEqual({ type: 'done', text: '' })
  finished = true
  expect(observations[0]).toMatchObject({
    event: 'usage_observation',
    identity: { eventId: 'u-1', sessionId: 's-live', runId: 7, attempt: 1 },
    attribution: { kind: 'ticket_chat', boardId: 1, taskId: 2, trigger: 'column_trigger' },
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: { input: 10, output: 5, cache_read: 0, cache_write: null, reasoning: null },
    charge: { amount: 0.01, currency: 'USD', source: 'harness' },
    billingBasis: 'metered',
    semantics: 'incremental',
    harness: { id: 'usage', version: '1.2.3' }
  })
  expect(observations[0].timestamps.observedAt).toBe(observations[0].timestamps.sessionStartedAt)
  expect(observations[0].timestamps.sessionStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
})

test('usage enrichment uses the harness session id and allocates the attempt only once per process', async () => {
  const observations: UsageObservation[] = []
  const allocated: (string | null)[] = []
  const h = usageHarness(`
    process.stdin.once('data', () => {
      console.log(JSON.stringify({ t: 'session', id: 's-enrich' }))
      console.log(JSON.stringify({ t: 'usage', usage: ${JSON.stringify(usageEvent({ eventId: 'u-1' }))} }))
      console.log(JSON.stringify({ t: 'usage', usage: ${JSON.stringify(usageEvent({ eventId: 'u-2', sessionId: 'payload-session' }))} }))
      console.log(JSON.stringify({ t: 'end', v: '[DONE]' }))
    })
  `)
  const s = startSession({
    harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read',
    firstTurn: 'go', maxTurns: 1, idleTimeoutMin: 1, spawn,
    onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {},
    usage: {
      attribution: buildTicketChatAttribution({ boardId: 1, taskId: 2, trigger: 'answer' }),
      runId: null,
      requestedModel: '',
      allocateAttempt: (id) => { allocated.push(id); return 4 },
      onObservation: (o) => observations.push(o)
    }
  })
  await s.result
  expect(allocated).toEqual(['s-enrich']) // the learned session id wins over the payload's fallback
  expect(observations.map((o) => o.identity.sessionId)).toEqual(['s-enrich', 's-enrich'])
  expect(observations.map((o) => o.identity.attempt)).toEqual([4, 4])
  expect(observations.map((o) => o.identity.runId)).toEqual([null, null])
  expect(observations[0].model.requestedModel).toBeNull() // '' normalizes to null
  expect(new Set(observations.map((o) => o.identity.eventId)).size).toBe(2)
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
