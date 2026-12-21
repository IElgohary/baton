import { BROWSER_VIEW_CHANNELS } from '../shared/browser-view'

export const BROWSER_MUTATIONS = [
  'browserNewTab', 'browserCloseTab', 'browserSelectTab', 'browserNavigate',
  'browserBack', 'browserForward', 'browserReload'
] as const

const desktopOnly = new Set<string>(['getBrowserState', ...BROWSER_MUTATIONS, ...Object.values(BROWSER_VIEW_CHANNELS)])

export const isBrowserMethod = (name: string): boolean => desktopOnly.has(name)
