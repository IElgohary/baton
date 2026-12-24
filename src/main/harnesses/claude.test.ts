import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { claude } from './claude'
import { deltaTokens, isDuplicateObservation, type UsageObservation } from '../../shared/usage/observations'
import type { ParsedEvent } from './types'

/** Feed a captured `claude -p --output-format stream-json` stdout through the parser. */
function replay(fixture: string): ParsedEvent[] {
  const p = claude.parser({ model: '', permission: 'read' })
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8')
    .split('\n').filter(Boolean).flatMap((l) => p.line(l))
}
const ends = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'turn_end') as Extract<ParsedEvent, { kind: 'turn_end' }>[]
const tools = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'tool') as Extract<ParsedEvent, { kind: 'tool' }>[]

test('read-only two-turn session: one session event, streamed text, a blocked Bash call, one turn_end per result', () => {
  const events = replay('claude-read.jsonl')
  expect(events.filter((e) => e.kind === 'session')).toEqual([{ kind: 'session', id: 'a5e266b3-db7b-46eb-8017-344125e51538' }])
  const turns = ends(events)
  expect(turns).toHaveLength(2)
  expect(turns.every((t) => t.ok)).toBe(true)
  expect(turns[1].response).toBe('42')
  const text = events.filter((e) => e.kind === 'text').map((e) => (e as { text: string }).text).join('')
  expect(text).toContain(turns[0].response) // streamed deltas add up to the final reply
  const bash = tools(events).filter((t) => t.name === 'Bash')
  expect(bash.map((t) => t.done)).toEqual([false, true])
  expect(bash[1].output).toMatch(/^Error: .*No such tool available: Bash/)
  expect(events.some((e) => e.kind === 'thinking')).toBe(false) // empty thinking deltas are dropped
})

test('full-auto session: tool_use and tool_result share the id and name', () => {
  const t = tools(replay('claude-full.jsonl'))
  expect(t.map((x) => [x.name, x.done])).toEqual([['Write', false], ['Write', true], ['Bash', false], ['Bash', true]])
  expect(t[0].id).toBe(t[1].id)
  expect(t[0].input).toMatchObject({ file_path: '/work/repo/x.txt', content: 'hi' })
  expect(t[3].output).toBe('notes.txt\nx.txt')
})

test('an API error fails the turn with the CLI message', () => {
  expect(ends(replay('claude-err.jsonl'))).toEqual([{
    kind: 'turn_end', ok: false, response: expect.stringContaining('no-such-model'), error: expect.stringContaining('no-such-model')
  }])
})

test('tool_result content blocks and non-JSON lines', () => {
  const p = claude.parser({ model: '', permission: 'read' })
  p.line(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } }))
  expect(p.line(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }] } })))
    .toEqual([{ kind: 'tool', id: 't1', name: 'Read', output: 'ab', done: true }])
  expect(p.line('oops')).toEqual([{ kind: 'info', text: 'oops' }])
  expect(p.line(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true }))).toEqual([{ kind: 'turn_end', ok: false, response: '', error: 'error_max_turns' }])
})

