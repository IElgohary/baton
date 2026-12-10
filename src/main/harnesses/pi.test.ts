import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { pi } from './pi'
import type { ParsedEvent } from './types'

/** Feed a captured `pi --mode rpc` stdout through the parser. */
function replay(fixture: string): ParsedEvent[] {
  const p = pi.parser({ model: '', permission: 'read' })
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8')
    .split('\n').filter(Boolean).flatMap((l) => p.line(l))
}
const ends = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'turn_end') as Extract<ParsedEvent, { kind: 'turn_end' }>[]

test('read-only two-turn session: session id from get_state, one turn_end per agent_settled', () => {
  const events = replay('pi-session-read.jsonl')
  expect(events[0]).toEqual({ kind: 'session', id: '01a21428-d724-73f0-bf37-c986a6f53b7b' })
  const turns = ends(events)
  expect(turns).toHaveLength(2)
  expect(turns.every((t) => t.ok)).toBe(true)
  expect(turns[0].response).toContain('BLOCKED')
  expect(turns[1].response).toMatch(/x\.txt/)
  expect(events.some((e) => e.kind === 'thinking')).toBe(true) // pi streams its reasoning
})

test('full-auto session: tool start (args) and end (output) share the call id', () => {
  const events = replay('pi-session-full.jsonl')
  const tools = events.filter((e) => e.kind === 'tool') as Extract<ParsedEvent, { kind: 'tool' }>[]
  expect(tools.map((t) => [t.name, t.done])).toEqual([['write', false], ['write', true]])
  expect(tools[0].id).toBe(tools[1].id)
  expect(tools[0].input).toEqual({ content: 'hi', path: 'x.txt' })
  expect(tools[1].output).toBe('Successfully wrote to x.txt')
  expect(ends(events)).toEqual([{ kind: 'turn_end', ok: true, response: expect.stringContaining('DONE'), error: undefined }])
  // setStatus UI requests are display-only: no replies
  expect(events.some((e) => e.kind === 'reply')).toBe(false)
})

test('extension dialogs are cancelled (pi would block on them); notify becomes info', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  const out = p.line(JSON.stringify({ type: 'extension_ui_request', id: 'u1', method: 'confirm', title: 'Allow dangerous command?' }))
  expect(out[0]).toEqual({ kind: 'reply', line: JSON.stringify({ type: 'extension_ui_response', id: 'u1', cancelled: true }) })
  expect(out[1]).toMatchObject({ kind: 'info', text: expect.stringContaining('Allow dangerous command?') })
  expect(p.line(JSON.stringify({ type: 'extension_ui_request', id: 'u2', method: 'notify', message: 'hello' }))).toEqual([{ kind: 'info', text: 'hello' }])
})

test('errors: a model error or abort fails the turn; a rejected prompt fails immediately', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  p.line(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401 unauthorized' } }))
  expect(p.line(JSON.stringify({ type: 'agent_settled', aborted: false }))).toEqual([{ kind: 'turn_end', ok: false, response: '', error: '401 unauthorized' }])
  expect(p.line(JSON.stringify({ type: 'agent_settled', aborted: true }))).toMatchObject([{ kind: 'turn_end', ok: false, error: 'Aborted' }])
  expect(p.line(JSON.stringify({ type: 'response', command: 'prompt', success: false, error: 'busy' }))).toEqual([{ kind: 'turn_end', ok: false, response: '', error: 'busy' }])
})

test('sessionArgs: rpc mode, read-only tool allowlist (fail closed), resume, model', () => {
  const ro = pi.sessionArgs({ model: '', permission: 'read' })
  expect(ro).toEqual(['--mode', 'rpc', '--tools', 'read,grep,find,ls', '--no-mcp', '--no-approve'])
  expect(pi.sessionArgs({ model: '', permission: 'bogus' as never })).toEqual(ro)
  expect(pi.sessionArgs({ model: 'litellm/x', permission: 'full', resume: 'abc' })).toEqual(['--mode', 'rpc', '--model', 'litellm/x', '--session', 'abc'])
  expect(JSON.parse(pi.encodeTurn!('hi'))).toEqual({ type: 'prompt', message: 'hi' })
  expect(JSON.parse(pi.parser({ model: '', permission: 'read' }).startup![0])).toMatchObject({ type: 'get_state' })
})

test('probe parses the `pi --list-models` table into provider/model ids', async () => {
  const table = 'provider    model                 context  max-out\nlitellm     moonshotai.kimi-k3    1M       128K\nopenrouter  qwen/qwen3-coder      256K     32K\n'
  const p = await pi.probe(async (args) => args[0] === '--list-models'
    ? { code: 0, stdout: table, stderr: '' }
    : { code: 0, stdout: '1.5.2\n', stderr: '' })
  expect(p).toMatchObject({ version: '1.5.2', loggedIn: true, models: ['litellm/moonshotai.kimi-k3', 'openrouter/qwen/qwen3-coder'] })
})

const usage = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'usage') as Extract<ParsedEvent, { kind: 'usage' }>[]

