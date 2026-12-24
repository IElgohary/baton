import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { codex } from './codex'
import type { ParsedEvent, SessionOpts } from './types'

const READ: SessionOpts = { model: '', permission: 'read' }
const THREAD = '01a26167-81ba-7282-8ab5-7c392b22e1cc'

/** Feed a captured `codex app-server` stdout through a parser that already sent its first turn. */
function replay(fixture: string, opts: SessionOpts = READ): ParsedEvent[] {
  const p = codex.parser(opts)
  expect(p.turn!('first')).toEqual([]) // queued until the thread exists
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8')
    .split('\n').filter(Boolean).flatMap((l) => p.line(l))
}
const ends = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'turn_end') as Extract<ParsedEvent, { kind: 'turn_end' }>[]
const usages = (events: ParsedEvent[]) => events.filter((e) => e.kind === 'usage') as Extract<ParsedEvent, { kind: 'usage' }>[]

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
  // An unknown permission gets the read-only sandbox and adds no MCP servers.
  const ro = JSON.parse(codex.parser({ model: '', permission: 'bogus' as never }).startup![2])
  expect(ro.params).toMatchObject({ approvalPolicy: 'never', sandbox: 'read-only', config: { mcp_servers: {} } })
})

test.each([undefined, THREAD])('browser thread settings with resume id %s', (resume) => {
  const token = 'fixture-secret-token'
  const url = 'http://127.0.0.1:1234/mcp'
  expect(codex.browser).toEqual({ full: true, read: false })

  for (const permission of ['full', 'read', 'unknown'] as const) {
    for (const browser of [undefined, { url, scratchDir: '/tmp/x' }]) {
      const opts: SessionOpts = { model: '', permission: permission as SessionOpts['permission'], resume, browser }
      const { startup } = codex.parser(opts)
      const full = permission === 'full'
      expect(JSON.parse(startup![2])).toEqual({
        id: 'thread',
        method: resume ? 'thread/resume' : 'thread/start',
        params: {
          ...(resume ? { threadId: resume } : {}),
          approvalPolicy: full ? 'on-request' : 'never',
          sandbox: full ? 'danger-full-access' : 'read-only',
          ...(!full ? { config: {
            mcp_servers: {},
            features: { apps: false, plugins: false, computer_use: false, browser_use: false }
          } } : browser ? { config: {
            mcp_servers: { baton_browser: { url, bearer_token_env_var: 'BATON_BROWSER_TOKEN', default_tools_approval_mode: 'approve' } }
          } } : {})
        }
      })
      expect(codex.sessionArgs(opts)).toEqual(['app-server'])
      expect(startup!.join('\n')).not.toContain(token)
    }
  }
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

test('image attachments go in as localImage before the text; other files stay in the prompt text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'codex-att-'))
  const png = join(dir, 'a.png'); writeFileSync(png, Buffer.from('89504e470d0a1a0a0000', 'hex'))
  const txt = join(dir, 'b.png'); writeFileSync(txt, 'not an image')
  const p = codex.parser(READ)
  p.line(JSON.stringify({ id: 'thread', result: { thread: { id: 't' } } }))
  const att = (path: string) => ({ id: 1, name: 'x', mimeType: 'image/png', size: 1, path })
  expect(JSON.parse(p.turn!('look', [att(png), att(txt)])[0]).params.input).toEqual([{ type: 'localImage', path: png }, { type: 'text', text: 'look' }])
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
 * Usage
 * ------------------------------------------------------------------------------------------------------ */

// Captured with codex-cli 0.175.0 against a throwaway thread; the totals match the CLI's own rollout
// `token_count` records. Codex reports no charge in its event stream, so the adapter never invents one.
test('usage: one cumulative observation per completed turn, from the thread total, before its turn_end', () => {
  const events = replay('codex-usage.jsonl')
  const observations = usages(events)
  expect(observations).toHaveLength(2) // exactly one per turn/completed, never per item or per notification
  for (const o of observations) expect(events[events.indexOf(o) + 1].kind).toBe('turn_end') // usage precedes the turn end

  expect(observations[0].usage).toMatchObject({
    sessionId: THREAD,
    semantics: 'cumulative',
    observedAt: '2026-12-10T19:21:48.000Z', // the turn's completedAt, in Unix seconds
    durationMs: 5112,
    billingBasis: 'unknown', // Codex's event stream reports no charge, plan or price
    charge: null,
    // inputTokens includes the cached subset: input is the uncached remainder (13348 − 11904)
    tokens: { input: 1444, output: 5, cache_read: 11904, cache_write: 0, reasoning: 0 },
    model: { provider: 'openai', requestedModel: null, resolvedModel: 'gpt-6.1-terra' }
  })
  expect(observations[0].usage.eventId).toMatch(/^codex:/)

  // The second turn reports the higher thread total under the same session, with a distinct id.
  expect(observations[1].usage).toMatchObject({
    sessionId: THREAD,
    tokens: { input: 1627, output: 10, cache_read: 25088, cache_write: 0, reasoning: 0 },
    observedAt: '2026-12-10T19:21:49.000Z',
    durationMs: 1314
  })
  expect(observations[1].usage.tokens.input!).toBeGreaterThan(observations[0].usage.tokens.input!)
  expect(observations[1].usage.eventId).not.toBe(observations[0].usage.eventId)
})

test('usage: a resumed thread keeps its id and total, ignores the replayed snapshot, and continues cumulatively', () => {
  const events = replay('codex-usage-resume.jsonl', { model: '', permission: 'read', resume: THREAD })
  expect(usages(events)).toHaveLength(1) // the resumed thread re-sends the previous turn's snapshot: no new turn ends

  const [observation] = usages(events)
  expect(observation.usage).toMatchObject({
    sessionId: THREAD,
    semantics: 'cumulative',
    // 40101 − 38272 uncached input on top of the pre-resume total of 26715 / 25088
    tokens: { input: 1829, output: 15, cache_read: 38272, cache_write: 0, reasoning: 0 },
    observedAt: '2026-12-10T19:24:51.000Z',
    durationMs: 3853
  })
  expect(usages(replay('codex-usage.jsonl'))[1].usage.tokens.input!).toBeLessThan(observation.usage.tokens.input!)
})

test('usage: an exact replay keeps its event id; a repeated snapshot in one turn is reported once', () => {
  const ids = () => usages(replay('codex-usage.jsonl')).map((o) => o.usage.eventId)
  expect(ids()).toEqual(ids())
  expect(new Set(ids()).size).toBe(2) // a new turn with an increased total is a different observation

  // Codex may push several snapshots for one turn (one per model response): only the last one at completion counts.
  const p = codex.parser(READ)
  const notification = (turnId: string, total: Record<string, number>) => JSON.stringify({
    method: 'thread/tokenUsage/updated', params: { threadId: 't-1', turnId, tokenUsage: { total, last: total, modelContextWindow: null } }
  })
  p.line(JSON.stringify({ id: 'thread', result: { thread: { id: 't-1' }, model: 'gpt-x', modelProvider: 'openai' } }))
  p.line(JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-a' } } }))
  expect(p.line(notification('turn-a', { inputTokens: 10, outputTokens: 1 }))).toEqual([])
  expect(p.line(notification('turn-a', { inputTokens: 20, outputTokens: 2 }))).toEqual([])
  const [observation] = usages(p.line(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-a', status: 'completed' } } })))
  expect(observation.usage.tokens).toMatchObject({ input: 20, output: 2 })
  // A snapshot for a turn this process never ran (a resume replay) never becomes an observation.
  expect(p.line(notification('turn-old', { inputTokens: 99, outputTokens: 9 }))).toEqual([])
  expect(usages(p.line(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-b', status: 'completed' } } })))).toEqual([])
})

test('usage: a turn without a usage payload reports nothing', () => {
  const events = replay('codex-usage-missing.jsonl')
  expect(usages(events)).toEqual([])
  expect(ends(events)).toHaveLength(1) // the turn still ends normally
  expect(events.some((e) => e.kind === 'usage')).toBe(false)
})

test('usage: absent fields stay null and a reported zero stays zero', () => {
  const p = codex.parser(READ)
  // A thread payload with no provider/model (an older CLI) and a breakdown without cache-write/reasoning.
  p.line(JSON.stringify({ id: 'thread', result: { thread: { id: 't-2' } } }))
  p.line(JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-1' } } }))
  p.line(JSON.stringify({
    method: 'thread/tokenUsage/updated',
    params: { threadId: 't-2', turnId: 'turn-1', tokenUsage: { total: { inputTokens: 10, cachedInputTokens: 4, outputTokens: 0, cacheWriteInputTokens: 0 }, last: null, modelContextWindow: null } }
  }))
  const [observation] = usages(p.line(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })))
  expect(observation.usage).toMatchObject({
    sessionId: 't-2',
    observedAt: null, // no completedAt: the session applies its stable fallback
    durationMs: null,
    charge: null,
    billingBasis: 'unknown',
    tokens: { input: 6, output: 0, cache_read: 4, cache_write: 0, reasoning: null },
    model: { provider: null, requestedModel: null, resolvedModel: null }
  })

  // Nothing usable in the breakdown: no observation at all (all-null is "not reported", not zero).
  const empty = codex.parser(READ)
  empty.line(JSON.stringify({ id: 'thread', result: { thread: { id: 't-3' } } }))
  empty.line(JSON.stringify({ method: 'turn/started', params: { turn: { id: 'turn-1' } } }))
  empty.line(JSON.stringify({ method: 'thread/tokenUsage/updated', params: { threadId: 't-3', turnId: 'turn-1', tokenUsage: { total: {}, last: {}, modelContextWindow: null } } }))
  expect(usages(empty.line(JSON.stringify({ method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } })))).toEqual([])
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

/* ---------------------------------------------------------------------------------------------------------
 * Effort: sent on turn/start only; the thread startup and the sandbox are the same with or without it
 * ------------------------------------------------------------------------------------------------------ */

const sent = (lines: string[]) => lines.map((l) => JSON.parse(l))
const SESSIONS: Array<[string, SessionOpts]> = [
  ['new, read-only', { model: 'gpt-x', permission: 'read' }],
  ['new, full-auto', { model: 'gpt-x', permission: 'full' }],
  ['resumed, read-only', { model: 'gpt-x', permission: 'read', resume: THREAD }],
  ['resumed, full-auto', { model: 'gpt-x', permission: 'full', resume: THREAD }]
]

test.each(SESSIONS)('effort on a %s session: startup is unchanged; turns carry effort, queued or direct', (_name, o) => {
  const plain = codex.parser(o)
  const tuned = codex.parser({ ...o, effort: 'high' })
  expect(tuned.startup).toEqual(plain.startup)

  // queued until the thread exists: the first turn goes out with the thread reply
  expect(tuned.turn!('first')).toEqual([])
  const queued = tuned.line(JSON.stringify({ id: 'thread', result: { thread: { id: THREAD } } })).filter((e) => e.kind === 'reply')
  expect(queued).toHaveLength(1)
  const first = JSON.parse((queued[0] as { line: string }).line)
  expect(first).toEqual({ id: 'turn-1', method: 'turn/start', params: { threadId: THREAD, input: [{ type: 'text', text: 'first' }], effort: 'high' } })

  // direct: once the thread exists, later turns go straight out with the same effort
  expect(sent(tuned.turn!('second'))).toEqual([{ id: 'turn-2', method: 'turn/start', params: { threadId: THREAD, input: [{ type: 'text', text: 'second' }], effort: 'high' } }])
})

test.each(SESSIONS)('no effort on a %s session: turn messages are exactly today’s', (_name, o) => {
  for (const effort of [undefined, '']) {
    const p = codex.parser({ ...o, effort })
    p.turn!('first')
    p.line(JSON.stringify({ id: 'thread', result: { thread: { id: THREAD } } }))
    const [direct] = sent(p.turn!('second'))
    expect(direct).toEqual({ id: 'turn-2', method: 'turn/start', params: { threadId: THREAD, input: [{ type: 'text', text: 'second' }] } })
    expect(direct.params).not.toHaveProperty('effort')
  }
})

test('effort never touches the read-only sandbox or the full-auto approval policy', () => {
  for (const permission of ['read', 'full'] as const) {
    const plain = codex.parser({ model: 'm', permission })
    const tuned = codex.parser({ model: 'm', permission, effort: 'max' })
    expect(tuned.startup).toEqual(plain.startup)
    const thread = JSON.parse(tuned.startup![2])
    expect(thread.params).not.toHaveProperty('effort')
    expect(thread.params).toMatchObject(permission === 'full'
      ? { approvalPolicy: 'on-request', sandbox: 'danger-full-access' }
      : { approvalPolicy: 'never', sandbox: 'read-only', config: { mcp_servers: {} } })
  }
})

test('effort levels: the static list, and the CLI’s own list from the captured catalog', async () => {
  expect(codex.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
  const catalog = readFileSync(join(__dirname, '../../../test/fixtures/limits/codex-debug-models.json'), 'utf8')
  const p = await codex.probe(async (args) => args[0] === 'debug'
    ? { code: 0, stdout: catalog, stderr: '' }
    : args[0] === 'login' ? { code: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' }
    : { code: 0, stdout: 'codex-cli 0.179.0\n', stderr: '' })
  expect(p.models).toEqual(['gpt-6.2-sol', 'gpt-6.2-astra'])
  expect(p.modelEfforts).toEqual({
    'gpt-6.2-sol': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
    'gpt-6.2-astra': ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
  })
  expect(p.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])
})

/* ---------------------------------------------------------------------------------------------------------
 * Probe: per-model levels from `codex debug models`
 * ------------------------------------------------------------------------------------------------------ */

const probeWith = (catalog: unknown) => codex.probe(async (args) => args[0] === 'debug'
  ? { code: 0, stdout: typeof catalog === 'string' ? catalog : JSON.stringify(catalog), stderr: '' }
  : args[0] === 'login' ? { code: 0, stdout: 'Logged in\n', stderr: '' }
  : { code: 0, stdout: 'codex-cli 0.179.0\n', stderr: '' })

test('probe: per-model levels, a union ordered lowest to highest, hidden models left out', async () => {
  const p = await probeWith({ models: [
    { slug: 'gpt-a', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }] },
    { slug: 'gpt-b', visibility: 'list', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'low' }] },
    { slug: 'hidden', visibility: 'hide', supported_reasoning_levels: [{ effort: 'minimal' }] }
  ] })
  expect(p).toMatchObject({ models: ['gpt-a', 'gpt-b'] })
  expect(p.modelEfforts).toEqual({ 'gpt-a': ['low', 'high', 'ultra'], 'gpt-b': ['medium', 'low'] })
  expect(p.efforts).toEqual(['low', 'medium', 'high', 'ultra']) // hidden 'minimal' is not in the union
})

test('probe: unknown levels sort after the known ones, in the order the CLI gave them', async () => {
  const p = await probeWith({ models: [
    { slug: 'a', visibility: 'list', supported_reasoning_levels: [{ effort: 'persistent' }, { effort: 'max' }, { effort: 'none' }] }
  ] })
  expect(p.efforts).toEqual(['none', 'max', 'persistent'])
})

test('probe: a model that lists no levels gets [] (no effort setting); one without the field is left out', async () => {
  const p = await probeWith({ models: [
    { slug: 'no-levels', visibility: 'list', supported_reasoning_levels: [] },
    { slug: 'old-field', visibility: 'list' }
  ] })
  expect(p.models).toEqual(['no-levels', 'old-field'])
  expect(p.modelEfforts).toEqual({ 'no-levels': [] }) // old-field: no claim, so the static list applies to it
  expect(p.efforts).toBeUndefined() // nothing reported: the adapter's static list applies
})

test('probe: an older CLI without per-model levels reports models only; a failing catalog reports neither', async () => {
  const older = await probeWith({ models: [{ slug: 'a', visibility: 'list' }] })
  expect(older.models).toEqual(['a'])
  expect(older).not.toHaveProperty('efforts')
  expect(older).not.toHaveProperty('modelEfforts')
  const failing = await codex.probe(async (args) => args[0] === 'debug'
    ? { code: 1, stdout: '', stderr: "error: unknown command 'debug'" }
    : { code: 0, stdout: 'ok\n', stderr: '' })
  expect(failing).toMatchObject({ models: [], loggedIn: true })
  expect(failing).not.toHaveProperty('efforts')
  expect(failing).not.toHaveProperty('modelEfforts')
})