test('sessionArgs: stream-json both ways, read-only tool set without MCP (fail closed), resume, model', () => {
  const ro = claude.sessionArgs({ model: '', permission: 'read' })
  expect(ro.slice(0, 7)).toEqual(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages'])
  expect(ro).toEqual(expect.arrayContaining(['--permission-prompts', 'none', '--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--setting-sources', 'user']))
  expect(claude.sessionArgs({ model: '', permission: 'full' })).not.toContain('--setting-sources')
  expect(ro.join(' ')).not.toContain('bypassPermissions')
  expect(claude.sessionArgs({ model: '', permission: 'bogus' as never })).toEqual(ro)
  const full = claude.sessionArgs({ model: 'opus', permission: 'full', resume: 'abc' })
  expect(full).toEqual(expect.arrayContaining(['--model', 'opus', '--resume', 'abc', '--permission-mode', 'bypassPermissions']))
  expect(full).not.toContain('--tools')
  for (const args of [ro, full]) {
    expect(args).not.toContain('--mcp-config')
    expect(args).not.toContain('--allowedTools')
  }
  expect(claude.env).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' }) // a background subagent would end the turn early
  expect(JSON.parse(claude.encodeTurn!('hi'))).toEqual({ type: 'user', message: { role: 'user', content: 'hi' } })
})

test.each(['full', 'read', 'bogus'] as const)('sessionArgs adds only Baton browser config for %s', (permission) => {
  const url = 'http://127.0.0.1:4321/mcp'
  const token = 'sample-browser-secret'
  const opts = { model: '', permission: permission as 'read' | 'full' }
  vi.stubEnv('BATON_BROWSER_TOKEN', token)
  try {
    const args = claude.sessionArgs({ ...opts, browser: { url, scratchDir: '/tmp/x' } })
    const configIndex = args.indexOf('--mcp-config')
    expect(configIndex).toBeGreaterThanOrEqual(0)
    expect(JSON.parse(args[configIndex + 1])).toEqual({
      mcpServers: { baton_browser: { type: 'http', url, headers: { Authorization: 'Bearer ${BATON_BROWSER_TOKEN}' } } }
    })
    expect(args.join(' ')).not.toContain(token)
    expect(args.filter((_, index) => index !== configIndex && index !== configIndex + 1)).toEqual([
      ...claude.sessionArgs(opts),
      ...(permission === 'full' ? [] : ['--allowedTools', 'mcp__baton_browser'])
    ])
  } finally {
    vi.unstubAllEnvs()
  }
})

test('read-only prompt guidance leaves room for optional browser tools', () => {
  expect(claude.browser).toEqual({ full: true, read: true })
  expect(claude.promptNote?.('read')).toContain('File writes are unavailable')
  expect(claude.promptNote?.('read')).not.toContain('only the Read')
})

test('probe reads `claude auth status`', async () => {
  const run = (auth: string, code = 0) => claude.probe(async (args) => args[0] === 'auth'
    ? { code, stdout: auth, stderr: '' }
    : { code: 0, stdout: '2.1.325 (Claude Code)\n', stderr: '' })
  expect(await run(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'x@y' })))
    .toMatchObject({ version: '2.1.325 (Claude Code)', loggedIn: true, detail: 'Signed in (claude.ai)', models: expect.arrayContaining(['opus', 'sonnet']) })
  expect(await run(JSON.stringify({ loggedIn: false }), 1)).toMatchObject({ loggedIn: false, detail: expect.stringContaining('claude auth login') })
  expect(await run('not json', 1)).toMatchObject({ loggedIn: false })
})

const usage = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'usage') as Extract<ParsedEvent, { kind: 'usage' }>[]

test('usage: one normalized observation per result, not per mirrored stream record', () => {
  const events = replay('claude-read.jsonl')
  const observations = usage(events)
  expect(observations).toHaveLength(2) // one result per turn; message_start/assistant/message_delta are mirrored
  expect(observations[0].usage).toMatchObject({
    sessionId: 'a5e266b3-db7b-46eb-8017-344125e51538',
    semantics: 'incremental',
    model: { resolvedModel: 'claude-haiku-5-5' }
  })
  expect(observations[0].usage.tokens).toEqual({
    input: 4, output: 452, cache_read: 12873, cache_write: 6822, reasoning: 78
  })
  expect(observations[0].usage.charge?.amount).toBeCloseTo(0.00185163)
  expect(observations[0].usage.observedAt).toBe('2026-11-26T14:45:02.698Z')
  // The second result's cost is a running total: only its step is counted for an incremental observation.
  expect(observations[1].usage.charge?.amount).toBeCloseTo(0.00014855)
  expect(new Set(observations.map((o) => o.usage.eventId)).size).toBe(2)
})

