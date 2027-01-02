import { expect, test, vi } from 'vitest'
import { execBounded, runRpc, withServer } from './proc'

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

test('execBounded drains output above the process buffer limit and keeps a UTF-8 bounded prefix', async () => {
  const script = "const { once }=require('node:events'); (async()=>{process.stdout.write('é'); const b=Buffer.alloc(1024*1024,120); for(let i=0;i<21;i++){ if(!process.stdout.write(b)) await once(process.stdout,'drain') } })()"
  const result = await execBounded(process.execPath, ['-e', script], { maxChars: 50_000, timeoutMs: 20_000 })
  expect(result.code).toBe(0)
  expect(result.stdout).toHaveLength(50_000)
  expect(result.stdout.startsWith('é')).toBe(true)
  expect(result.truncated).toBe(true)
}, 25_000)

test('execBounded reports exact-limit output as complete', async () => {
  const result = await execBounded(process.execPath, ['-e', "process.stdout.write('x'.repeat(10))"], { maxChars: 10 })
  expect(result).toMatchObject({ code: 0, stdout: 'x'.repeat(10), truncated: false })
})

test('withServer passes the first line to the callback and stops the server afterwards', async () => {
  const server = "console.log(JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000)"
  const pid = await withServer(process.execPath, ['-e', server], async (line) => JSON.parse(line).pid as number)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
})

test('withServer rejects when the server exits without printing, is missing, or is too slow', async () => {
  const use = async () => 'used'
  await expect(withServer(process.execPath, ['-e', ''], use)).rejects.toThrow('exited')
  await expect(withServer('/nope/missing', [], use)).rejects.toThrow('ENOENT')
  await expect(withServer(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], use, { timeoutMs: 100 })).rejects.toThrow('timed out')
})
