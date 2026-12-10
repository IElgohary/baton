import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { codex } from './codex'
import type { ParsedEvent, SessionOpts } from './types'

const READ: SessionOpts = { model: '', permission: 'read' }

/** Feed a captured `codex app-server` stdout through a parser that already sent its first turn. */
function replay(fixture: string): ParsedEvent[] {
  const p = codex.parser(READ)
  expect(p.turn!('first')).toEqual([]) // queued until the thread exists
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8')
    .split('\n').filter(Boolean).flatMap((l) => p.line(l))
}
const ends = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'turn_end') as Extract<ParsedEvent, { kind: 'turn_end' }>[]

test('read-only two-turn session: thread id, queued first turn, one turn_end per turn/completed', () => {
  const events = replay('codex-read.jsonl')
  expect(events[0]).toEqual({ kind: 'session', id: '01a255c2-d295-7851-8175-4525e5a3be6c' })
  expect(JSON.parse((events[1] as { line: string }).line)).toMatchObject({
    method: 'turn/start', params: { threadId: '01a255c2-d295-7851-8175-4525e5a3be6c', input: [{ type: 'text', text: 'first' }] }
  })
  const turns = ends(events)
  expect(turns.map((t) => [t.ok, t.response])).toEqual([[true, 'BLOCKED'], [true, '`a.js`, `README.md`']])
  const tools = events.filter((e) => e.kind === 'tool') as Extract<ParsedEvent, { kind: 'tool' }>[]
  expect(tools.map((t) => [t.name, t.done])).toEqual([['shell', false], ['shell', true]])
  expect(tools[1].output).toBe('a.js\nREADME.md\n')
  expect(events.some((e) => e.kind === 'text')).toBe(true)
})

test('file change: path as input, status as output', () => {
  const tools = replay('codex-full.jsonl').filter((e) => e.kind === 'tool') as Extract<ParsedEvent, { kind: 'tool' }>[]
  expect(tools.slice(0, 2).map((t) => [t.name, t.done])).toEqual([['edit', false], ['edit', true]])
  expect(tools[0].input).toMatchObject({ path: '/repo/x.txt' })
  expect(tools[1].output).toBe('completed')
})

test('after the thread exists, turns go straight out; startup resumes with the sandbox for the permission', () => {
  const p = codex.parser({ model: 'gpt-x', permission: 'full', resume: 't1' })
  const [init, initialized, thread] = p.startup!.map((l) => JSON.parse(l))
  expect(init.method).toBe('initialize')
  expect(initialized).toEqual({ method: 'initialized' })
  expect(thread).toEqual({ id: 'thread', method: 'thread/resume', params: { threadId: 't1', approvalPolicy: 'on-request', sandbox: 'danger-full-access', model: 'gpt-x' } })
  expect(p.line(JSON.stringify({ id: 'thread', result: { thread: { id: 't1' } } }))).toEqual([{ kind: 'session', id: 't1' }])
  expect(JSON.parse(p.turn!('hi')[0])).toMatchObject({ method: 'turn/start', params: { threadId: 't1' } })
  // a new thread carries the selected model too
  const fresh = JSON.parse(codex.parser({ model: 'gpt-y', permission: 'read' }).startup![2])
  expect(fresh).toMatchObject({ method: 'thread/start', params: { approvalPolicy: 'never', sandbox: 'read-only', model: 'gpt-y' } })
  expect(fresh.params.threadId).toBeUndefined() // start, not resume
  // fail closed: an unknown permission gets the read-only sandbox and no MCP/plugins
  const ro = JSON.parse(codex.parser({ model: '', permission: 'bogus' as never }).startup![2])
  expect(ro.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'read-only', config: { mcp_servers: {} } })
})

test('full access: command and file approvals (e.g. Codex flagging `rm -f` as dangerous) are accepted, other requests declined', () => {
  const p = codex.parser({ model: '', permission: 'full' })
  const reply = (method: string) => JSON.parse((p.line(JSON.stringify({ id: 9, method, params: {} }))[0] as { line: string }).line)
  expect(reply('item/commandExecution/requestApproval')).toEqual({ id: 9, result: { decision: 'accept' } })
  expect(reply('item/fileChange/requestApproval')).toEqual({ id: 9, result: { decision: 'accept' } })
  expect(reply('execCommandApproval')).toEqual({ id: 9, result: { decision: 'approved' } })
  expect(reply('applyPatchApproval')).toEqual({ id: 9, result: { decision: 'approved' } })
  expect(reply('item/tool/requestUserInput')).toMatchObject({ id: 9, error: {} })
})