test('usage: a result with a conversation total is cumulative and uses the result id/timestamp', () => {
  const p = claude.parser({ model: '', permission: 'read' })
  p.line(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-1', model: 'claude-opus-4-5' }))
  p.line(JSON.stringify({
    type: 'result', subtype: 'success', session_id: 's-1', uuid: 'res-1', duration_ms: 1200,
    timestamp: '2026-01-01T10:00:05.000Z', total_cost_usd: 0.02,
    usage: { input_tokens: 120, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 30 }
  }))
  const [event] = usage(p.line(JSON.stringify({ type: 'result', subtype: 'success', session_id: 's-1', uuid: 'res-2',
    timestamp: '2026-01-01T10:00:09.000Z', duration_ms: 1200, total_cost_usd: 0.03,
    usage: { input_tokens: 140, output_tokens: 70, cache_read_input_tokens: 0, cache_creation_input_tokens: 30 } })))
  expect(event.usage).toMatchObject({
    eventId: 'claude:result:res-2',
    semantics: 'cumulative',
    observedAt: '2026-01-01T10:00:09.000Z',
    durationMs: 1200,
    tokens: { input: 140, output: 70, cache_read: 0, cache_write: 30, reasoning: null },
    charge: { amount: 0.03, currency: 'USD', source: 'harness' },
    model: { resolvedModel: 'claude-opus-4-5' }
  })
})

const dedupeShape = (u: Extract<ParsedEvent, { kind: 'usage' }>['usage']): Pick<UsageObservation, 'identity' | 'semantics' | 'tokens'> => ({
  identity: { eventId: u.eventId, sessionId: u.sessionId, runId: null, attempt: 1 },
  semantics: u.semantics,
  tokens: u.tokens
})

test('usage: result totals are cumulative, include every category, and use the resolved model', () => {
  const events = replay('claude-usage.jsonl')
  expect(events.filter((e) => e.kind === 'session')).toEqual([{
    kind: 'session', id: '7f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b'
  }])
  const observations = usage(events).map((e) => e.usage)
  expect(observations).toHaveLength(2)

  expect(observations[0]).toEqual({
    eventId: 'claude:result:result-turn-1',
    sessionId: '7f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b',
    observedAt: '2026-05-01T12:00:05.000Z',
    durationMs: 5000,
    tokens: { input: 1000, output: 200, cache_read: 4000, cache_write: 150, reasoning: 70 },
    charge: { amount: 0.0123, currency: 'USD', source: 'harness' },
    model: { provider: null, requestedModel: null, resolvedModel: 'claude-sonnet-4-5-20250929' },
    semantics: 'cumulative',
    billingBasis: 'unknown'
  })

  // The second result omits cache_write and reasoning from `usage`: only those come from modelUsage.
  expect(observations[1]).toMatchObject({
    eventId: 'claude:result:result-turn-2',
    observedAt: '2026-05-01T12:00:12.000Z',
    durationMs: 7000,
    tokens: { input: 1600, output: 350, cache_read: 9000, cache_write: 260, reasoning: 130 },
    charge: { amount: 0.0234, currency: 'USD', source: 'harness' },
    model: { resolvedModel: 'claude-sonnet-4-5-20250929' },
    semantics: 'cumulative'
  })

  // Unknown payload fields are ignored rather than surfaced as part of the observation.
  expect(Object.keys(observations[0]).sort()).toEqual([
    'billingBasis', 'charge', 'durationMs', 'eventId', 'model', 'observedAt', 'semantics', 'sessionId', 'tokens'
  ])
  expect(Object.keys(observations[0].tokens).sort()).toEqual([
    'cache_read', 'cache_write', 'input', 'output', 'reasoning'
  ])
})

test('usage: a resumed process keeps the session baseline and reports only the increase', () => {
  const previous = usage(replay('claude-usage.jsonl'))[1].usage
  const resumed = usage(replay('claude-resume.jsonl'))
  expect(resumed).toHaveLength(1)
  const next = resumed[0].usage

  expect(next.sessionId).toBe(previous.sessionId)
  expect(next.eventId).toBe('claude:result:result-turn-3')
  expect(next.eventId).not.toBe(previous.eventId)
  expect(next.semantics).toBe('cumulative')
  expect(next.tokens).toEqual({ input: 2100, output: 450, cache_read: 12000, cache_write: 300, reasoning: 180 })
  expect(deltaTokens(previous.tokens, next.tokens)).toEqual({
    input: 500, output: 100, cache_read: 3000, cache_write: 40, reasoning: 50
  })
  expect(next.charge!.amount - previous.charge!.amount).toBeCloseTo(0.0066)
})

test('usage: an exact duplicate result keeps its event identity and dedupes', () => {
  const observations = usage(replay('claude-duplicate.jsonl')).map((e) => e.usage)
  expect(observations).toHaveLength(3)
  expect(observations.map((o) => o.eventId)).toEqual([
    'claude:result:result-turn-1', 'claude:result:result-turn-2', 'claude:result:result-turn-2'
  ])
  expect(observations[2].tokens).toEqual(observations[1].tokens)
  expect(isDuplicateObservation(dedupeShape(observations[1]), dedupeShape(observations[2]))).toBe(true)
  // Distinct turns remain distinguishable; only the replay is deduplicated.
  expect(new Set(observations.map((o) => o.eventId)).size).toBe(2)
})

test('usage: modelUsage fills missing categories, resolves a single model, and sums per-model costs', () => {
  const p = claude.parser({ model: '', permission: 'read' })
  p.line(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-model-usage', model: 'claude-init-model' }))
  p.line(JSON.stringify({
    type: 'assistant', message: {
      id: 'msg-latest', model: 'claude-latest-model', role: 'assistant', content: [],
      usage: { input_tokens: 9 }
    }, timestamp: '2026-05-02T08:00:00.000Z'
  }))

  const [first] = usage(p.line(JSON.stringify({
    type: 'result', subtype: 'success', session_id: 's-model-usage', uuid: 'model-usage-1',
    timestamp: '2026-05-02T08:00:01.000Z', duration_ms: 1000,
    modelUsage: {
      'claude-model-usage': {
        inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 2, cacheCreationInputTokens: 1,
        outputTokensDetails: { thinkingTokens: 3 }, costUSD: 0.004
      }
    }
  })))
  expect(first.usage).toMatchObject({
    eventId: 'claude:result:model-usage-1',
    semantics: 'cumulative',
    tokens: { input: 10, output: 5, cache_read: 2, cache_write: 1, reasoning: 3 },
    charge: { amount: 0.004, currency: 'USD', source: 'harness' },
    model: { resolvedModel: 'claude-model-usage' }
  })

  const [second] = usage(p.line(JSON.stringify({
    type: 'result', subtype: 'success', session_id: 's-model-usage', uuid: 'model-usage-2',
    timestamp: '2026-05-02T08:00:02.000Z', duration_ms: 1000,
    modelUsage: {
      'claude-model-a': { inputTokens: 10, outputTokens: 5, costUSD: 0.004 },
      'claude-model-b': { inputTokens: 2, outputTokens: 1, cacheReadInputTokens: 1, costUSD: 0.002 }
    }
  })))
  expect(second.usage).toMatchObject({
    semantics: 'cumulative',
    tokens: { input: 12, output: 6, cache_read: 1, cache_write: null, reasoning: null },
    charge: { amount: 0.006, currency: 'USD', source: 'harness' },
    model: { resolvedModel: 'claude-latest-model' } // multiple modelUsage keys: latest assistant message wins
  })
})

test('usage: missing and malformed values stay unknown and never throw', () => {
  const p = claude.parser({ model: '', permission: 'read' })
  p.line(JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-missing', model: 'claude-init-model' }))
  const [event] = usage(p.line(JSON.stringify({
    type: 'result', subtype: 'success', session_id: 's-missing', uuid: 'missing-values',
    timestamp: '2026-05-03T08:00:01.000Z', duration_ms: -1, total_cost_usd: -1,
    usage: {
      input_tokens: 5, output_tokens: 0, cache_read_input_tokens: -1, cache_creation_input_tokens: '12',
      output_tokens_details: { thinking_tokens: Number.NaN }, future_tokens: 99
    },
    futureField: { nested: true }
  })))
  expect(event.usage).toMatchObject({
    observedAt: '2026-05-03T08:00:01.000Z',
    durationMs: null,
    semantics: 'cumulative',
    tokens: { input: 5, output: 0, cache_read: null, cache_write: null, reasoning: null },
    charge: null,
    model: { resolvedModel: 'claude-init-model' }
  })
  expect(Object.keys(event.usage)).not.toContain('futureField')

  expect(usage(p.line(JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: -1, output_tokens: 'x' }, total_cost_usd: 'free' })))).toHaveLength(0)
  expect(() => p.line(JSON.stringify({ type: 'result', subtype: 'success', usage: 'nope', modelUsage: [] }))).not.toThrow()
})

