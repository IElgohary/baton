import { type BrowserFrame } from '../../shared/execution/browser-view'
import { isWindowChannel } from './browser-ipc'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { extname, resolve, sep } from 'node:path'
import { timingSafeEqual } from 'node:crypto'
import type { PushEvent } from '../../shared/app/types'

export const REMOTE_PORT = 4747
const MAX_BODY = 30_000_000 // above the attachment limit MAX_ATTACHMENT_BASE64 in attachments/api.ts

/** Tailscale (100.64.0.0/10, fd7a:115c:a1e0::/48) or loopback. Any other peer is refused, even with the token. */
export function isAllowedPeer(addr: string | undefined): boolean {
  if (!addr) return false
  const v4 = /^(?:::ffff:)?(\d+)\.(\d+)\.\d+\.\d+$/.exec(addr)
  if (v4) return v4[1] === '127' || (v4[1] === '100' && +v4[2] >= 64 && +v4[2] <= 127)
  return addr === '::1' || addr.toLowerCase().startsWith('fd7a:115c:a1e0:')
}

/** This machine's Tailscale IPv4 addresses. */
export function tailscaleAddresses(): string[] {
  return Object.values(networkInterfaces()).flat()
    .filter((i) => i && i.family === 'IPv4' && isAllowedPeer(i.address) && !i.internal)
    .map((i) => i!.address)
}

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.wasm': 'application/wasm'
}

export type CallResult = { value?: unknown } | { error: string }

/** Live view of a card's browser (see browser-stream.ts). `watch` throws for a card with no browser. */
export interface RemoteBrowser {
  watch(taskId: number, listener: (frame: BrowserFrame) => void, onEnd?: () => void): () => void
}

/**
 * The app over HTTP for the user's own devices: the built renderer, `POST /api/<method>` (same path as IPC) and
 * `GET /events` (server-sent push events). The link from Settings carries the token once; it is swapped for a cookie.
 */
export function createRemoteServer(o: {
  token: string; rendererDir: string; call: (name: string, args: unknown[]) => Promise<CallResult>; browser?: RemoteBrowser
}) {
  const clients = new Set<ServerResponse>()
  const streams = new Map<ServerResponse, () => void>()
  const send = (res: ServerResponse, code: number, text: string) => {
    res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8' })
    res.end(text)
  }
  const authed = (req: IncomingMessage) =>
    (req.headers.cookie ?? '').split(/;\s*/).some((c) => c.startsWith('baton=') && same(c.slice(6), o.token))

  const server = createServer((req, res) => {
    handle(req, res).catch(() => { if (!res.headersSent) send(res, 400, 'Bad request'); else res.end() })
  })
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!isAllowedPeer(req.socket.remoteAddress)) return send(res, 403, 'Only reachable over Tailscale')
    const url = new URL(req.url ?? '/', 'http://x')
    const token = url.searchParams.get('token')
    if (token !== null) {
      if (!same(token, o.token)) return send(res, 403, 'Wrong token')
      res.writeHead(302, { 'set-cookie': `baton=${o.token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000`, location: '/' })
      return res.end()
    }
    if (!authed(req)) return send(res, 401, 'Open the link from Baton → Settings → Remote access on this device.')

    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
      res.write('data: {"type":"changed"}\n\n') // refetch whatever was missed while disconnected
      clients.add(res)
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000)
      req.on('close', () => { clearInterval(ping); clients.delete(res) })
      return
    }

    const stream = /^\/browser\/([1-9]\d{0,14})\/stream$/.exec(url.pathname)
    if (stream) return streamBrowser(req, res, Number(stream[1]))

    if (url.pathname.startsWith('/api/')) {
      // A JSON content type can't be sent cross-site without a CORS preflight, which this server never allows.
      if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json') return send(res, 400, 'Bad request')
      const name = decodeURIComponent(url.pathname.slice(5))
      if (isWindowChannel(name)) return send(res, 403, 'Not available remotely')
      let body = ''
      for await (const chunk of req) {
        body += chunk
        if (body.length > MAX_BODY) return send(res, 413, 'Too large')
      }
      let args: unknown
      try { args = JSON.parse(body) } catch { return send(res, 400, 'Bad JSON') }
      if (!Array.isArray(args)) return send(res, 400, 'Bad request')
      const r = await o.call(name, args)
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      return res.end(JSON.stringify(r))
    }

    if (req.method !== 'GET') return send(res, 405, 'Method not allowed')
    const root = resolve(o.rendererDir)
    const file = resolve(root, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname))
    if (!file.startsWith(root + sep)) return send(res, 404, 'Not found')
    try {
      const data = await readFile(file)
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' })
      res.end(data)
    } catch {
      send(res, 404, 'Not found')
    }
  }

  /** Server-sent JPEG frames of one card's selected tab. The viewer's stop runs when the connection closes. */
  function streamBrowser(req: IncomingMessage, res: ServerResponse, taskId: number) {
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed')
    if (!o.browser) return send(res, 404, 'Not found')
    let ping: ReturnType<typeof setInterval> | undefined
    let stop: (() => void) | undefined
    let closed = false
    let ended = false
    const cleanup = () => {
      if (closed) return
      closed = true
      if (ping) clearInterval(ping)
      streams.delete(res)
      stop?.()
    }
    try {
      stop = o.browser.watch(taskId, (frame) => {
        // A slow link skips frames instead of queueing them.
        if (!res.writableEnded && !res.writableNeedDrain) res.write(`data: ${JSON.stringify(frame)}\n\n`)
      }, () => {
        ended = true
        cleanup()
        if (!res.writableEnded) res.end()
      })
    } catch {
      return send(res, 404, 'No browser for this card')
    }
    if (ended) { stop(); return }
    streams.set(res, cleanup)
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.flushHeaders()
    ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n') }, 25_000)
    res.on('close', cleanup)
  }

  return {
    server,
    push(e: PushEvent) { for (const c of clients) c.write(`data: ${JSON.stringify(e)}\n\n`) },
    close() {
      for (const c of clients) c.end()
      for (const [s, cleanup] of [...streams]) { cleanup(); if (!s.writableEnded) s.end() }
      server.close()
    }
  }
}