test('errors: failed turn, failed thread start; server requests are declined', () => {
  const p = codex.parser(READ)
  expect(p.line(JSON.stringify({ id: 'thread', error: { message: 'no rollout' } })))
    .toEqual([{ kind: 'turn_end', ok: false, response: '', error: 'Could not start the Codex thread: no rollout' }])
  expect(p.line(JSON.stringify({ method: 'turn/completed', params: { turn: { status: 'failed', error: { message: 'usage limit' } } } })))
    .toEqual([{ kind: 'turn_end', ok: false, response: '', error: 'usage limit' }])
  const out = p.line(JSON.stringify({ id: 7, method: 'item/commandExecution/requestApproval', params: {} }))
  expect(JSON.parse((out[0] as { line: string }).line)).toMatchObject({ id: 7, error: {} })
  expect(out[1]).toMatchObject({ kind: 'info', text: expect.stringContaining('declined') })
  // a rejected turn/start fails the turn instead of hanging the session
  expect(p.line(JSON.stringify({ id: 'turn-1', error: { message: 'thread not found' } })))
    .toEqual([{ kind: 'turn_end', ok: false, response: '', error: 'thread not found' }])
})

test('probe: version, login status, listed models only', async () => {
  const p = await codex.probe(async (args) =>
    args[0] === 'debug' ? { code: 0, stdout: JSON.stringify({ models: [{ slug: 'a', visibility: 'list' }, { slug: 'b', visibility: 'hide' }] }), stderr: '' }
    : args[0] === 'login' ? { code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }
    : { code: 0, stdout: 'codex-cli 0.174.0\n', stderr: '' })
  expect(p).toEqual({ version: 'codex-cli 0.174.0', loggedIn: true, detail: 'Logged in using ChatGPT', models: ['a'] })
})

test('probe: an older CLI without `debug models` still reports sign-in, with no models', async () => {
  const p = await codex.probe(async (args) =>
    args[0] === 'debug' ? { code: 1, stdout: '', stderr: "error: unknown command 'debug'" }
    : args[0] === 'login' ? { code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }
    : { code: 0, stdout: 'codex-cli 0.120.0\n', stderr: '' })
  expect(p).toMatchObject({ version: 'codex-cli 0.120.0', loggedIn: true, models: [] })
})

/* ---------------------------------------------------------------------------------------------------------
 * Limits
 * ------------------------------------------------------------------------------------------------------ */

const limitFixture = (name: string) => readFileSync(join(__dirname, '../../../test/fixtures/limits', name), 'utf8')
const modelsRun = (stdout = limitFixture('codex-debug-models.json')) => async () => ({ code: 0, stdout, stderr: '' })
const rpcFor = (stdout: string) => async () => ({ code: 0, stdout, stderr: '' })

