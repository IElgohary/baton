import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { opencode } from './opencode'
import type { ParsedEvent, SessionOpts } from './types'

const READ: SessionOpts = { model: '', permission: 'read', cwd: '/repo' }
const INIT = JSON.stringify({ id: 'init', result: { agentInfo: { version: '2.5.1' } } })

type Of<K extends ParsedEvent['kind']> = Extract<ParsedEvent, { kind: K }>
const of = <K extends ParsedEvent['kind']>(events: ParsedEvent[], kind: K) => events.filter((e) => e.kind === kind) as Of<K>[]
const replies = (events: ParsedEvent[]) => of(events, 'reply').map((e) => JSON.parse(e.line))

/** Feed a captured `opencode acp` stdout through a parser that already sent its first turn. */
function replay(fixture: string, opts: SessionOpts): ParsedEvent[] {
  const p = opencode.parser(opts)
  expect(p.turn!('first')).toEqual([]) // queued until the session is ready
  return readFileSync(join(__dirname, '../../../test/fixtures', fixture), 'utf8')
    .split('\n').filter(Boolean).flatMap((l) => p.line(l))
}
/** A parser whose session is ready for turns. */
function ready(opts: SessionOpts) {
  const p = opencode.parser(opts)
  p.line(INIT)
  p.line(JSON.stringify({ id: 'session', result: { sessionId: 's1' } }))
  return p
}
const update = (u: object) => JSON.stringify({ method: 'session/update', params: { sessionId: 's1', update: u } })

test('read-only two-turn session: new session, model, queued first turn, one turn_end per prompt response', () => {
  const events = replay('opencode-read.jsonl', { ...READ, model: 'p/m' })
  const sessionId = 'ses_d4c97447cffeNAJ3id0K5laB2B'
  expect(of(events, 'session')).toEqual([{ kind: 'session', id: sessionId }])
  expect(replies(events)).toMatchObject([
    { method: 'session/new', params: { cwd: '/repo', mcpServers: [] } },
    { method: 'session/set_config_option', params: { sessionId, configId: 'model', value: 'p/m' } },
    { method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'first' }] } }
  ])
  expect(of(events, 'turn_end').map((t) => [t.ok, t.response])).toEqual([[true, 'BLOCKED'], [true, '# demo']])
  expect(of(events, 'message_end').map((m) => m.text)).toEqual(['BLOCKED', '# demo'])
  expect(of(events, 'thinking').length).toBeGreaterThan(0)
  expect(of(events, 'tool').map((t) => [t.name, t.done])).toEqual([['glob', false], ['read', false], ['read', true], ['glob', true]])
})

test('usage: one incremental observation per prompt, with reasoning in the output and the cost of that turn', () => {
  const usage = of(replay('opencode-read.jsonl', { ...READ, model: 'p/m' }), 'usage').map((e) => e.usage)
  expect(usage).toHaveLength(2)
  expect(usage[0]).toMatchObject({
    eventId: 'opencode:msg_2b368bc09001WNWQFzi02bGb3x', semantics: 'incremental',
    tokens: { input: 1117, output: 96, cache_read: 256, cache_write: null, reasoning: 92 },
    charge: { amount: 0, currency: 'USD', source: 'harness' },
    model: { provider: 'opencode-go', resolvedModel: 'deepseek-v4.1-flash' }
  })
  expect(usage[1].eventId).not.toBe(usage[0].eventId)

  // OpenCode reports the session's total cost: a turn's charge is the difference, unknown for the first turn after a resume.
  const charges = (resume?: string) => {
    const p = ready({ ...READ, resume })
    return [0.5, 0.75].map((amount, i) => {
      p.line(update({ sessionUpdate: 'usage_update', cost: { amount, currency: 'USD' } }))
      const out = p.line(JSON.stringify({ id: `turn-${i}`, result: { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } } }))
      return of(out, 'usage')[0].usage.charge?.amount ?? null
    })
  }
  expect(charges()).toEqual([0.5, 0.25])
  expect(charges('s1')).toEqual([null, 0.25])
})

test('model, effort and extra directories go out before the first turn', () => {
  const p = opencode.parser({ ...READ, model: 'p/m', effort: 'high', addDirs: ['/files'] })
  p.turn!('first')
  expect(replies(p.line(INIT))).toMatchObject([{ method: 'session/new', params: { additionalDirectories: ['/files'] } }])
  expect(replies(p.line(JSON.stringify({ id: 'session', result: { sessionId: 's1' } })))).toMatchObject([{ params: { configId: 'model', value: 'p/m' } }])
  expect(replies(p.line(JSON.stringify({ id: 'setting', result: {} })))).toMatchObject([{ params: { configId: 'effort', value: 'high' } }])
  expect(replies(p.line(JSON.stringify({ id: 'setting', result: {} })))).toMatchObject([{ method: 'session/prompt' }])
})

