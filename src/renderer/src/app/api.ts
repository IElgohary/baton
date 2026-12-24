import { type BrowserViewBridge } from '../../../shared/execution/browser-view'
import type { Api } from '../../../main/app/api'
import type { PushEvent } from '../../../shared/app/types'

declare global {
  interface Window {
    api: {
      browserView?: BrowserViewBridge
      invoke(channel: string, ...args: unknown[]): Promise<unknown>
      on(cb: (e: PushEvent) => void): () => void
    }
  }
}

/** Typed IPC call: `call('getBoard', id)` mirrors `Api.getBoard(id)` in the main process. */
export function call<K extends keyof Api>(name: K, ...args: Parameters<Api[K]>): Promise<Awaited<ReturnType<Api[K]>>> {
  return window.api.invoke(name, ...args) as Promise<Awaited<ReturnType<Api[K]>>>
}

export const onPush = (cb: (e: PushEvent) => void) => window.api.on(cb)

/** `window.api` for the app opened in a browser (remote access): the same calls over HTTP, pushes over one EventSource. */
export function httpBridge(): Window['api'] {
  const listeners = new Set<(e: PushEvent) => void>()
  let events: EventSource | null = null
  return {
    async invoke(channel, ...args) {
      const res = await fetch(`/api/${encodeURIComponent(channel)}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(args)
      })
      if (!res.ok) throw new Error(await res.text())
      const r = await res.json()
      if ('error' in r) throw new Error(r.error)
      return r.value
    },
    on(cb) {
      listeners.add(cb)
      if (!events) {
        events = new EventSource('/events')
        events.onmessage = (m) => { const e = JSON.parse(m.data) as PushEvent; listeners.forEach((l) => l(e)) }
      }
      return () => { listeners.delete(cb) }
    }
  }
}

/** Runs an IPC call and shows a failure in the error bar (resolves undefined then). */
export type Act = <T>(p: Promise<T>) => Promise<T | undefined>
