import { BROWSER_MUTATIONS } from './browser-ipc'

/**
 * Which API methods ask the renderer to refetch after they succeed. Browser events are pushed directly
 * by the browser host. Add future browser-only mutations to QUIET_METHODS to avoid a second push.
 *
 * Reads (`list*`/`get*`) never do. A method that only changes state the renderer already owns locally is
 * quiet too: `refreshLimits` returns the new snapshot in its own result, so emitting the renderer-wide
 * `changed` event would refetch every board for a limits-only update.
 */
export const QUIET_METHODS: ReadonlySet<string> = new Set(['refreshLimits', ...BROWSER_MUTATIONS])

export function emitsChanged(name: string): boolean {
  return !QUIET_METHODS.has(name) && !/^(list|get)/.test(name)
}