test('usage: a result without a native id gets a stable derived event id', () => {
  const line = JSON.stringify({
    type: 'result', subtype: 'success', session_id: 's-derived', uuid: '', timestamp: '2026-05-04T08:00:00.000Z',
    num_turns: 1, duration_ms: 1000, result: 'same turn', usage: { input_tokens: 5 }
  })
  const first = usage(claude.parser({ model: '', permission: 'read' }).line(line))[0].usage
  const replay = usage(claude.parser({ model: '', permission: 'read' }).line(line))[0].usage
  expect(first.eventId).toBe(replay.eventId)
  expect(first.eventId).toMatch(/^claude:/)
  expect(first.eventId).not.toContain('undefined')

  const other = usage(claude.parser({ model: '', permission: 'read' }).line(line.replace('"num_turns":1', '"num_turns":2')))[0].usage
  expect(other.eventId).not.toBe(first.eventId)

})

/* ---------------------------------------------------------------------------------------------------------
 * Limits
 * ------------------------------------------------------------------------------------------------------ */

const limitFixture = (name: string) => readFileSync(join(__dirname, '../../../test/fixtures/limits', name), 'utf8')
const NO_RPC = async () => ({ code: 0, stdout: '', stderr: '' })

/** A `RunBin` that answers `auth status` and `/usage` from fixtures, and records the calls it saw. */
function usageRun(usage: string, options: { auth?: string; onUsage?: () => { code: number; stdout: string; stderr: string } } = {}) {
  const calls: string[][] = []
  const run = async (args: string[]) => {
    calls.push(args)
    if (args[0] === 'auth') return { code: 0, stdout: options.auth ?? limitFixture('claude-auth.json'), stderr: '' }
    if (options.onUsage) return options.onUsage()
    return { code: 0, stdout: usage, stderr: '' }
  }
  return { run, calls }
}

