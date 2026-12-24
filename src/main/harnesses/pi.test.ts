import { OBSERVE_TOOLS } from '../../shared/execution/browserTools'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { isDuplicateObservation, observationDedupeKey } from '../../shared/usage/observations'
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

test('sessionArgs: browser extension is per-session and read-only only allows observe tools', () => {
  const browser = { url: 'http://127.0.0.1:12345/mcp', token: 'sentinel-browser-token', scratchDir: '/tmp/x' }
  const extension = ['--extension', join(__dirname, 'pi-browser-extension.mjs')]
  const full = pi.sessionArgs({ model: '', permission: 'full', browser })
  const read = pi.sessionArgs({ model: '', permission: 'read', browser })
  expect(full).toEqual(['--mode', 'rpc', ...extension])
  expect(read).toEqual([
    '--mode', 'rpc', '--tools', ['read', 'grep', 'find', 'ls', ...OBSERVE_TOOLS].join(','),
    '--no-mcp', '--no-approve', '--no-extensions', ...extension
  ])
  expect(pi.sessionArgs({ model: '', permission: 'bogus' as never, browser })).toEqual(read)
  expect([...read, ...full].join(' ')).not.toContain(browser.token)
  expect([...read, ...full].join(' ')).not.toContain(browser.url)
  expect(pi.browser).toEqual({ full: true, read: true })
  expect(pi.promptNote!('full')).toBe('')
  expect(pi.promptNote!('read')).toContain('read, grep, find and ls')
  expect(pi.promptNote!('full', browser)).toContain('observe and interact')
  expect(pi.promptNote!('read', browser)).toContain('observe tools')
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
  expect(observations).toHaveLength(2) // one message_end per assistant message, not one per turn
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

test('usage: one incremental observation per assistant message with provider/model/charge identity', () => {
  const events = replay('pi-usage-models.jsonl')
  const observations = usage(events)

  // 3 assistant messages across 2 turns; repeated message_update.usage snapshots are not observations.
  expect(observations).toHaveLength(3)
  expect(ends(events)).toHaveLength(2)
  expect(observations.map((o) => o.usage.eventId)).toEqual(['pi:gen-models-1', 'pi:msg-models-2a', 'pi:msg-models-2b'])
  expect(observations.map((o) => o.usage.model)).toEqual([
    { provider: 'openrouter', requestedModel: null, resolvedModel: 'moonshotai/kimi-k2.7-code-20260101' },
    { provider: 'anthropic', requestedModel: null, resolvedModel: 'claude-opus-4-5-20251101' },
    { provider: 'anthropic', requestedModel: null, resolvedModel: 'claude-opus-4-5-20251101' }
  ])
  expect(observations.map((o) => o.usage.semantics)).toEqual(['incremental', 'incremental', 'incremental'])
  expect(observations.map((o) => o.usage.tokens)).toEqual([
    { input: 100, output: 20, cache_read: 10, cache_write: 0, reasoning: 5 },
    { input: 200, output: 30, cache_read: 0, cache_write: 40, reasoning: null },
    { input: 250, output: 12, cache_read: 60, cache_write: 0, reasoning: 3 }
  ])
  expect(observations.map((o) => o.usage.charge)).toEqual([
    { amount: 0.00105, currency: 'USD', source: 'harness' },
    { amount: 0.00234, currency: 'USD', source: 'harness' },
    { amount: 0, currency: 'USD', source: 'harness' } // a reported zero charge stays zero
  ])
  expect(observations[0].usage).toMatchObject({
    sessionId: 'sess-models-001',
    observedAt: '2027-01-15T08:00:00.000Z',
    durationMs: 1200
  })
})

test('usage: a resumed session keeps its id but each response is its own incremental observation', () => {
  const observations = usage(replay('pi-usage-resume.jsonl'))

  expect(observations).toHaveLength(2)
  expect(observations.map((o) => o.usage.sessionId)).toEqual(['sess-resume-001', 'sess-resume-001'])
  expect(new Set(observations.map((o) => o.usage.eventId)).size).toBe(2)
  expect(observations.every((o) => o.usage.semantics === 'incremental')).toBe(true)
  // Both messages report only their own usage: the resumed message is not a new cumulative total.
  expect(observations.map((o) => o.usage.tokens)).toEqual([
    { input: 500, output: 40, cache_read: 0, cache_write: 0, reasoning: 0 },
    { input: 50, output: 5, cache_read: 200, cache_write: 0, reasoning: null }
  ])
  expect(observations.map((o) => o.usage.charge?.amount)).toEqual([0.005, 0.0005])
})

test('usage: duplicate records keep stable ids and dedupe through the existing observation key', () => {
  const observations = usage(replay('pi-usage-duplicates.jsonl'))

  expect(observations).toHaveLength(4) // two logical messages, each replayed once
  expect(observations.slice(0, 2).map((o) => o.usage.eventId)).toEqual(['pi:dup-native-1', 'pi:dup-native-1'])
  expect(observations[2].usage.eventId).toMatch(/^pi:[a-f0-9]{20}$/) // derived when there is no response id
  expect(observations[3].usage.eventId).toBe(observations[2].usage.eventId)

  const asObservation = (o: (typeof observations)[number]) => ({
    identity: { eventId: o.usage.eventId, sessionId: o.usage.sessionId, runId: null, attempt: 1 },
    semantics: o.usage.semantics,
    tokens: o.usage.tokens
  })
  expect(observationDedupeKey(asObservation(observations[0]))).toBe(observationDedupeKey(asObservation(observations[1])))
  expect(observationDedupeKey(asObservation(observations[2]))).toBe(observationDedupeKey(asObservation(observations[3])))
  expect(isDuplicateObservation(asObservation(observations[0]), asObservation(observations[1]))).toBe(true)
  expect(isDuplicateObservation(asObservation(observations[2]), asObservation(observations[3]))).toBe(true)
})

test('usage: a message without usage or a usable charge is not an observation', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  expect(p.line(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [] } }))).toEqual([])
  expect(p.line(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [], usage: { cost: {} } } }))).toEqual([])
})

