import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { antigravity } from './antigravity'
import type { ParsedEvent } from './types'

/** The non-empty JSONL lines of a captured `agy --output-format stream-json` stream. */
function fixtureLines(fixture: string): string[] {
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8').split('\n').filter(Boolean)
}

function parse(lines: string[]): ParsedEvent[] {
  const p = antigravity.parser({ model: '', permission: 'read' })
  return lines.flatMap((l) => p.line(l))
}

/** Feed a captured `agy --output-format stream-json` stream through the parser. */
function replay(fixture: string): ParsedEvent[] {
  return parse(fixtureLines(fixture))
}

test('two-turn session: session id, tool calls with output, streamed text, one turn_end per turn', () => {
  const events = replay('antigravity-session.jsonl')
  expect(events[0]).toEqual({ kind: 'session', id: 'aa5d4040-20a5-498f-b311-18dfdf812375' })
  const ends = events.filter((e) => e.kind === 'turn_end')
  expect(ends).toHaveLength(2)
  expect(ends[1]).toMatchObject({ ok: true, response: '42\n' })
  const tool = events.find((e) => e.kind === 'tool' && e.done)
  expect(tool).toMatchObject({ name: 'run_command', input: { CommandLine: 'ls -la' } })
  expect((tool as { output: string }).output).toContain('Command exited with code 0')
  const text = events.filter((e) => e.kind === 'text').map((e) => (e as { text: string }).text).join('')
  expect(text).toContain('41')
})

test('tool start and finish share an id so the UI can merge them', () => {
  const tools = replay('antigravity-full.jsonl').filter((e) => e.kind === 'tool')
  expect(tools.map((t) => (t as { done: boolean }).done)).toEqual([false, true])
  expect(new Set(tools.map((t) => (t as { id: string }).id)).size).toBe(1)
})

test('sessionArgs: stream mode, read-only via deny settings, resume, model', () => {
  const ro = antigravity.sessionArgs({ model: '', permission: 'read' })
  expect(ro.slice(0, 5)).toEqual(['--print=', '--input-format', 'stream-json', '--output-format', 'stream-json'])
  const settings = JSON.parse(ro[ro.indexOf('--settings') + 1])
  expect(settings).toEqual({ permissions: { allow: [], deny: ['command(*)', 'write_file(*)', 'mcp(*)'] } })
  expect(ro).not.toContain('--dangerously-skip-permissions')
  const full = antigravity.sessionArgs({ model: 'm', permission: 'full', resume: 'abc' })
  expect(full).toEqual(expect.arrayContaining(['--model', 'm', '--conversation', 'abc', '--dangerously-skip-permissions']))
  expect(full).not.toContain('--settings')
  expect(full).not.toContain('--no-server')
})

/** A session's scratch directory, as startCardSession creates it. */
function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'baton-agy-test-'))
}

test('browser: the harness declares full-auto only, because read-only cannot allow baton_browser alone', () => {
  expect(antigravity.browser).toEqual({ full: true, read: false })
})

