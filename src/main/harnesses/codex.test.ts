import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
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
