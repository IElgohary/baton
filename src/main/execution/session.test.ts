import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { UsageObservation } from '../../shared/usage/observations'
import { buildTicketChatAttribution } from '../../shared/usage/observations'
import { createDb } from '../app/db'
import { codex } from '../harnesses/codex'
import type { Harness, ParsedEvent } from '../harnesses/types'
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
  expect(seenOpts).toEqual([{ model: 'm1', permission: 'read', resume: undefined, cwd: process.cwd() }, { model: 'm1', permission: 'read', resume: undefined, cwd: process.cwd() }])
})

/* ---------------------------------------------------------------------------------------------------------
 * Codex usage, end to end: the real adapter's parser, a scripted `codex app-server` process, real storage
 * ------------------------------------------------------------------------------------------------------ */

const CODEX_THREAD = '01a26167-81ba-7282-8ab5-7c392b22e1cc'

function fixtureLines(name: string): string[] {
  return readFileSync(join(__dirname, '../../../test/fixtures', name), 'utf8').split('\n').filter(Boolean)
}

/** The Codex adapter driving a process that just replays captured `codex app-server` stdout. */
function codexReplay(lines: string[]): Harness {
  const script = `
    const lines = ${JSON.stringify(lines)}
    let sent = false
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', () => { if (sent) return; sent = true; for (const l of lines) console.log(l) })
    process.stdin.on('end', () => process.exit(0))
  `
  return { ...codex, sessionArgs: () => ['-e', script] }
}

function codexSetup() {
  const db = createDb(':memory:')
  // The captured streams predate this test run; collection must already be active when they were observed.
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  const boardId = db.createBoard('b', '/repo', 'main', 'codex')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'x')
  return { db, boardId, taskId }
}

function startCodex(o: {
  db: ReturnType<typeof createDb>
  lines: string[]
  boardId: number
  taskId: number
  runId?: number | null
  requestedModel?: string
  resume?: string
  seen?: UsageObservation[]
}) {
  const seen = o.seen ?? []
  return startSession({
    harness: codexReplay(o.lines), bin: process.execPath, cwd: process.cwd(), model: o.requestedModel ?? 'gpt-6.1-terra',
    permission: 'read', resume: o.resume, firstTurn: 'go', maxTurns: 1, idleTimeoutMin: 1, spawn,
    onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {},
    usage: {
      attribution: buildTicketChatAttribution({ boardId: o.boardId, taskId: o.taskId, epicId: 9, trigger: 'column_trigger' }),
      runId: o.runId ?? 42,
      requestedModel: o.requestedModel ?? 'gpt-6.1-terra',
      harnessVersion: 'codex-cli 0.175.0',
      allocateAttempt: (sessionId) => o.db.allocateUsageAttempt(sessionId),
      onObservation: (observation) => { seen.push(observation); o.db.recordUsageObservation(observation) }
    }
  }).result
}

test('Codex usage: persisted with ticket/run/attempt attribution, the requested model, harness and token categories', async () => {
  const { db, boardId, taskId } = codexSetup()
  await startCodex({ db, lines: fixtureLines('codex-usage.jsonl'), boardId, taskId, requestedModel: 'gpt-6.1-terra' })

  const stored = db.usageObservationsForTicket(taskId)
  expect(stored).toHaveLength(2) // one per completed turn
  expect(stored[0]).toMatchObject({
    identity: { sessionId: CODEX_THREAD, runId: 42, attempt: 1 },
    attribution: { kind: 'ticket_chat', boardId, taskId, epicId: 9, trigger: 'column_trigger' },
    model: { provider: 'openai', requestedModel: 'gpt-6.1-terra', resolvedModel: 'gpt-6.1-terra' },
    tokens: { input: 1444, output: 5, cache_read: 11904, cache_write: 0, reasoning: 0 },
    semantics: 'cumulative',
    charge: null,
    billingBasis: 'unknown',
    harness: { id: 'codex', version: 'codex-cli 0.175.0' },
    timestamps: { observedAt: '2026-12-10T19:21:48.000Z', durationMs: 5112 }
  })
  expect(stored[0].identity.eventId).toMatch(/^codex:/)
  expect(stored[1].tokens).toMatchObject({ input: 1627, output: 10, cache_read: 25088 })
  expect(stored[0].countedTokens).toEqual(stored[0].tokens) // a fresh session starts at its first total
  db.close()
})