test('usage: reported zero counts are kept and an unusable charge is omitted', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  const [event] = p.line(JSON.stringify({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: [],
      provider: 'openrouter',
      model: 'moonshotai/kimi-k2.7-code',
      responseModel: 'moonshotai/kimi-k2.7-code-20260101',
      responseId: 'zero-usage-1',
      timestamp: 1800000500000,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, cost: { total: null } }
    }
  }))

  expect(event).toMatchObject({
    kind: 'usage',
    usage: {
      eventId: 'pi:zero-usage-1',
      semantics: 'incremental',
      tokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
      charge: null,
      model: { provider: 'openrouter', requestedModel: null, resolvedModel: 'moonshotai/kimi-k2.7-code-20260101' }
    }
  })
})

test('usage: a reported charge without token categories is still an observation', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  const [event] = p.line(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], provider: 'openrouter', model: 'm', responseId: 'charge-only-1', usage: { cost: { total: 0.0002 } } }
  }))

  expect(event).toMatchObject({
    kind: 'usage',
    usage: {
      eventId: 'pi:charge-only-1',
      tokens: { input: null, output: null, cache_read: null, cache_write: null, reasoning: null },
      charge: { amount: 0.0002, currency: 'USD', source: 'harness' }
    }
  })
})

test('usage: streaming usage snapshots are not observations on their own', () => {
  const p = pi.parser({ model: '', permission: 'read' })
  const out = p.line(JSON.stringify({
    type: 'message_update',
    usage: { input: 5, output: 1, cost: { total: 0.0001 } },
    assistantMessageEvent: { type: 'text_delta', delta: 'streaming' }
  }))

  expect(out).toEqual([{ kind: 'text', text: 'streaming', messageId: expect.any(String) }])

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

test('encodeTurn includes base64 images only when magic bytes match and omits misnamed or non-image docs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-pi-att-'))
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const imgPath = join(dir, 'shot.png')
  const fakePngPath = join(dir, 'fake.png')
  const txtPath = join(dir, 'spec.md')
  writeFileSync(imgPath, pngBytes)
  writeFileSync(fakePngPath, 'not a png')
  writeFileSync(txtPath, '# spec')

  const withImg = JSON.parse(pi.encodeTurn!('Check image', [
    { id: 1, name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, path: imgPath },
    { id: 2, name: 'fake.png', mimeType: 'image/png', size: 9, path: fakePngPath },
    { id: 3, name: 'spec.md', mimeType: 'text/markdown', size: 6, path: txtPath }
  ]))
  expect(withImg).toEqual({
    type: 'prompt',
    message: 'Check image',
    images: [{ type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' }]
  })

  const docOnly = JSON.parse(pi.encodeTurn!('Check doc', [
    { id: 2, name: 'fake.png', mimeType: 'image/png', size: 9, path: fakePngPath },
    { id: 3, name: 'spec.md', mimeType: 'text/markdown', size: 6, path: txtPath }
  ]))
  expect(docOnly).toEqual({ type: 'prompt', message: 'Check doc' })
})

/* ---------------------------------------------------------------------------------------------------------
 * Effort: `--thinking <level>`, and per-model levels from the catalog RPC
 * ------------------------------------------------------------------------------------------------------ */

const PI_READ_ONLY = ['--tools', 'read,grep,find,ls', '--no-mcp', '--no-approve']

test('effort: --thinking follows --model and reaches read-only and full sessions, new and resumed', () => {
  expect(pi.sessionArgs({ model: 'litellm/x', permission: 'full', resume: 'abc', effort: 'high' }))
    .toEqual(['--mode', 'rpc', '--model', 'litellm/x', '--thinking', 'high', '--session', 'abc'])
  expect(pi.sessionArgs({ model: '', permission: 'read', effort: 'low' })).toEqual(['--mode', 'rpc', '--thinking', 'low', ...PI_READ_ONLY])
  expect(pi.sessionArgs({ model: 'm', permission: 'read', resume: 'abc', effort: 'off' }))
    .toEqual(['--mode', 'rpc', '--model', 'm', '--thinking', 'off', '--session', 'abc', ...PI_READ_ONLY])
})

test('effort: no level (absent or empty) leaves the arguments exactly as before', () => {
  const plain = pi.sessionArgs({ model: '', permission: 'read' })
  expect(plain).toEqual(['--mode', 'rpc', ...PI_READ_ONLY])
  expect(pi.sessionArgs({ model: '', permission: 'read', effort: '' })).toEqual(plain)
  expect(pi.sessionArgs({ model: '', permission: 'read', effort: undefined })).toEqual(plain)
})

test('effort levels: pi’s thinking levels, lowest to highest', () => {
  expect(pi.efforts).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
})

const CATALOG_FIXTURE = readFileSync(join(__dirname, '../../../test/fixtures/limits/pi-models.json'), 'utf8')
/** `pi --list-models` for the catalog fixture's models: the same ids, as provider/model. */
const fixtureTable = () => {
  const models: Array<{ provider: string; id: string }> = JSON.parse(CATALOG_FIXTURE).data.models
  return 'provider  model  context\n' + models.map((m) => `${m.provider}  ${m.id}  1M`).join('\n') + '\n'
}
const listRun = async (args: string[]) => args[0] === '--list-models'
  ? { code: 0, stdout: fixtureTable(), stderr: '' }
  : { code: 0, stdout: '1.8.0\n', stderr: '' }
/** An RPC that answers `get_available_models` with the given models (or the captured fixture). */
const catalogRpc = (models?: unknown) => async () => ({ code: 0, stdout: models === undefined ? CATALOG_FIXTURE : JSON.stringify({ id: 'models', type: 'response', command: 'get_available_models', success: true, data: { models } }), stderr: '' })

test('probe: per-model levels from the captured catalog, keyed by provider/model, with pi’s own rules', async () => {
  const p = await pi.probe(listRun, catalogRpc())
  expect(p.models).toEqual([
    'openrouter/~anthropic/claude-fable-latest', 'openrouter/~anthropic/claude-haiku-latest', 'openrouter/~anthropic/claude-opus-latest'
  ])
  expect(p.modelEfforts).toEqual({
    'openrouter/~anthropic/claude-fable-latest': ['low', 'medium', 'high', 'xhigh', 'max'], // off and minimal are null
    'openrouter/~anthropic/claude-haiku-latest': ['off', 'low', 'medium', 'high', 'xhigh', 'max'], // off maps to 'none'
    'openrouter/~anthropic/claude-opus-latest': ['low', 'medium', 'high', 'xhigh', 'max']
  })
  expect(p.efforts).toBeUndefined() // the adapter's static list applies
})

test('probe: reasoning false or missing gives [], null hides a level, xhigh/max need an explicit value', async () => {
  const models = [
    { provider: 'p', id: 'plain', reasoning: false, thinkingLevelMap: { low: 'low' } },
    { provider: 'p', id: 'unmarked' },
    { provider: 'p', id: 'no-map', reasoning: true },
    { provider: 'p', id: 'hides-minimal', reasoning: true, thinkingLevelMap: { minimal: null } },
    { provider: 'p', id: 'xhigh-opt-in', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh' } },
    { provider: 'p', id: 'xhigh-hidden', reasoning: true, thinkingLevelMap: { xhigh: null, max: 'max' } }
  ]
  const p = await pi.probe(async (args) => args[0] === '--list-models'
    ? { code: 0, stdout: 'provider  model\n' + models.map((m) => `${m.provider}  ${m.id}`).join('\n') + '\n', stderr: '' }
    : { code: 0, stdout: '1.8.0\n', stderr: '' }, catalogRpc(models))
  expect(p.modelEfforts).toEqual({
    'p/plain': [],
    'p/unmarked': [],
    'p/no-map': ['off', 'minimal', 'low', 'medium', 'high'],
    'p/hides-minimal': ['off', 'low', 'medium', 'high'],
    'p/xhigh-opt-in': ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    'p/xhigh-hidden': ['off', 'minimal', 'low', 'medium', 'high', 'max']
  })
})

test('probe: the catalog request is isolated (no session) and time-limited', async () => {
  const calls: Array<{ args: string[]; lines: string[]; opts?: { timeoutMs?: number } }> = []
  await pi.probe(listRun, async (args, lines, opts) => (calls.push({ args, lines, opts }), { code: 0, stdout: CATALOG_FIXTURE, stderr: '' }))
  expect(calls).toHaveLength(1)
  expect(calls[0].args).toEqual(['--mode', 'rpc', '--no-session'])
  expect(calls[0].lines.map((l) => JSON.parse(l))).toEqual([{ id: 'models', type: 'get_available_models' }])
  expect(calls[0].opts).toEqual({ timeoutMs: 15_000 })
})

test('probe: without an RPC runner, or when the catalog request fails, version, sign-in and models still come back', async () => {
  const base = { version: '1.8.0', loggedIn: true, models: ['openrouter/~anthropic/claude-fable-latest', 'openrouter/~anthropic/claude-haiku-latest', 'openrouter/~anthropic/claude-opus-latest'] }
  const withoutRpc = await pi.probe(listRun)
  expect(withoutRpc).toMatchObject(base)
  expect(withoutRpc).not.toHaveProperty('modelEfforts')

  const thrown = await pi.probe(listRun, async () => { throw new Error('spawn failed') })
  expect(thrown).toMatchObject(base)
  expect(thrown).not.toHaveProperty('modelEfforts')

  const noAnswer = await pi.probe(listRun, async () => ({ code: 1, stdout: '', stderr: 'rpc exited' }))
  expect(noAnswer).toMatchObject(base)
  expect(noAnswer).not.toHaveProperty('modelEfforts')

  const rejected = await pi.probe(listRun, async () => ({ code: 0, stdout: JSON.stringify({ id: 'models', type: 'response', success: false, error: 'no' }), stderr: '' }))
  expect(rejected).toMatchObject(base)
  expect(rejected).not.toHaveProperty('modelEfforts')
})