test('limits: primary and secondary account windows, credit balance and per-model context', async () => {
  const rpcCalls: string[][] = []
  const rpc = async (args: string[], lines: string[]) => {
    rpcCalls.push(args, lines)
    return { code: 0, stdout: `${limitFixture('codex-rate-limits.json')}\n`, stderr: '' }
  }

  const report = await codex.limits!(modelsRun(), rpc)

  // A fresh app-server: initialize → initialized → the account rate-limit read.
  expect(rpcCalls[0]).toEqual(['app-server'])
  expect(rpcCalls[1].map((l) => JSON.parse(l).method)).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])

  const quotas = report.records.filter((r) => r.kind === 'quota')
  expect(quotas).toEqual([
    {
      schemaVersion: 1, kind: 'quota', provider: 'openai', model: null,
      scope: { kind: 'account', id: '<account>/codex' }, limit: 100, used: 24, unit: 'percent',
      window: 'session', resetAt: '2026-12-10T21:01:29.000Z'
    },
    {
      schemaVersion: 1, kind: 'quota', provider: 'openai', model: null,
      scope: { kind: 'account', id: '<account>/codex' }, limit: 100, used: 74, unit: 'percent',
      window: 'week', resetAt: '2026-12-15T10:01:26.000Z'
    }
  ])
  // Plan windows are account-wide even though the current model consumes them.
  expect(quotas.every((r) => r.model === null && r.scope.kind === 'account')).toBe(true)

  expect(report.records.filter((r) => r.kind === 'remaining_allowance')).toEqual([
    {
      schemaVersion: 1, kind: 'remaining_allowance', provider: 'openai', model: null,
      scope: { kind: 'account', id: '<account>/codex' }, remaining: 0, unit: 'credits', window: null, resetAt: null
    }
  ])

  const contexts = report.records.filter((r) => r.kind === 'context_window')
  expect(contexts.map((r) => [r.model, r.maxTokens, r.usedTokens])).toEqual([
    ['gpt-6.2-sol', 500_000, null],
    ['gpt-6.2-astra', 272_000, null]
  ])
  expect(contexts[0].scope).toEqual({ kind: 'model', id: 'gpt-6.2-sol' })
  expect(report.unavailable).toEqual([
    { kind: 'api_rate', reason: 'unsupported', detail: expect.stringContaining('plan allowance') }
  ])
})

test('limits: an API-key session keeps model context and states the quota is unavailable', async () => {
  const report = await codex.limits!(modelsRun(), rpcFor(limitFixture('codex-rate-limits-apikey.json')))

  expect(report.records.filter((r) => r.kind === 'context_window')).toHaveLength(2)
  expect(report.records.some((r) => r.kind === 'quota')).toBe(false)
  expect(report.unavailable).toEqual(expect.arrayContaining([
    { kind: 'quota', reason: 'unauthenticated', detail: expect.stringContaining('API key') },
    { kind: 'remaining_allowance', reason: 'unauthenticated', detail: expect.stringContaining('API key') },
    { kind: 'spend', reason: 'unauthenticated', detail: expect.stringContaining('API key') }
  ]))
})

test('limits: an older app-server without the rate-limit method is an unsupported version', async () => {
  const report = await codex.limits!(modelsRun(), rpcFor(limitFixture('codex-rate-limits-old.json')))

  expect(report.records.filter((r) => r.kind === 'context_window')).toHaveLength(2)
  expect(report.unavailable).toEqual(expect.arrayContaining([
    { kind: 'quota', reason: 'unsupported_version', detail: expect.stringContaining('method not found') }
  ]))
})

test('limits: a USD spend-control cap becomes a spend record, not a quota percentage', async () => {
  const report = await codex.limits!(modelsRun(), rpcFor(limitFixture('codex-rate-limits-disabled.json')))

  expect(report.records.filter((r) => r.kind === 'spend')).toEqual([
    {
      schemaVersion: 1, kind: 'spend', provider: 'openai', model: null,
      scope: { kind: 'account', id: '<account>/codex' }, limit: 50, spent: 10, currency: 'USD',
      window: null, resetAt: '2026-12-15T10:01:26.000Z'
    }
  ])
  // primary has usedPercent 0 (a real zero) and no reset: kept, not dropped or invented.
  expect(report.records.filter((r) => r.kind === 'quota')).toEqual([
    expect.objectContaining({ used: 0, window: 'session', resetAt: null })
  ])
})

test('limits: no answer from the app-server fails the refresh; a missing model catalog still keeps quotas', async () => {
  await expect(codex.limits!(modelsRun(), async () => ({ code: 1, stdout: '', stderr: 'boom' })))
    .rejects.toThrow(/did not answer account\/rateLimits\/read: boom/)

  const report = await codex.limits!(modelsRun(''), rpcFor(limitFixture('codex-rate-limits.json')))
  expect(report.records.filter((r) => r.kind === 'quota')).toHaveLength(2)
  expect(report.unavailable).toEqual(expect.arrayContaining([
    { kind: 'context_window', reason: 'malformed', detail: expect.stringContaining('no context windows') }
  ]))
})