function at(iso: string) {
  vi.useFakeTimers()
  vi.setSystemTime(new Date(iso))
}

afterEach(() => vi.useRealTimers())

test('limits: session and weekly rows become separate percent quotas with an absolute reset, even with a day counter', async () => {
  at('2026-12-10T12:00:00.000Z')
  const { run } = usageRun(limitFixture('claude-usage.json'))

  const report = await claude.limits!(run, NO_RPC)

  expect(report.records).toEqual([
    {
      schemaVersion: 1, kind: 'quota', provider: 'anthropic', model: null,
      scope: { kind: 'account', id: '<org>' }, limit: 100, used: 0, unit: 'percent', window: 'session', resetAt: null
    },
    {
      schemaVersion: 1, kind: 'quota', provider: 'anthropic', model: null,
      scope: { kind: 'account', id: '<org>' }, limit: 100, used: 100, unit: 'percent', window: 'week',
      // "day 7 of 7 · resets Dec 12 at 10am (Africa/Cairo)" → 10:00 in Cairo (UTC+2) is 08:00Z.
      resetAt: '2026-12-12T08:00:00.000Z'
    }
  ])
  // Everything /usage does not expose is stated, not silently omitted.
  expect(report.unavailable).toEqual([
    { kind: 'context_window', reason: 'unsupported', detail: expect.stringContaining('context') },
    { kind: 'api_rate', reason: 'unsupported', detail: expect.stringContaining('API request') },
    { kind: 'spend', reason: 'unsupported', detail: expect.stringContaining('spend') }
  ])
})