test('full-auto with a browser: the MCP server comes from a 0600 config in the scratch dir, not argv', () => {
  const dir = scratch()
  try {
    const url = 'http://127.0.0.1:1234/mcp'
    const token = 'browser-token-sentinel'
    const args = antigravity.sessionArgs({ model: '', permission: 'full', browser: { url, scratchDir: dir }, addDirs: ['/repo'] },
      { BATON_BROWSER_TOKEN: token, BATON_BROWSER_URL: url })
    expect(args.slice(5)).toEqual(['--add-dir', '/repo', '--dangerously-skip-permissions', '--add-dir', dir, '--no-server'])
    expect(args).not.toContain('--settings')
    expect(JSON.stringify(args)).not.toContain(token)
    const config = join(dir, '.agents', 'mcp_config.json')
    expect(statSync(config).mode & 0o777).toBe(0o600)
    expect(JSON.parse(readFileSync(config, 'utf8'))).toEqual({
      mcpServers: { baton_browser: { url, headers: { Authorization: `Bearer ${token}` } } }
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('full-auto with a browser fails closed without the token in the environment', () => {
  const dir = scratch()
  try {
    const browser = { url: 'http://127.0.0.1:1234/mcp', scratchDir: dir }
    expect(() => antigravity.sessionArgs({ model: '', permission: 'full', browser }, {})).toThrow(/BATON_BROWSER_TOKEN/)
    expect(existsSync(join(dir, '.agents'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('read-only with a browser: no browser args, no config written, same args as without one', () => {
  const dir = scratch()
  try {
    const browser = { url: 'http://127.0.0.1:1234/mcp', scratchDir: dir }
    const env = { BATON_BROWSER_TOKEN: 'browser-token-sentinel' }
    const withBrowser = antigravity.sessionArgs({ model: '', permission: 'read', browser }, env)
    expect(withBrowser).toEqual(antigravity.sessionArgs({ model: '', permission: 'read' }))
    expect(withBrowser).not.toContain('--no-server')
    expect(existsSync(join(dir, '.agents'))).toBe(false)
    const settings = JSON.parse(withBrowser[withBrowser.indexOf('--settings') + 1])
    expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'write_file(*)', 'mcp(*)']))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a bogus permission with a browser still gets read-only settings and no browser', () => {
  const dir = scratch()
  try {
    const args = antigravity.sessionArgs({ model: '', permission: 'bogus' as never, browser: { url: 'http://127.0.0.1:1/mcp', scratchDir: dir } },
      { BATON_BROWSER_TOKEN: 'browser-token-sentinel' })
    expect(args).toEqual(antigravity.sessionArgs({ model: '', permission: 'read' }))
    expect(existsSync(join(dir, '.agents'))).toBe(false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('encodeTurn is a stream-json user message', () => {
  expect(JSON.parse(antigravity.encodeTurn!('hi'))).toEqual({ event: 'user', message: { role: 'user', content: 'hi' } })
})

test('probe parses `agy models`', async () => {
  const p = await antigravity.probe(async (args) => args[0] === 'models'
    ? { code: 0, stdout: 'Fetching available models...\ngemini-a\tGemini A\ngemini-b\tGemini B\n', stderr: '' }
    : { code: 0, stdout: '1.5.17\n', stderr: '' })
  expect(p).toMatchObject({ version: '1.5.17', loggedIn: true, models: ['gemini-a', 'gemini-b'] })
})

test('fails closed: an unexpected permission value gets the read-only rules', () => {
  const args = antigravity.sessionArgs({ model: '', permission: 'bogus' as never })
  expect(args).not.toContain('--dangerously-skip-permissions')
  expect(args).toContain('--settings')
})

const usage = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'usage') as Extract<ParsedEvent, { kind: 'usage' }>[]

test('usage: the result conversation total is one cumulative observation; step usage is mirrored and suppressed', () => {
  const events = replay('antigravity-full.jsonl')
  const observations = usage(events)
  expect(observations).toHaveLength(1)
  expect(observations[0].usage).toMatchObject({
    sessionId: '95062f65-9f28-4925-8bc2-6b3a17e7656b',
    semantics: 'cumulative',
    tokens: { input: 12966, output: 453, cache_read: 8389, cache_write: null, reasoning: 331 },
    charge: null,
    model: { provider: 'google', resolvedModel: 'gemini-3.8-flash-medium' },
    durationMs: 21479
  })
  expect(observations[0].usage.eventId).toMatch(/^antigravity:/)
})

test('usage: a resumed conversation keeps its id and continues the cumulative total', () => {
  const observations = usage(replay('antigravity-resume.jsonl'))
  expect(observations).toHaveLength(1)
  expect(observations[0].usage).toMatchObject({
    sessionId: 'aa5d4040-20a5-498f-b311-18dfdf812375',
    semantics: 'cumulative',
    tokens: { input: 30120, output: 5120, cache_read: 61234, cache_write: 0, reasoning: 3900 },
    charge: { amount: 0.0425, currency: 'USD', source: 'harness' },
    model: { provider: 'vertex-ai', resolvedModel: 'gemini-3.8-pro-high' },
    observedAt: '2026-11-25T18:10:00.000Z',
    durationMs: 62500
  })
})

test('usage: an exact repeat keeps its id; a later repeated cumulative total gets a new id', () => {
  const observations = usage(replay('antigravity-repeated.jsonl'))
  expect(observations).toHaveLength(3)
  const ids = observations.map((o) => o.usage.eventId)
  expect(ids[0]).toBe(ids[1]) // the exact replay is the same observation
  expect(ids[2]).not.toBe(ids[0]) // a later observation may be stored for its timestamp
  expect(ids.every((id) => id.startsWith('antigravity:'))).toBe(true)
  expect(observations[2].usage.tokens).toEqual(observations[0].usage.tokens)
  expect(observations[2].usage.charge).toEqual(observations[0].usage.charge)
  expect(observations[2].usage.observedAt).toBe('2026-11-25T19:00:10.000Z')
  // Replaying the whole stream produces exactly the same ids.
  expect(usage(replay('antigravity-repeated.jsonl')).map((o) => o.usage.eventId)).toEqual(ids)
})

test('usage: no usage still ends the turn; partial usage leaves absent categories null; a charge-only result is kept', () => {
  const noUsage = parse(fixtureLines('antigravity-missing-usage.jsonl').slice(0, 2))
  expect(usage(noUsage)).toEqual([])
  expect(noUsage.filter((e) => e.kind === 'turn_end')).toEqual([
    { kind: 'turn_end', ok: true, response: 'No usage\n', error: undefined }
  ])

  const events = replay('antigravity-missing-usage.jsonl')
  const observations = usage(events)
  expect(events.filter((e) => e.kind === 'turn_end')).toHaveLength(3)
  expect(observations).toHaveLength(2)
  expect(observations[0].usage.tokens).toEqual({
    input: 7, output: null, cache_read: 0, cache_write: null, reasoning: null
  })
  expect(observations[1].usage.tokens).toEqual({
    input: null, output: null, cache_read: null, cache_write: null, reasoning: null
  })
  expect(observations[1].usage.charge).toEqual({ amount: 0.005, currency: 'USD', source: 'harness' })
})

test('usage: a native result id wins over the derived id', () => {
  const events = parse([JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'native-id-conversation', id: 'result-42', status: 'SUCCESS', response: 'DONE\n',
      usage: { input_tokens: 1 }
    }
  })])
  expect(usage(events)[0].usage.eventId).toBe('antigravity:result:result-42')
})

test('usage: the derived event id is stable across a replay', () => {
  const first = usage(replay('antigravity-full.jsonl'))[0].usage.eventId
  const second = usage(replay('antigravity-full.jsonl'))[0].usage.eventId
  expect(second).toBe(first)

})

/* ---------------------------------------------------------------------------------------------------------
 * Limits
 * ------------------------------------------------------------------------------------------------------ */

const limitFixture = (name: string) => readFileSync(join(__dirname, '../../../test/fixtures/limits', name), 'utf8')
const NO_RPC = async () => ({ code: 0, stdout: '', stderr: '' })

test('limits: each model group and window is its own account bucket, with an absolute reset', async () => {
  const report = await antigravity.limits!(async () => ({ code: 0, stdout: limitFixture('agy-usage.json'), stderr: '' }), NO_RPC)

  const remaining = report.records.filter((r) => r.kind === 'remaining_allowance')
  expect(remaining).toEqual([
    {
      schemaVersion: 1, kind: 'remaining_allowance', provider: 'antigravity', model: null,
      scope: { kind: 'account', id: 'group:gemini-models' }, remaining: 0, unit: 'percent',
      window: 'week', resetAt: '2026-12-13T10:21:57.000Z'
    },
    {
      schemaVersion: 1, kind: 'remaining_allowance', provider: 'antigravity', model: null,
      scope: { kind: 'account', id: 'group:claude-and-gpt-models' }, remaining: 99.09, unit: 'percent',
      window: 'week', resetAt: '2026-12-17T19:09:31.000Z'
    },
    {
      schemaVersion: 1, kind: 'remaining_allowance', provider: 'antigravity', model: null,
      scope: { kind: 'account', id: 'group:claude-and-gpt-models' }, remaining: 98.18, unit: 'percent',
      window: 'session', resetAt: '2026-12-11T00:09:31.000Z'
    }
  ])
  // Never collapsed into one account-wide percentage.
  expect(remaining.map((r) => r.scope.id)).toEqual(['group:gemini-models', 'group:claude-and-gpt-models', 'group:claude-and-gpt-models'])
})

test('limits: a disabled bucket is unavailable, not a 100% reading; unsupported kinds are stated', async () => {
  const report = await antigravity.limits!(async () => ({ code: 0, stdout: limitFixture('agy-usage.json'), stderr: '' }), NO_RPC)

  expect(report.unavailable).toEqual([
    { kind: 'remaining_allowance', reason: 'inaccessible', detail: expect.stringContaining('Five Hour Limit Remaining is disabled') },
    { kind: 'context_window', reason: 'unsupported', detail: expect.stringContaining('context capacity') },
    { kind: 'api_rate', reason: 'unsupported', detail: expect.stringContaining('request rate') },
    { kind: 'spend', reason: 'unsupported', detail: expect.stringContaining('credit balance') }
  ])
})

test('limits: stream-json is the fallback when the JSON payload cannot be read', async () => {
  let calls = 0
  const report = await antigravity.limits!(async () => {
    calls++
    return calls === 1
      ? { code: 0, stdout: 'not json', stderr: '' }
      : { code: 0, stdout: limitFixture('agy-usage-stream.jsonl'), stderr: '' }
  }, NO_RPC)

  expect(report.records).toHaveLength(3)
})

test('limits: API-key sign-in has no account quota, and older output with no groups is malformed', async () => {
  await expect(antigravity.limits!(async () => ({ code: 2, stdout: limitFixture('agy-usage-apikey.txt'), stderr: '' }), NO_RPC))
    .rejects.toThrow(/API-key sign-in has no account quota/)

  await expect(antigravity.limits!(async () => ({ code: 0, stdout: limitFixture('agy-usage-old.json'), stderr: '' }), NO_RPC))
    .rejects.toThrow(/no enabled quota buckets/)
})

test('sessionArgs forwards --add-dir for attachments', () => {
  const args = antigravity.sessionArgs({ model: '', permission: 'read', addDirs: ['/tmp/att-1', '/tmp/att-2'] })
  expect(args).toEqual(expect.arrayContaining(['--add-dir', '/tmp/att-1', '--add-dir', '/tmp/att-2']))
})

test('effort: --effort follows --model and reaches read-only and full sessions, new and resumed', () => {
  for (const o of [
    { model: 'm', permission: 'read' as const },
    { model: 'm', permission: 'full' as const },
    { model: 'm', permission: 'read' as const, resume: 'abc' },
    { model: 'm', permission: 'full' as const, resume: 'abc' }
  ]) {
    const plain = antigravity.sessionArgs(o)
    const tuned = antigravity.sessionArgs({ ...o, effort: 'xhigh' })
    expect(tuned.slice(tuned.indexOf('--model'), tuned.indexOf('--model') + 4)).toEqual(['--model', 'm', '--effort', 'xhigh'])
    const i = tuned.indexOf('--effort')
    expect([...tuned.slice(0, i), ...tuned.slice(i + 2)]).toEqual(plain)
  }
})

test('effort: no level (absent or empty) leaves the arguments unchanged', () => {
  const plain = antigravity.sessionArgs({ model: 'm', permission: 'read' })
  expect(plain).not.toContain('--effort')
  expect(antigravity.sessionArgs({ model: 'm', permission: 'read', effort: '' })).toEqual(plain)
  expect(antigravity.sessionArgs({ model: 'm', permission: 'read', effort: undefined })).toEqual(plain)
})

test('effort levels come from `agy --help` (none|low|medium|high|xhigh|max); no per-model list or note', () => {
  expect(antigravity.efforts).toEqual(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
  expect(antigravity.effortNote).toBeUndefined()
})