test('Codex usage: the same event twice is stored once and never double-counts tokens', async () => {
  const { db, boardId, taskId } = codexSetup()
  const lines = fixtureLines('codex-usage.jsonl')
  const firstTurn = lines.slice(0, lines.findIndex((l) => JSON.parse(l).method === 'turn/completed') + 1)
  const turnLines = firstTurn.slice(firstTurn.findIndex((l) => JSON.parse(l).method === 'turn/started'))
  await startCodex({ db, lines: [...firstTurn, ...turnLines], boardId, taskId }) // turn 1 replayed verbatim

  const stored = db.usageObservationsForTicket(taskId)
  expect(stored).toHaveLength(1)
  expect(stored[0].tokens).toEqual({ input: 1444, output: 5, cache_read: 11904, cache_write: 0, reasoning: 0 })
  expect(stored[0].countedTokens).toEqual(stored[0].tokens)
  expect(stored[0].charge).toBeNull()
  db.close()
})

test('Codex usage: resuming the thread increments the attempt and counts only the new total', async () => {
  const { db, boardId, taskId } = codexSetup()
  await startCodex({ db, lines: fixtureLines('codex-usage.jsonl'), boardId, taskId })
  const seen: UsageObservation[] = []
  await startCodex({ db, lines: fixtureLines('codex-usage-resume.jsonl'), boardId, taskId, resume: CODEX_THREAD, seen })

  expect(seen).toHaveLength(1) // the replayed pre-resume snapshot is not a new observation
  expect(seen[0].identity).toMatchObject({ sessionId: CODEX_THREAD, attempt: 2 })
  expect(seen[0].model.requestedModel).toBe('gpt-6.1-terra')

  const stored = db.usageObservationsForTicket(taskId)
  expect(stored).toHaveLength(3)
  expect(stored.map((o) => o.identity.attempt)).toEqual([1, 1, 2])
  expect(new Set(stored.map((o) => o.identity.sessionId))).toEqual(new Set([CODEX_THREAD]))
  // The baseline survives the resume: only 40116 − 26725 counts, category by category.
  expect(stored[2].tokens).toMatchObject({ input: 1829, output: 15, cache_read: 38272 })
  expect(stored[2].countedTokens).toEqual({ input: 202, output: 5, cache_read: 13184, cache_write: 0, reasoning: 0 })
  expect(stored[2].tokens).not.toEqual(stored[2].countedTokens)
  db.close()
})

test('Codex usage: fields the harness does not report persist as null, not as placeholder strings', async () => {
  const { db, boardId, taskId } = codexSetup()
  const thread = '01a26170-0000-7000-8000-000000000000'
  await startCodex({ db, boardId, taskId, requestedModel: 'gpt-x', lines: [
    JSON.stringify({ id: 'thread', result: { thread: { id: thread } } }), // no modelProvider / model
    JSON.stringify({ method: 'turn/started', params: { threadId: thread, turn: { id: 'turn-1' } } }),
    JSON.stringify({ method: 'item/completed', params: { threadId: thread, item: { type: 'agentMessage', id: 'm1', text: '[DONE]' } } }),
    JSON.stringify({ method: 'thread/tokenUsage/updated', params: {
      threadId: thread, turnId: 'turn-1',
      tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 0, cacheWriteInputTokens: 0 }, last: null, modelContextWindow: null }
    } }),
    JSON.stringify({ method: 'turn/completed', params: { threadId: thread, turn: {
      id: 'turn-1', status: 'completed', error: null, startedAt: null, completedAt: null, durationMs: null
    } } })
  ] })

  const [stored] = db.usageObservationsForTicket(taskId)
  expect(stored.model).toEqual({ provider: null, requestedModel: 'gpt-x', resolvedModel: null })
  expect(stored.tokens).toEqual({ input: 6, output: 0, cache_read: 4, cache_write: 0, reasoning: null })
  expect(stored.charge).toBeNull()
  expect(stored.billingBasis).toBe('unknown')
  expect(stored.timestamps.durationMs).toBeNull()
  // No completedAt: the session's stable process start is used, never a random "now".
  expect(stored.timestamps.observedAt).toBe(stored.timestamps.sessionStartedAt)
  db.close()
})

