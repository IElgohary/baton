import { request } from 'node:http'
import { expect, test, vi } from 'vitest'
import { createBrowserMcp, isLoopbackPeer } from './browser-mcp'
import { OBSERVE_TOOLS, BROWSER_TOOLS } from '../../shared/execution/browserTools'

test('serves filtered tools and enforces authentication and arguments', async () => {
  const callTool = vi.fn(async () => ({ content: [{ type: 'text' as const, text: 'ok' }] }))
  const server = createBrowserMcp({ callTool })
  const { url } = await server.start()
  try {
    expect(new URL(url).hostname).toBe('127.0.0.1')
    const read = server.issueToken({ taskId: 1, sessionKey: 'a', permission: 'read' })
    const full = server.issueToken({ taskId: 1, sessionKey: 'b', permission: 'full' })
    const send = (token: string, method: string, params: unknown = {}) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })
    expect(((await (await send(read, 'initialize', { protocolVersion: '2025-03-26' })).json()) as any).result.protocolVersion).toBe('2025-03-26')
    const listed = await (await send(read, 'tools/list')).json() as any
    expect(listed.result.tools.map((t: { name: string }) => t.name)).toEqual(OBSERVE_TOOLS)
    expect(OBSERVE_TOOLS).toHaveLength(12)
    expect(((await (await send(full, 'tools/list')).json()) as any).result.tools).toHaveLength(21)
    expect(BROWSER_TOOLS).toHaveLength(21)
    for (const name of ['browser_click', 'browser_type', 'browser_evaluate']) expect(((await (await send(read, 'tools/call', { name, arguments: {} })).json()) as any).result.isError).toBe(true)
    for (const args of [{}, { url: 4 }, { url: 'x', extra: 1 }]) expect(((await (await send(full, 'tools/call', { name: 'browser_navigate', arguments: args })).json()) as any).result.isError).toBe(true)
    expect(callTool).not.toHaveBeenCalled()
    expect((await send('wrong', 'ping')).status).toBe(401)
    expect((await fetch(url, { method: 'POST' })).status).toBe(401)
    const status = await new Promise<number | undefined>((resolve, reject) => { const req = request(url, { method: 'POST', headers: { host: 'evil.test', authorization: `Bearer ${read}` } }, res => { res.resume(); resolve(res.statusCode) }); req.on('error', reject); req.end() })
    expect(status).toBe(403)
    server.revokeToken(read)
    expect((await send(read, 'ping')).status).toBe(401)
    expect(isLoopbackPeer('192.168.1.2')).toBe(false)
  } finally { await server.close() }
})