test('limits: a model-specific weekly row stays its own model-scoped record', async () => {
  at('2026-12-10T12:00:00.000Z')
  const { run } = usageRun(limitFixture('claude-usage-model.json'))

  const report = await claude.limits!(run, NO_RPC)
  const model = report.records.find((r) => r.kind === 'quota' && r.model !== null)

  expect(report.records).toHaveLength(3)
  expect(model).toMatchObject({
    kind: 'quota', provider: 'anthropic', model: 'sonnet', scope: { kind: 'model', id: 'sonnet' },
    used: 88, unit: 'percent', window: 'week', resetAt: '2026-12-12T08:00:00.000Z'
  })
  // The all-models row is not relabelled as a model quota.
  expect(report.records.filter((r) => r.model === null)).toHaveLength(2)
})

test('limits: stream-json is the fallback when the JSON result cannot be parsed', async () => {
  at('2026-12-10T12:00:00.000Z')
  let usageCalls = 0
  const { run, calls } = usageRun('', {
    onUsage: () => {
      usageCalls++
      return usageCalls === 1
        ? { code: 0, stdout: 'not json', stderr: '' }
        : { code: 0, stdout: limitFixture('claude-usage-stream.jsonl'), stderr: '' }
    }
  })

  const report = await claude.limits!(run, NO_RPC)

  expect(report.records).toHaveLength(2)
  expect(report.records[1]).toMatchObject({ kind: 'quota', used: 100, window: 'week', resetAt: '2026-12-12T08:00:00.000Z' })
  expect(calls.at(-1)).toEqual(['-p', '/usage', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'])
})

test('limits: an older CLI that sends /usage to the model is an unsupported version, not a limit', async () => {
  at('2026-12-10T12:00:00.000Z')
  const { run } = usageRun(limitFixture('claude-usage-old.json'))

  await expect(claude.limits!(run, NO_RPC)).rejects.toThrow(/does not implement \/usage/)
})

test('limits: not signed in is explicit and never reads /usage (no model turn)', async () => {
  const { run, calls } = usageRun('', { auth: JSON.stringify({ loggedIn: false }) })

  await expect(claude.limits!(run, NO_RPC)).rejects.toThrow(/Not signed in/)
  expect(calls).toEqual([['auth', 'status']])
})

test('limits: an error result is a failure, and a response with no rows is malformed', async () => {
  at('2026-12-10T12:00:00.000Z')
  const failed = usageRun(JSON.stringify({ is_error: true, num_turns: 0, result: 'quota endpoint unavailable' }))
  await expect(claude.limits!(failed.run, NO_RPC)).rejects.toThrow(/usage failed: quota endpoint unavailable/)

  const empty = usageRun(limitFixture('claude-usage-malformed.json'))
  await expect(claude.limits!(empty.run, NO_RPC)).rejects.toThrow(/no allowance rows/)
})

test('limits: unreadable JSON and unreadable stream-json fail with the CLI’s own message', async () => {
  const { run } = usageRun('', { onUsage: () => ({ code: 1, stdout: 'not json', stderr: 'usage endpoint unavailable' }) })

  await expect(claude.limits!(run, NO_RPC)).rejects.toThrow(/Could not read Claude Code usage: usage endpoint unavailable/)
})

test('sessionArgs passes --add-dir and encodeTurn embeds base64 images and PDFs only when magic bytes match', () => {
  const args = claude.sessionArgs({ model: '', permission: 'read', addDirs: ['/tmp/att-1'] })
  const idx = args.indexOf('--add-dir')
  expect(idx).toBeGreaterThan(-1)
  expect(args[idx + 1]).toBe('/tmp/att-1')

  const dir = mkdtempSync(join(tmpdir(), 'baton-claude-att-'))
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])
  const jpgBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00])
  const imgPath = join(dir, 'shot.png')
  const misnamedJpgPath = join(dir, 'cam.png')
  const heicDisguisedPath = join(dir, 'heic.png')
  const fakePdfPath = join(dir, 'not-a.pdf')
  const pdfPath = join(dir, 'spec.pdf')
  const txtPath = join(dir, 'notes.txt')
  writeFileSync(imgPath, pngBytes)
  writeFileSync(misnamedJpgPath, jpgBytes)
  writeFileSync(heicDisguisedPath, Buffer.from('\x00\x00\x00\x18ftypheic'))
  writeFileSync(fakePdfPath, 'not actually a pdf')
  writeFileSync(pdfPath, Buffer.from('%PDF-1.4'))
  writeFileSync(txtPath, 'hello')

  const payload = JSON.parse(claude.encodeTurn!('Look at these', [
    { id: 1, name: 'shot.png', mimeType: 'image/png', size: pngBytes.length, path: imgPath },
    { id: 2, name: 'cam.png', mimeType: 'image/png', size: jpgBytes.length, path: misnamedJpgPath },
    { id: 3, name: 'heic.png', mimeType: 'image/png', size: 12, path: heicDisguisedPath },
    { id: 4, name: 'not-a.pdf', mimeType: 'application/pdf', size: 18, path: fakePdfPath },
    { id: 5, name: 'spec.pdf', mimeType: 'application/pdf', size: 8, path: pdfPath },
    { id: 6, name: 'notes.txt', mimeType: 'text/plain', size: 5, path: txtPath }
  ]))
  expect(payload.message.content).toEqual([
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBytes.toString('base64') } },
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpgBytes.toString('base64') } },
    { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: Buffer.from('%PDF-1.4').toString('base64') } },
    { type: 'text', text: 'Look at these' }
  ])

  // Misnamed or text-only attachments keep plain string content (no API rejection)
  const plain = JSON.parse(claude.encodeTurn!('Read notes', [
    { id: 3, name: 'heic.png', mimeType: 'image/png', size: 12, path: heicDisguisedPath },
    { id: 6, name: 'notes.txt', mimeType: 'text/plain', size: 5, path: txtPath }
  ]))
  expect(plain.message.content).toBe('Read notes')
})

