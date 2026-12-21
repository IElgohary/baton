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
