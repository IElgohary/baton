import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { antigravity } from './antigravity'
import type { ParsedEvent } from './types'

/** Feed a captured `agy --output-format stream-json` stream through the parser. */
function replay(fixture: string): ParsedEvent[] {
  const p = antigravity.parser({ model: '', permission: 'read' })
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8')
    .split('\n').filter(Boolean).flatMap((l) => p.line(l))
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
  expect(settings.permissions.deny).toEqual(expect.arrayContaining(['command(*)', 'write_file(*)']))
  expect(ro).not.toContain('--dangerously-skip-permissions')
  const full = antigravity.sessionArgs({ model: 'm', permission: 'full', resume: 'abc' })
  expect(full).toEqual(expect.arrayContaining(['--model', 'm', '--conversation', 'abc', '--dangerously-skip-permissions']))
  expect(full).not.toContain('--settings')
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
    model: { resolvedModel: 'gemini-3.8-flash-medium' },
    durationMs: 21479
  })
  expect(observations[0].usage.eventId).toMatch(/^antigravity:/)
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