test('Codex usage: a completed turn with no usage payload records nothing', async () => {
  const { db, boardId, taskId } = codexSetup()
  await startCodex({ db, lines: fixtureLines('codex-usage-missing.jsonl'), boardId, taskId })
  expect(db.usageObservationsForTicket(taskId)).toEqual([])
  expect(db.listUsageCheckpoints()).toEqual([])
  db.close()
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

test('the chosen effort reaches both sessionArgs and the parser; an unset effort is undefined in both', async () => {
  const seen: Array<{ step: 'args' | 'parser'; effort: string | undefined }> = []
  const h: Harness = {
    id: 'effort', name: 'Effort', bin: 'node', loginArgs: [], efforts: ['low', 'high'],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: (o) => (seen.push({ step: 'args', effort: o.effort }), ['-e', `process.stdin.once('data', () => console.log('ok [DONE]'))`]),
    encodeTurn: (t) => t,
    parser: (o) => (seen.push({ step: 'parser', effort: o.effort }), { line: (l) => [{ kind: 'turn_end', ok: true, response: l }] })
  }
  const run = (effort?: string) => startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: 'm', effort, permission: 'read',
    firstTurn: 'go', maxTurns: 1, idleTimeoutMin: 1, spawn, onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {} }).result
  await run('high')
  await run(undefined)
  // the parser is built first, then the process arguments; both see the same effort
  expect(seen).toEqual([
    { step: 'parser', effort: 'high' }, { step: 'args', effort: 'high' },
    { step: 'parser', effort: undefined }, { step: 'args', effort: undefined }
  ])
})

test('the chosen temperature reaches both sessionArgs and the parser, including 0; an unset temperature is undefined in both', async () => {
  const seen: Array<{ step: 'args' | 'parser'; temperature: number | undefined }> = []
  const h: Harness = {
    id: 'temperature', name: 'Temperature', bin: 'node', loginArgs: [], temperature: { min: 0, max: 2 },
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: (o) => (seen.push({ step: 'args', temperature: o.temperature }), ['-e', `process.stdin.once('data', () => console.log('ok [DONE]'))`]),
    encodeTurn: (t) => t,
    parser: (o) => (seen.push({ step: 'parser', temperature: o.temperature }), { line: (l) => [{ kind: 'turn_end', ok: true, response: l }] })
  }
  const run = (temperature?: number) => startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: 'm', temperature, permission: 'read',
    firstTurn: 'go', maxTurns: 1, idleTimeoutMin: 1, spawn, onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {} }).result
  await run(0)
  await run(undefined)
  // the parser is built first, then the process arguments; both see the same temperature
  expect(seen).toEqual([
    { step: 'parser', temperature: 0 }, { step: 'args', temperature: 0 },
    { step: 'parser', temperature: undefined }, { step: 'args', temperature: undefined }
  ])
})

test.each([true, false])('interrupted turns retain streamed artifacts only for history (%s)', async (keepArtifactHistory) => {
  const saved: { name: string; content: string }[] = []
  let receivedClosingTag = false
  const h: Harness = {
    id: 'interrupted', name: 'Interrupted', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', `process.stdin.once('data', () => { console.log('<artifact name="epic.md">draft</arti'); console.log('fact>'); setInterval(() => {}, 1000) })`],
    encodeTurn: (t) => t,
    parser: () => ({ line: (text) => [{ kind: 'text', text }] })
  }
  const session = startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read', firstTurn: 'go', maxTurns: 1,
    idleTimeoutMin: 1, spawn, keepArtifactHistory,
    onEvent: (event) => { if (event.kind === 'text' && event.text === 'fact>') receivedClosingTag = true },
    onSessionId: () => {}, onArtifact: (a) => saved.push(a) })
  await waitUntil(() => receivedClosingTag)
  expect(saved).toEqual([])
  session.kill('stopped')
  expect(await session.result).toEqual({ type: 'failed', text: 'stopped' })
  expect(saved).toEqual(keepArtifactHistory ? [{ name: 'epic.md', content: 'draft' }] : [])
})

