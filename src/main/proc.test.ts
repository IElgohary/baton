import { expect, test } from 'vitest'
import { runRpc } from './proc'

/**
 * A tiny JSONL responder: it answers each request with `{"id": <id>, "echo": <method>}` on stdout, and
 * records how many requests it saw. Used to prove the runner stages writes on responses, not on a timer.
 */
const RESPONDER = `
let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, i); buffer = buffer.slice(i + 1)
    const message = JSON.parse(line)
    if (message.id === undefined) continue
    process.stdout.write(JSON.stringify({ id: message.id, echo: message.method ?? null }) + '\\n')
  }
})
`

test('runRpc writes each line after the previous response and returns every stdout line', async () => {
  const result = await runRpc(process.execPath, ['-e', RESPONDER], [
    JSON.stringify({ id: 'a', method: 'first' }),
    JSON.stringify({ id: 'b', method: 'second' })
  ], { timeoutMs: 5_000 })

  expect(result.code).toBe(0)
  const lines = result.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l))
  expect(lines).toEqual([{ id: 'a', echo: 'first' }, { id: 'b', echo: 'second' }])
})

test('runRpc sends notifications without waiting, then keeps reading responses', async () => {
  const result = await runRpc(process.execPath, ['-e', RESPONDER], [
    JSON.stringify({ id: 'init', method: 'initialize' }),
    JSON.stringify({ method: 'initialized' }),
    JSON.stringify({ id: 'limits', method: 'account/rateLimits/read' })
  ], { timeoutMs: 5_000 })

  expect(result.code).toBe(0)
  expect(result.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l).id)).toEqual(['init', 'limits'])
})

test('runRpc times out and kills a probe that never answers', async () => {
  const started = Date.now()
  const result = await runRpc(process.execPath, ['-e', 'process.stdin.resume()'], [
    JSON.stringify({ id: 'never', method: 'hang' })
  ], { timeoutMs: 300 })

  expect(result.code).toBe(1)
  expect(result.stderr).toContain('timed out after 300ms')
  expect(Date.now() - started).toBeLessThan(5_000)
})

test('runRpc reports a missing binary instead of throwing', async () => {
  const result = await runRpc('/definitely/not/a/binary', [], [JSON.stringify({ id: 'x' })], { timeoutMs: 2_000 })

  expect(result.code).toBe(1)
  expect(result.stderr).not.toBe('')
})