test('usage: one incremental observation per assistant message, with the native response id', () => {
  const events = replay('pi-session-read.jsonl')
  const observations = usage(events)
  expect(observations).toHaveLength(2) // one message_end per assistant message; turn_end repeats it
  expect(observations.map((o) => o.usage.eventId)).toEqual([
    'pi:gen-1795634551-ZskFekmjHBquzjg5Mmu1',
    'pi:gen-1795634554-jdHI63PhjdWdfwlY8JyG'
  ])
  expect(observations[0].usage).toMatchObject({
    sessionId: '01a21428-d724-73f0-bf37-c986a6f53b7b',
    semantics: 'incremental',
    tokens: { input: 963, output: 114, cache_read: 112, cache_write: 0, reasoning: 59 },
    charge: { amount: 0.00104969, currency: 'USD', source: 'harness' },
    model: { provider: 'openrouter', resolvedModel: 'moonshotai/kimi-k2.7-code' },
    durationMs: 2662
  })
  expect(observations[0].usage.observedAt).toBe(new Date(1795634550670).toISOString())
})

test('usage: a message without usage is not an observation', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  expect(p.line(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [] } }))).toEqual([])
})

/* ---------------------------------------------------------------------------------------------------------
 * Limits
 * ------------------------------------------------------------------------------------------------------ */

const limitFixture = (name: string) => readFileSync(join(__dirname, '../../../test/fixtures/limits', name), 'utf8')
const NO_RUN = async () => ({ code: 0, stdout: '', stderr: '' })

test('limits: model context capacities come from the catalog, with provider/model identity', async () => {
  const rpcCalls: Array<{ args: string[]; lines: string[] }> = []
  const rpc = async (args: string[], lines: string[]) => {
    rpcCalls.push({ args, lines })
    return { code: 0, stdout: limitFixture('pi-models.json'), stderr: '' }
  }

  const report = await pi.limits!(NO_RUN, rpc)

  // An isolated, session-less process: it can never attach to a running Baton session.
  expect(rpcCalls[0].args).toEqual(['--mode', 'rpc', '--no-session'])
  expect(JSON.parse(rpcCalls[0].lines[0])).toEqual({ id: 'models', type: 'get_available_models' })

  const contexts = report.records.filter((r) => r.kind === 'context_window')
  expect(contexts.map((r) => [r.provider, r.model, r.maxTokens, r.scope])).toEqual([
    ['openrouter', 'openrouter/~anthropic/claude-fable-latest', 1_000_000, { kind: 'model', id: 'openrouter/~anthropic/claude-fable-latest' }],
    ['openrouter', 'openrouter/~anthropic/claude-haiku-latest', 1_000_000, { kind: 'model', id: 'openrouter/~anthropic/claude-haiku-latest' }],
    ['openrouter', 'openrouter/~anthropic/claude-opus-latest', 1_000_000, { kind: 'model', id: 'openrouter/~anthropic/claude-opus-latest' }]
  ])
  // A probe's own empty session must not be reported as the user's context usage.
  expect(contexts.every((r) => r.usedTokens === null)).toBe(true)
})

test('limits: pi states that account quota, reset, API rate and spend are unsupported', async () => {
  const report = await pi.limits!(NO_RUN, async () => ({ code: 0, stdout: limitFixture('pi-models.json'), stderr: '' }))

  expect(report.unavailable).toEqual([
    { kind: 'quota', reason: 'unsupported', detail: expect.stringContaining('account quota') },
    { kind: 'remaining_allowance', reason: 'unsupported', detail: expect.stringContaining('remaining allowance') },
    { kind: 'reset', reason: 'unsupported', detail: expect.stringContaining('reset') },
    { kind: 'api_rate', reason: 'unsupported', detail: expect.stringContaining('request rate') },
    { kind: 'spend', reason: 'unsupported', detail: expect.stringContaining('session cost') }
  ])
})

test('limits: no models, a failed response, or no answer fails the refresh with the provider error', async () => {
  const empty = JSON.stringify({ id: 'models', type: 'response', command: 'get_available_models', success: true, data: { models: [] } })
  await expect(pi.limits!(NO_RUN, async () => ({ code: 0, stdout: empty, stderr: '' })))
    .rejects.toThrow(/no models with a context window/)

  const rejected = JSON.stringify({ id: 'models', type: 'response', command: 'get_available_models', success: false, error: 'not signed in' })
  await expect(pi.limits!(NO_RUN, async () => ({ code: 0, stdout: rejected, stderr: '' })))
    .rejects.toThrow(/could not list models: not signed in/)

  await expect(pi.limits!(NO_RUN, async () => ({ code: 1, stdout: '', stderr: 'rpc exited' })))
    .rejects.toThrow(/did not answer get_available_models: rpc exited/)
})

test('limits: a provider 429 with a reset hint is error information, never a remaining allowance', async () => {
  const limited = JSON.stringify({
    id: 'models', type: 'response', command: 'get_available_models', success: false,
    error: '429 rate limited; resets in 3 hours'
  })

  await expect(pi.limits!(NO_RUN, async () => ({ code: 0, stdout: limited, stderr: '' })))
    .rejects.toThrow(/429 rate limited; resets in 3 hours/)
})