/** The arguments with the `--effort <level>` pair taken out: everything else must match the session without one. */
function withoutEffortPair(args: string[], level: string): string[] {
  const i = args.indexOf('--effort')
  expect(i).toBeGreaterThan(-1)
  expect(args[i + 1]).toBe(level)
  return [...args.slice(0, i), ...args.slice(i + 2)]
}

test.each([
  ['new, read-only', { permission: 'read' as const }],
  ['new, full-auto', { permission: 'full' as const }],
  ['resumed, read-only', { permission: 'read' as const, resume: 'abc' }],
  ['resumed, full-auto', { permission: 'full' as const, resume: 'abc' }]
])('--effort reaches the CLI on a %s session and nothing else changes', (_name, o) => {
  const plain = claude.sessionArgs({ model: 'opus', ...o })
  const tuned = claude.sessionArgs({ model: 'opus', ...o, effort: 'high' })
  expect(withoutEffortPair(tuned, 'high')).toEqual(plain)
  expect(tuned.slice(tuned.indexOf('--effort') - 2, tuned.indexOf('--effort'))).toEqual(['--model', 'opus'])
})

test('no effort (absent or empty): the arguments are exactly today’s, with no --effort', () => {
  const plain = claude.sessionArgs({ model: '', permission: 'read' })
  expect(plain).not.toContain('--effort')
  expect(claude.sessionArgs({ model: '', permission: 'read', effort: '' })).toEqual(plain)
  expect(claude.sessionArgs({ model: '', permission: 'read', effort: undefined })).toEqual(plain)
  expect(plain).toEqual([
    '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--permission-prompts', 'none', '--tools', 'Read,Grep,Glob', '--strict-mcp-config', '--setting-sources', 'user'
  ])
})

test('effort levels are the ones the CLI accepts, lowest to highest, with no per-model list', () => {
  expect(claude.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  expect(claude.effortNote).toBeUndefined()
})
