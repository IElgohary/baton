export interface BrowserViewRect {
  x: number
  y: number
  width: number
  height: number
}

export const BROWSER_VIEW_CHANNELS = {
  attach: 'browserViewAttach',
  setBounds: 'browserViewBounds',
  detach: 'browserViewDetach'
} as const

export interface BrowserViewBridge {
  attach(tabId: number, rect: BrowserViewRect): Promise<void>
  setBounds(tabId: number, rect: BrowserViewRect): Promise<void>
  detach(tabId: number): Promise<void>
}

/** The viewport the remote view renders at. Frames are this size, so a tap maps 1:1 to the page. */
export const PHONE_VIEWPORT = { width: 390, height: 844 } as const

/** One JPEG of a card's selected tab, pushed to remote viewers while someone watches. */
export interface BrowserFrame {
  tabId: number
  width: number
  height: number
  /** Base64-encoded JPEG. */
  jpeg: string
}

/** Keys a remote viewer may send. Anything else is refused, so a remote client can't press arbitrary chords. */
export const BROWSER_KEYS = [
  'Enter', 'Backspace', 'Tab', 'Escape', 'Delete', 'Home', 'End', 'PageUp', 'PageDown',
  'ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown'
] as const
export type BrowserKey = (typeof BROWSER_KEYS)[number]
