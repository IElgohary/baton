import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { claude } from './claude'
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
  expect(claude.env).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' }) // a background subagent would end the turn early
  expect(JSON.parse(claude.encodeTurn!('hi'))).toEqual({ type: 'user', message: { role: 'user', content: 'hi' } })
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
    input: 4, output: 452, cache_read: 12873, cache_write: 6822, reasoning: null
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
