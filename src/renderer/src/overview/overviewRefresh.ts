import type { PushEvent } from '../../../shared/app/types'

/**
 * Only a 'changed' push means the Overview may be stale. Session and breakdown pushes stream into whatever
 * dialog is already open; refetching the whole Overview for each of them would be wasteful and janky.
 */
export const refetchesOn = (e: PushEvent) => e.type === 'changed'

/** Loads one Overview response and hands it to `publish` — unless a newer load has started meanwhile. */
export type OverviewLoader<T> = (fetch: () => Promise<T>, publish: (next: T) => void) => Promise<void>

/**
 * A burst of 'changed' pushes starts several overlapping loads. Each takes a ticket, and only the call still
 * holding the newest ticket may publish, so an older response that lands last can never win.
 */
export function createOverviewLoader<T>(): OverviewLoader<T> {
  let latest = 0
  return async (fetch, publish) => {
    const ticket = ++latest
    const next = await fetch()
    if (ticket !== latest) return
    publish(next)
  }
}
