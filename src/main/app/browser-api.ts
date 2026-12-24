import type { ApiDeps } from './api'
import { BROWSER_KEYS } from '../../shared/execution/browser-view'
import { type Check, id, opt, oneOf } from '../platform/ipc-checks'

export function createBrowserApi(d: ApiDeps) {
  const requireBrowsers = () => {
    if (!d.browsers) throw new Error('The card browser is unavailable')
    return d.browsers
  }
  const requireInput = () => {
    if (!d.browserInput) throw new Error('The card browser is unavailable')
    return d.browserInput
  }

  return {
    getBrowserState(taskId: number) {
      d.db.getTask(taskId)
      return requireBrowsers().getState(taskId)
    },
    browserNewTab: (taskId: number, url?: string) => requireBrowsers().newTab(taskId, url),
    browserCloseTab(tabId: number) {
      const browsers = requireBrowsers()
      browsers.view(tabId) // Require a live tab, as the other tab actions do.
      browsers.closeTab(tabId)
    },
    browserSelectTab: (tabId: number) => requireBrowsers().selectTab(tabId),
    browserNavigate: (tabId: number, url: string) => requireBrowsers().navigate(tabId, url),
    browserBack: (tabId: number) => requireBrowsers().back(tabId),
    browserForward: (tabId: number) => requireBrowsers().forward(tabId),
    browserReload: (tabId: number) => requireBrowsers().reload(tabId),
    browserClick: (tabId: number, x: number, y: number) => requireInput().click(tabId, x, y),
    browserType: (tabId: number, text: string) => requireInput().type(tabId, text),
    browserKey: (tabId: number, key: string) => requireInput().key(tabId, key),
    browserScroll: (tabId: number, x: number, y: number, deltaX: number, deltaY: number) =>
      requireInput().scroll(tabId, x, y, deltaX, deltaY)
  }
}

const url: Check = (v) => typeof v === 'string' && v.length <= 2048
const coordinate: Check = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 16_384
const scrollDelta: Check = (v) => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= 10_000
const typedText: Check = (v) => typeof v === 'string' && v.length <= 1000
export const browserArgs: { [K in keyof ReturnType<typeof createBrowserApi>]: Check[] } = {
  getBrowserState: [id],
  browserNewTab: [id, opt(url)],
  browserCloseTab: [id],
  browserSelectTab: [id],
  browserNavigate: [id, url],
  browserBack: [id],
  browserForward: [id],
  browserReload: [id],
  browserClick: [id, coordinate, coordinate],
  browserType: [id, typedText],
  browserKey: [id, oneOf(...BROWSER_KEYS)],
  browserScroll: [id, coordinate, coordinate, scrollDelta, scrollDelta],
}