test.each([true, false])('terminal replies after Stop save artifacts only for history (%s)', async (keepArtifactHistory) => {
  const saved: string[] = []
  let ready = false
  const harness: Harness = {
    id: 'late', name: 'Late reply', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', `
      process.stdin.once('data', () => {
        process.on('SIGTERM', () => {
          process.stdout.write('final <artifact name="epic.md">final only</artifact> [DONE]', () => process.exit(0))
        })
        console.log('<artifact name="epic.md">streamed</artifact>')
        setInterval(() => {}, 1000)
      })
    `],
    encodeTurn: (text) => text,
    parser: () => ({
      line: (line) => line.startsWith('final ')
        ? [{ kind: 'turn_end', ok: true, response: line }]
        : [{ kind: 'text', text: line }]
    })
  }
  const onDone = vi.fn(() => null)
  const session = startSession({ harness, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read',
    firstTurn: 'go', maxTurns: 2, idleTimeoutMin: 1, spawn, keepArtifactHistory, onDone,
    onEvent: (event) => { if (event.kind === 'text') ready = true },
    onSessionId: () => {}, onArtifact: (a) => saved.push(a.content) })
  await waitUntil(() => ready)
  session.kill('stopped')
  expect(await session.result).toEqual({ type: 'failed', text: 'stopped' })
  expect(saved).toEqual(keepArtifactHistory ? ['streamed', 'final only'] : [])
  expect(onDone).not.toHaveBeenCalled()
})

test.each([['full', true, 'accept'], ['full', false, 'decline'], ['full', null, 'cancel'], ['read', true, 'blocked']] as const)(
  'Computer Use replies over the live Codex connection (%s, allow=%s)',
  async (permission, allow, action) => {
    const calls: string[] = []
    const harness: Harness = {
      ...codex,
      sessionArgs: () => ['-e', `
        const id = 'computer:1'
        require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
          const msg = JSON.parse(line)
          if (msg.id === 'thread') console.log(JSON.stringify({ id: 'thread', result: { thread: { id: 't' } } }))
          if (msg.method === 'turn/start') console.log(JSON.stringify({
            id, method: 'mcpServer/elicitation/request',
            params: { threadId: 't', serverName: 'cua_repl', mode: 'form',
              message: 'Allow Computer Use to use "Brave Browser"?',
              _meta: { connector_id: 'computer-use', codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'] }
            }
          }))
          if (msg.id === id) {
            const result = msg.result
            if (result?.action === 'accept' && result._meta?.persist !== 'session') process.exit(1)
            console.log(JSON.stringify({ method: 'item/completed', params: {
              item: { type: 'agentMessage', text: (result?.action ?? 'blocked') + ' [DONE]' }
            } }))
            console.log(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'completed' } } }))
          }
        })
      `]
    }
    const session = startSession({
      harness, bin: process.execPath, cwd: process.cwd(), model: '', permission, firstTurn: 'go', maxTurns: 1,
      idleTimeoutMin: 1, spawn, onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {},
      approve: async ({ message }) => {
        calls.push(message)
        if (allow === null) throw new Error('Dialog unavailable')
        return allow
      }
    })
    expect(await session.result).toEqual({ type: 'done', text: action })
    expect(calls).toEqual(permission === 'full' ? ['Allow Computer Use to use "Brave Browser"?'] : [])
  }
)
import { claude } from '../harnesses/claude'
import { antigravity } from '../harnesses/antigravity'
import { pi } from '../harnesses/pi'
test('markerOf accepts terminal outcomes and keeps inconclusive explanation on both sides', () => {
  expect(markerOf('Ready\n[DONE]')).toEqual({ type: 'done', text: 'Ready' })
  expect(markerOf('Broken\n[FAILED] reason')).toEqual({ type: 'failed', text: 'Broken\nreason' })
  expect(markerOf('Choose one\n[QUESTION]\nWhich?')).toEqual({ type: 'question', text: 'Which?' })
  expect(markerOf('Before\n[INCONCLUSIVE] missing access\nneeded for verdict')).toEqual({ type: 'inconclusive', text: 'Before\nmissing access\nneeded for verdict' })
  expect(markerOf('The [INCONCLUSIVE] marker is mentioned.\n[FAILED] actual defect')).toEqual({ type: 'failed', text: 'The [INCONCLUSIVE] marker is mentioned.\nactual defect' })
  expect(markerOf('The [INCONCLUSIVE] marker is mentioned.\n[QUESTION]\nNeed a choice?')).toEqual({ type: 'question', text: 'Need a choice?' })
  expect(markerOf('Quoted: "[DONE]"')).toBeNull()
  expect(markerOf('Use [FAILED] to report a problem.')).toBeNull()
  for (const ending of ["It's complete.", 'The test "works".', 'Here is the report']) {
    expect(markerOf(`${ending} [DONE]`)).toEqual({ type: 'done', text: ending })
  }
  expect(markerOf('Documentation mentions [INCONCLUSIVE] as a possible marker.')).toBeNull()
  expect(markerOf('Checking.\n[INCONCLUSIVE] CI logs are missing.\n[FAILED] is reserved for confirmed defects.'))
    .toEqual({ type: 'inconclusive', text: 'Checking.\nCI logs are missing.\n[FAILED] is reserved for confirmed defects.' })
  expect(markerOf('No explanation yet.\n[INCONCLUSIVE]')).toEqual({ type: 'inconclusive', text: '' })
  expect(markerOf('No marker here.')).toBeNull()
  for (const glued of ['All tests pass.[DONE]', 'All tests pass. *[DONE]*', 'All tests pass. **[DONE]**\n']) {
    expect(markerOf(glued)).toEqual({ type: 'done', text: 'All tests pass.' })
  }
  expect(markerOf('_[FAILED]_ writes are dropped')).toEqual({ type: 'failed', text: 'writes are dropped' })
  // A closing [DONE] never turns a reported gap or defect into a pass.
  expect(markerOf('[INCONCLUSIVE] CI logs are missing.\n[DONE]')).toEqual({ type: 'inconclusive', text: 'CI logs are missing.\n[DONE]' })
  expect(markerOf('[FAILED] Writes are dropped.\n[DONE]')?.type).toBe('failed')
})

test('bare inconclusive retries stop at maxTurns with a clear failure', async () => {
  const h: Harness = {
    id: 'bare', name: 'Bare', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => ['-e', `const rl=require('node:readline').createInterface({input:process.stdin}); rl.on('line',()=>console.log('[INCONCLUSIVE]'))`],
    encodeTurn: (t) => t,
    parser: () => ({ line: (l) => [{ kind: 'turn_end', ok: true, response: l }] })
  }
  const sent: string[] = []
  const s = startSession({ harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission: 'read', firstTurn: 'review', maxTurns: 2,
    idleTimeoutMin: 1, spawn, onEvent: (e) => { if (e.kind === 'user') sent.push(e.text) }, onSessionId: () => {}, onArtifact: () => {} })
  const outcome = await s.result
  expect(sent).toHaveLength(2)
  expect(outcome).toEqual({ type: 'failed', text: 'Missing-evidence explanation was not provided within the 2-turn limit.' })
})

test('prepends the effective harness permission note before the first turn, including on resume', async () => {
  const turns: string[] = []
  const opts: unknown[] = []
  const h: Harness = {
    id: 'notice', name: 'Notice', bin: 'node', loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: (o) => { opts.push(o); return ['-e', `process.stdin.once('data', () => console.log('[DONE]'))`] },
    encodeTurn: (t) => { turns.push(t); return t },
    promptNote: (permission) => permission === 'full' ? '' : 'READ ONLY NOTICE',
    parser: () => ({ line: () => [{ kind: 'turn_end', ok: true, response: '[DONE]' }] })
  }
  const start = (permission: 'read' | 'full', resume?: string) => startSession({
    harness: h, bin: process.execPath, cwd: process.cwd(), model: '', permission,
    firstTurn: 'Saved column instructions', resume, maxTurns: 1, idleTimeoutMin: 1, spawn,
    onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {}
  })
  await start('read', 'existing-session').result
  await start('full').result
  expect(turns).toEqual(['READ ONLY NOTICE\n\nSaved column instructions', 'Saved column instructions'])
  expect(opts).toEqual([
    { model: '', permission: 'read', resume: 'existing-session', cwd: process.cwd(), addDirs: undefined },
    { model: '', permission: 'full', resume: undefined, cwd: process.cwd(), addDirs: undefined }
  ])
})

test('harness permission notes describe read-only tools and are absent for full access', () => {
  expect(codex.promptNote?.('read')).toMatch(/file writes.*network access.*shell commands.*only read.*required action/i)
  expect(claude.promptNote?.('read')).toMatch(/file writes.*no command or network tool.*required action/i)
  expect(antigravity.promptNote?.('read')).toMatch(/file writes and shell commands are blocked.*list_dir.*find_by_name.*grep_search.*blocked.*read_file.*navigate from known files.*no network restriction.*required action/i)
  expect(pi.promptNote?.('read')).toMatch(/file writes.*no shell or network tool.*required action/i)
  for (const harness of [codex, claude, antigravity, pi]) expect(harness.promptNote?.('full')).toBe('')
})

import { markerOf } from '../../shared/execution/protocol'