test('image attachments are sent inline; other files are left to the prompt text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-opencode-'))
  const file = (name: string, data: Buffer) => { writeFileSync(join(dir, name), data); return { id: 1, name, mimeType: '', size: data.length, path: join(dir, name) } }
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const [line] = ready(READ).turn!('look', [file('a.png', png), file('notes.txt', Buffer.from('hi'))])
  expect(JSON.parse(line).params.prompt).toEqual([
    { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }, { type: 'text', text: 'look' }
  ])
})

test('full session: a tool starts once, with its full input, and ends with its output', () => {
  const tools = of(replay('opencode-full.jsonl', { ...READ, permission: 'full', model: 'p/m' }), 'tool')
  expect(tools.map((t) => [t.name, t.done])).toEqual([['write', false], ['write', true], ['shell', false], ['shell', true]])
  expect(tools[0].input).toEqual({ content: 'hi', path: 'x.txt' })
  expect(tools[1].output).toBe('Created file successfully: x.txt')
  expect(tools[2].input).toMatchObject({ command: 'rm -f a.js' })
})

test('resume continues the session; later turns go straight out', () => {
  const p = opencode.parser({ ...READ, resume: 's1' })
  expect(replies(p.line(INIT))).toMatchObject([{ method: 'session/resume', params: { sessionId: 's1', cwd: '/repo' } }])
  expect(p.line(JSON.stringify({ id: 'session', result: {} }))).toEqual([{ kind: 'session', id: 's1' }])
  expect(JSON.parse(p.turn!('hi')[0])).toMatchObject({ method: 'session/prompt', params: { sessionId: 's1' } })
})

test('read-only config denies all but the read tools and skips the repo config; unknown permissions fail closed', () => {
  const env = opencode.env as (o: SessionOpts) => Record<string, string>
  expect(env({ ...READ, permission: 'full' })).toEqual({})
  const ro = env({ ...READ, permission: 'bogus' as never })
  expect(ro).toEqual(env(READ))
  expect(ro.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
  const { permissions, policies } = JSON.parse(ro.OPENCODE_CONFIG_CONTENT)
  // The last matching rule wins, so the blanket deny has to come first.
  expect(permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' })
  expect(permissions.slice(1).map((r: any) => r.action)).toEqual(['read', 'glob', 'grep'])
  expect(policies[0]).toEqual({ action: 'tool.use', resource: '*', effect: 'deny' })
  expect(policies.filter((r: any) => r.effect === 'allow').map((r: any) => r.resource)).toEqual(['read:*', 'glob:*', 'grep:*', 'external_directory:*'])
})

test('a chosen temperature is merged into the config; an absent one leaves the env untouched', () => {
  const env = opencode.env as (o: SessionOpts) => Record<string, string>
  const plain = JSON.parse(env(READ).OPENCODE_CONFIG_CONTENT)
  const withTemp = env({ ...READ, model: 'lmstudio/qwen/qwen3-35b', temperature: 0.7 })
  expect(withTemp.OPENCODE_CONFIG_PROJECT_DISABLE).toBe('1')
  const config = JSON.parse(withTemp.OPENCODE_CONFIG_CONTENT)
  // The temperature lands on the model's request body, and the read-only rules are untouched.
  expect(config.providers.lmstudio.models['qwen/qwen3-35b'].body.temperature).toBe(0.7)
  expect(config.permissions).toEqual(plain.permissions)
  expect(config.policies).toEqual(plain.policies)
  // 0 is a real temperature, not "absent", so it must still be sent.
  expect(JSON.parse(env({ ...READ, model: 'lmstudio/qwen/qwen3-35b', temperature: 0 }).OPENCODE_CONFIG_CONTENT).providers.lmstudio.models['qwen/qwen3-35b'].body.temperature).toBe(0)
  // No temperature: the config has no temperature keys.
  expect(plain).not.toHaveProperty('providers')
})

test('a temperature under full access merges into the inherited config and does not disable the repo config', () => {
  const env = opencode.env as (o: SessionOpts) => Record<string, string>
  const original = process.env.OPENCODE_CONFIG_CONTENT
  process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ providers: { openai: { models: {} } } })
  try {
    const result = env({ ...READ, permission: 'full', model: 'lmstudio/qwen/qwen3-35b', temperature: 0.3 })
    // Full access never turns the repo config off, so a temperature choice cannot drop the repo's providers, agents or MCP servers.
    expect(result.OPENCODE_CONFIG_PROJECT_DISABLE).toBeUndefined()
    const config = JSON.parse(result.OPENCODE_CONFIG_CONTENT)
    expect(config.providers.lmstudio.models['qwen/qwen3-35b'].body.temperature).toBe(0.3)
    expect(config.providers.openai).toEqual({ models: {} })
    // 0 is a real temperature, not "absent", so it must still be sent.
    expect(JSON.parse(env({ ...READ, permission: 'full', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 }).OPENCODE_CONFIG_CONTENT).providers.lmstudio.models['qwen/qwen3-35b'].body.temperature).toBe(0)
  } finally {
    if (original === undefined) delete process.env.OPENCODE_CONFIG_CONTENT
    else process.env.OPENCODE_CONFIG_CONTENT = original
  }
})

