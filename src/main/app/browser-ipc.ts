import { BROWSER_VIEW_CHANNELS } from '../../shared/execution/browser-view'

/** API methods that change a card's tabs or page. Quiet: browser pushes tell the renderer what changed. */
export const BROWSER_MUTATIONS = [
  'browserNewTab', 'browserCloseTab', 'browserSelectTab', 'browserNavigate',
  'browserBack', 'browserForward', 'browserReload',
  'browserClick', 'browserType', 'browserKey', 'browserScroll'
] as const

const windowChannels = new Set<string>(Object.values(BROWSER_VIEW_CHANNELS))

/** The window-attached view channels exist only in the desktop window, so the remote server refuses them. */
export const isWindowChannel = (name: string): boolean => windowChannels.has(name)
