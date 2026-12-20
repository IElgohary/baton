import { useSyncExternalStore } from 'react'

const query = '(width < 48rem)'

function subscribe(onChange: () => void) {
  if (!window.matchMedia) return () => {}
  const media = window.matchMedia(query)
  media.addEventListener('change', onChange)
  return () => media.removeEventListener('change', onChange)
}

/** Use the same breakpoint as the renderer's md utilities. */
export function useMobileLayout() {
  return useSyncExternalStore(subscribe, () => window.matchMedia?.(query).matches ?? false, () => false)
}