test('permission requests: accepted under full access, rejected otherwise; other requests are declined', () => {
  const ask = (permission: SessionOpts['permission'], method: string) =>
    replies(ready({ ...READ, permission }).line(JSON.stringify({ id: 0, method, params: {} })))[0]
  expect(ask('full', 'session/request_permission')).toMatchObject({ id: 0, result: { outcome: { outcome: 'selected', optionId: 'once' } } })
  expect(ask('read', 'session/request_permission')).toMatchObject({ id: 0, result: { outcome: { optionId: 'reject' } } })
  expect(ask('full', 'elicitation/create')).toMatchObject({ id: 0, error: {} })
})

test('a subagent shows its tools, but its text is not part of the reply', () => {
  const p = ready(READ)
  const _meta = { 'opencode/child-session': { id: 'c1' } }
  p.line(update({ sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'mine' } }))
  expect(p.line(update({ sessionUpdate: 'agent_message_chunk', messageId: 'm2', content: { type: 'text', text: '[DONE]' }, _meta }))).toEqual([])
  expect(p.line(update({ sessionUpdate: 'tool_call_update', toolCallId: 'c1:t', title: 'Explore: grep', status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'nope' } }], _meta })))
    .toMatchObject([{ kind: 'tool', done: false }, { kind: 'tool', output: 'Error: nope', done: true }])
  expect(p.line(JSON.stringify({ id: 'turn-1', result: { stopReason: 'end_turn' } }))).toEqual([
    { kind: 'message_end', messageId: 'm1', text: 'mine' }, { kind: 'turn_end', ok: true, response: 'mine', error: undefined }
  ])
})

test('errors: old OpenCode, failed start, failed or refused prompt', () => {
  const error = (events: ParsedEvent[]) => of(events, 'turn_end').map((t) => [t.ok, t.error])[0]
  // OpenCode 1 would ignore the read-only config
  for (const result of [{ agentInfo: { version: '1.18.35' } }, {}]) {
    const out = opencode.parser(READ).line(JSON.stringify({ id: 'init', result }))
    expect(out).toHaveLength(1)
    expect(error(out)).toEqual([false, expect.stringContaining('OpenCode 2 or newer is required')])
  }
  expect(error(ready(READ).line(JSON.stringify({ id: 'setting', error: { message: 'model not found: x' } }))))
    .toEqual([false, 'Could not start the OpenCode session: model not found: x'])
  expect(error(ready(READ).line(JSON.stringify({ id: 'turn-1', error: { message: 'usage limit' } })))).toEqual([false, 'usage limit'])
  expect(error(ready(READ).line(JSON.stringify({ id: 'turn-1', result: { stopReason: 'refusal' } })))).toEqual([false, 'Turn ended: refusal'])
})

test('probe: version and provider/model list; no models means signed out', async () => {
  const probe = (models: string) => opencode.probe(async (args) => ({ code: 0, stdout: args[0] === 'models' ? models : 'opencode v2.5.1\n', stderr: '' }))
  expect(await probe('opencode/a\nopenrouter/x/b:free\n')).toEqual({ version: 'opencode v2.5.1', loggedIn: true, detail: '2 models', models: ['opencode/a', 'openrouter/x/b:free'] })
  expect(await probe('')).toMatchObject({ loggedIn: false, models: [] })
})

const LOCAL = 'lmstudio/qwen/qwen3-35b'
const envFor = (o: SessionOpts) => (opencode.env as (o: SessionOpts) => Record<string, string>)(o)
const configFor = (o: SessionOpts) => JSON.parse(envFor(o).OPENCODE_CONFIG_CONTENT)
const sentTemperature = (o: SessionOpts) => configFor(o).providers.lmstudio.models['qwen/qwen3-35b'].body.temperature

