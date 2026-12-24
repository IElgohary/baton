import { contextBridge, ipcRenderer } from 'electron'
import { BROWSER_VIEW_CHANNELS, type BrowserViewBridge } from '../shared/execution/browser-view'

async function invoke(channel: string, ...args: unknown[]) {
  const r = await ipcRenderer.invoke(channel, ...args)
  if (r && 'error' in r) throw new Error(r.error)
  return r?.value
}

const browserView: BrowserViewBridge = {
  attach: (id, rect) => invoke(BROWSER_VIEW_CHANNELS.attach, id, rect),
  setBounds: (id, rect) => invoke(BROWSER_VIEW_CHANNELS.setBounds, id, rect),
  detach: (id) => invoke(BROWSER_VIEW_CHANNELS.detach, id)
}

contextBridge.exposeInMainWorld('api', {
  invoke,
  browserView,
  on(cb: (e: unknown) => void) {
    const listener = (_: unknown, e: unknown) => cb(e)
    ipcRenderer.on('push', listener)
    return () => { ipcRenderer.removeListener('push', listener) }
  }
})
