import type { BrowserFrame } from '../../shared/execution/browser-view'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { expect, test, vi } from 'vitest'
import { createRemoteServer, isAllowedPeer } from './remote'

test('isAllowedPeer: Tailscale and loopback only', () => {
  for (const a of ['100.64.0.1', '100.101.102.103', '100.127.255.255', '::ffff:100.80.1.2', '127.0.0.1', '::1', 'fd7a:115c:a1e0::1'])
    expect(isAllowedPeer(a), a).toBe(true)
  for (const a of ['100.63.0.1', '100.128.0.1', '192.168.1.5', '10.0.0.2', '::ffff:192.168.1.5', 'fe80::1', undefined])
    expect(isAllowedPeer(a), String(a)).toBe(false)
})

test('remote server: token → cookie, then files, API calls and push events; nothing without the cookie', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-remote-'))
  writeFileSync(join(dir, 'index.html'), '<h1>Baton</h1>')
  writeFileSync(join(tmpdir(), 'secret.txt'), 'nope')
  const calls: unknown[] = []
  const r = createRemoteServer({ token: 'tok', rendererDir: dir, call: async (name, args) => { calls.push([name, args]); return { value: 42 } } })
  await new Promise<void>((res) => r.server.listen(0, '127.0.0.1', res))
  const base = `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`
  try {
    expect((await fetch(base + '/')).status).toBe(401)
    expect((await fetch(base + '/?token=wrong', { redirect: 'manual' })).status).toBe(403)
    const login = await fetch(base + '/?token=tok', { redirect: 'manual' })
    expect(login.status).toBe(302)
    const cookie = login.headers.get('set-cookie')!.split(';')[0]
    const headers = { cookie }

    expect(await (await fetch(base + '/', { headers })).text()).toBe('<h1>Baton</h1>')
    expect((await fetch(base + '/..%2fsecret.txt', { headers })).status).toBe(404)

    const post = (body: string, type = 'application/json') =>
      fetch(base + '/api/getBoard', { method: 'POST', headers: { ...headers, 'content-type': type }, body })
    expect(await (await post('[7]')).json()).toEqual({ value: 42 })
    for (const name of ['browserViewAttach', 'browserViewBounds', 'browserViewDetach']) {
      const response = await fetch(base + '/api/' + name, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '[]'
      })
      expect(response.status, name).toBe(403)
      expect(await response.text()).toBe('Not available remotely')
    }
    // The card browser's own tabs and input reach the API, which validates them.
    expect(await (await fetch(base + '/api/browserClick', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '[3,10,20]'
    })).json()).toEqual({ value: 42 })
    expect(calls).toEqual([['getBoard', [7]], ['browserClick', [3, 10, 20]]])
    expect((await post('[7]', 'text/plain')).status).toBe(400) // a cross-site form can't send JSON
    expect((await post('{}')).status).toBe(400)
    expect((await fetch(base + '/api/getBoard', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '[7]' })).status).toBe(401)

    const events = await fetch(base + '/events', { headers })
    const reader = events.body!.getReader()
    const read = async () => new TextDecoder().decode((await reader.read()).value)
    expect(await read()).toContain('"changed"')
    r.push({ type: 'changed' })
    expect(await read()).toBe('data: {"type":"changed"}\n\n')
    await reader.cancel()
  } finally {
    r.close()
  }
})

test('remote browser: frames stream only for a watched card, with no-store, and the viewer stops on disconnect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-remote-'))
  writeFileSync(join(dir, 'index.html'), '<h1>Baton</h1>')
  const viewers: { taskId: number; listener: (frame: BrowserFrame) => void; stopped: boolean }[] = []
  const browser = {
    watch(taskId: number, listener: (frame: BrowserFrame) => void) {
      if (taskId !== 7) throw new Error('No browser for this card')
      const viewer = { taskId, listener, stopped: false }
      viewers.push(viewer)
      return () => { viewer.stopped = true }
    }
  }
  const r = createRemoteServer({ token: 'tok', rendererDir: dir, call: async () => ({ value: null }), browser })
  await new Promise<void>((res) => r.server.listen(0, '127.0.0.1', res))
  const base = `http://127.0.0.1:${(r.server.address() as AddressInfo).port}`
  try {
    const login = await fetch(base + '/?token=tok', { redirect: 'manual' })
    const headers = { cookie: login.headers.get('set-cookie')!.split(';')[0] }

    expect((await fetch(base + '/browser/7/stream')).status).toBe(401)
    expect((await fetch(base + '/browser/8/stream', { headers })).status).toBe(404)
    expect((await fetch(base + '/browser/7/stream', { method: 'POST', headers })).status).toBe(405)
    expect((await fetch(base + '/browser/07/stream', { headers })).status).toBe(404)
    expect(viewers).toHaveLength(0) // refused requests never start a capture

    const response = await fetch(base + '/browser/7/stream', { headers })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('access-control-allow-origin')).toBeNull()
    const reader = response.body!.getReader()
    const decode = async () => new TextDecoder().decode((await reader.read()).value)

    const frame = { tabId: 3, width: 390, height: 844, jpeg: 'AAAA' }
    await vi.waitFor(() => expect(viewers).toHaveLength(1))
    viewers[0].listener(frame)
    expect(await decode()).toBe(`data: ${JSON.stringify(frame)}\n\n`)

    await reader.cancel()
    await vi.waitFor(() => expect(viewers[0].stopped).toBe(true))

    // Closing the remote server (e.g. turning Remote access off) ends active browser streams too.
    const second = await fetch(base + '/browser/7/stream', { headers })
    const secondReader = second.body!.getReader()
    await vi.waitFor(() => expect(viewers).toHaveLength(2))
    // The MCP server is a separate loopback listener; nothing on the remote server proxies to it.
    expect((await fetch(base + '/mcp', { headers, method: 'POST' })).status).toBe(405)

    r.close()
    expect(viewers[1].stopped).toBe(true)
    expect((await secondReader.read()).done).toBe(true)
  } finally {
    r.close()
  }
})