test('temperature 0 reaches the child config under read and full permission', () => {
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', '')
  try {
    for (const permission of ['read', 'full'] as const) {
      expect(sentTemperature({ ...READ, permission, model: LOCAL, temperature: 0 })).toBe(0)
    }
  } finally {
    vi.unstubAllEnvs()
  }
})

test('a temperature leaves the read-only rules as they were', () => {
  const plain = envFor({ ...READ, model: LOCAL })
  const { OPENCODE_CONFIG_CONTENT, ...rest } = envFor({ ...READ, model: LOCAL, temperature: 0.7 })
  const { providers, ...config } = JSON.parse(OPENCODE_CONFIG_CONTENT)
  expect(providers).toBeDefined()
  expect(config).toEqual(JSON.parse(plain.OPENCODE_CONFIG_CONTENT))
  expect(rest).toEqual({ OPENCODE_CONFIG_PROJECT_DISABLE: '1' })
  // the shared read-only config was not changed
  expect(envFor({ ...READ, model: LOCAL })).toEqual(plain)
})

test('full permission keeps the config Baton was started with', () => {
  vi.stubEnv('OPENCODE_CONFIG_CONTENT', '{"model":"a/b"}')
  try {
    expect(configFor({ ...READ, permission: 'full', model: LOCAL, temperature: 0.3 }).model).toBe('a/b')
  } finally {
    vi.unstubAllEnvs()
  }
})

test('without a temperature, arguments and environment are unchanged', () => {
  expect(envFor({ ...READ, permission: 'full', model: LOCAL })).toEqual({})
  expect(envFor({ ...READ, model: LOCAL })).toEqual(envFor(READ))
  expect(opencode.sessionArgs({ ...READ, model: LOCAL }, {})).toEqual(['acp'])
  expect(opencode.sessionArgs({ ...READ, model: LOCAL, temperature: 0 }, {})).toEqual(['acp'])
})

test('with no model chosen, the temperature is not sent and the session says so', () => {
  expect(envFor({ ...READ, temperature: 0 })).toEqual(envFor(READ))
  const p = opencode.parser({ ...READ, temperature: 0 })
  p.line(INIT)
  expect(of(p.line(JSON.stringify({ id: 'session', result: { sessionId: 's1' } })), 'info'))
    .toEqual([{ kind: 'info', text: 'Temperature 0 was not applied: choose a model to set a temperature' }])
})

test('probe: reads which models take a temperature and their effort levels; a failed lookup keeps the last answer', async () => {
  const replies = [{ data: [] }, { data: [{ providerID: 'openrouter', id: 'qwen', capabilities: { temperature: true } }] }, { data: [
    { providerID: 'openrouter', id: 'anthropic/opus', capabilities: { temperature: false }, variants: [{ id: 'low' }, { id: 'high' }, { id: '--bad flag' }] },
    { providerID: 'openrouter', id: 'qwen', capabilities: { temperature: true } },
    { providerID: 'lmstudio', id: 'qwen/qwen3-35b', capabilities: {}, variants: [] }
  ] }]
  const server = createServer((request, response) => {
    if (!request.headers.authorization) { response.statusCode = 401; response.end(); return }
    response.end(JSON.stringify(replies.length > 1 ? replies.shift() : replies[0]))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const line = JSON.stringify({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` })
  const run = async () => ({ code: 0, stdout: 'openrouter/qwen\nopenrouter/anthropic/opus\n', stderr: '' })
  const accepts = opencode.acceptsTemperature!
  let probed
  try {
    probed = await opencode.probe(run, undefined, (_args, _env, use) => use(line))
  } finally {
    server.close()
  }
  expect([accepts('openrouter/anthropic/opus'), accepts('openrouter/qwen'), accepts(LOCAL), accepts('')]).toEqual([false, true, true, false])
  expect(probed.modelEfforts).toEqual({ 'openrouter/qwen': [], 'openrouter/anthropic/opus': ['low', 'high'] })
  expect(['openrouter/anthropic/opus', LOCAL, 'my/own', ''].map((m) => opencode.effortsOf!(m))).toEqual([['low', 'high'], [], undefined, undefined])
  await expect(opencode.probe(run, undefined, async () => { throw new Error('no server') })).resolves.toMatchObject({ loggedIn: true })
  expect(accepts('openrouter/anthropic/opus')).toBe(false)
})
