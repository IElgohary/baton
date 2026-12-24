import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { BROWSER_TOOLS, type BrowserBinding, type BrowserTool, type ToolResult } from '../../shared/execution/browserTools'

export const isLoopbackPeer = (address: string | undefined): boolean => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
function valid(value: unknown, schema: BrowserTool['inputSchema']): boolean {
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    const obj = value as Record<string, unknown>, props = schema.properties ?? {}
    return (schema.required ?? []).every(k => Object.hasOwn(obj, k)) && Object.entries(obj).every(([k, v]) => Object.hasOwn(props, k) && valid(v, props[k]))
  }
  if (schema.type === 'array') return Array.isArray(value) && value.every(v => schema.items && valid(v, schema.items))
  if (typeof value !== schema.type) return false
  if (typeof value === 'number' && (!Number.isFinite(value) || (schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) return false
  return !schema.enum || schema.enum.includes(value as string)
}
const errorResult = (text: string): ToolResult => ({ isError: true, content: [{ type: 'text', text }] })
export function createBrowserMcp({ callTool }: { callTool: (binding: BrowserBinding, name: string, args: Record<string, unknown>) => Promise<ToolResult> }) {
  const tokens = new Map<string, BrowserBinding>(), queues = new Map<string, Promise<void>>()
  const server = createServer(async (req, res) => {
    const address = server.address()
    if (!isLoopbackPeer(req.socket.remoteAddress) || !address || typeof address === 'string' || ![`127.0.0.1:${address.port}`, `localhost:${address.port}`].includes(req.headers.host ?? '')) { res.writeHead(403).end(); return }
    const presented = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    let token = ''
    for (const key of tokens.keys()) { const a = Buffer.from(key), b = Buffer.from(presented); if (a.length === b.length && timingSafeEqual(a, b)) token = key }
    const binding = tokens.get(token)
    if (!binding) { res.writeHead(401, { 'WWW-Authenticate': 'Bearer' }).end(); return }
    if (req.url !== '/mcp') { res.writeHead(404).end(); return }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let body = '', size = 0
    for await (const chunk of req) { size += chunk.length; if (size > 2_000_000) { res.writeHead(413).end(); return } body += chunk }
    const reply = (payload: unknown) => { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload)) }
    let msg: any
    try { msg = JSON.parse(body) } catch { reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return }
    if (!msg || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') { reply({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'Invalid Request' } }); return }
    if (!Object.hasOwn(msg, 'id')) { res.writeHead(202).end(); return }
    let result: unknown
    if (msg.method === 'initialize') result = { protocolVersion: versions.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : versions[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'baton_browser', version: '0.14.0' } }
    else if (msg.method === 'ping') result = {}
    else if (msg.method === 'tools/list') result = { tools: BROWSER_TOOLS.filter(t => binding.permission === 'full' || t.access === 'observe').map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }
    else if (msg.method === 'tools/call') {
      const name = msg.params?.name, args = msg.params?.arguments ?? {}, tool = BROWSER_TOOLS.find(t => t.name === name)
      if (!tool || (binding.permission !== 'full' && tool.access !== 'observe')) result = errorResult(`${name} is not available in a read-only session`)
      else if (!valid(args, tool.inputSchema)) result = errorResult('Invalid tool arguments')
      else {
        const previous = queues.get(token) ?? Promise.resolve()
        const running = previous.then(async () => { try { return await callTool({ ...binding }, name, args) } catch (err) { return errorResult(err instanceof Error ? err.message : String(err)) } })
        const tail = running.then(() => {})
        queues.set(token, tail)
        result = await running
        if (queues.get(token) === tail) queues.delete(token)
      }
    } else { reply({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }); return }
    reply({ jsonrpc: '2.0', id: msg.id, result })
  })
  return {
    issueToken(binding: BrowserBinding) { const token = randomBytes(32).toString('base64url'); tokens.set(token, { ...binding }); return token },
    revokeToken(token: string) { tokens.delete(token) },
    start(): Promise<{ url: string }> { return new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { server.off('error', reject); const address = server.address(); if (!address || typeof address === 'string') return reject(new Error('No server address')); resolve({ url: `http://127.0.0.1:${address.port}/mcp` }) }) }) },
    close(): Promise<void> { tokens.clear(); server.closeAllConnections(); return new Promise(resolve => server.close(() => resolve())) }
  }
}
