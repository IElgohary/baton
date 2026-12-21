export type BrowserBinding = { taskId: number; sessionKey: string; permission: 'read' | 'full' }
export type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' })[]; isError?: boolean }
type Schema = { type: string; properties?: Record<string, Schema>; required?: string[]; additionalProperties?: boolean; enum?: string[]; items?: Schema; minimum?: number; maximum?: number }
export type BrowserTool = { name: string; description: string; inputSchema: Schema; access: 'observe' | 'interact' }
const s = { type: 'string' }, b = { type: 'boolean' }, n = { type: 'number' }
const choice = (...values: string[]): Schema => ({ type: 'string', enum: values })
const tool = (name: string, description: string, properties: Record<string, Schema> = {}, required: string[] = [], access: 'observe' | 'interact' = 'observe'): BrowserTool => ({ name: `browser_${name}`, description, inputSchema: { type: 'object', properties, required, additionalProperties: false }, access })
export const BROWSER_TOOLS: BrowserTool[] = [
  tool('navigate', 'Navigate your tab to a URL.', { url: s }, ['url']),
  tool('back', 'Go back in your tab history.'), tool('forward', 'Go forward in your tab history.'), tool('reload', 'Reload your tab.'),
  tool('snapshot', 'Get the URL, title, and accessibility tree with element refs for subsequent tools.'),
  tool('screenshot', 'Capture a PNG screenshot of your tab.', { fullPage: b }),
  tool('scroll', 'Scroll the page or an element identified by a snapshot ref; amount defaults to one viewport.', { direction: choice('up', 'down', 'left', 'right'), amount: n, ref: s }, ['direction']),
  tool('wait_for', 'Wait for text to appear or disappear, or wait a number of milliseconds (maximum 30000).', { text: s, textGone: s, timeMs: { type: 'number', minimum: 0, maximum: 30000 } }),
  tool('console_messages', 'Get browser console messages.'), tool('network_errors', 'Get browser network errors.'), tool('tabs', 'List the card tabs and identify your tab.'),
  tool('resize', 'Resize the browser viewport.', { width: n, height: n }, ['width', 'height']),
  tool('click', 'Click an element identified by a snapshot ref.', { ref: s, element: s, doubleClick: b, button: choice('left', 'right', 'middle') }, ['ref'], 'interact'),
  tool('type', 'Type text into an element identified by a snapshot ref.', { ref: s, text: s, submit: b }, ['ref', 'text'], 'interact'),
  tool('press_key', 'Press a key or chord such as Enter, ArrowDown, or Control+a.', { key: s }, ['key'], 'interact'),
  tool('select_option', 'Select values in an element identified by a snapshot ref.', { ref: s, values: { type: 'array', items: s } }, ['ref', 'values'], 'interact'),
  tool('hover', 'Hover over an element identified by a snapshot ref.', { ref: s }, ['ref'], 'interact'),
  tool('evaluate', 'Evaluate JavaScript in your tab.', { expression: s }, ['expression'], 'interact'),
  tool('tab_new', 'Open a new tab, optionally at a URL.', { url: s }, [], 'interact'), tool('tab_select', 'Select a card tab by ID.', { tabId: n }, ['tabId'], 'interact'), tool('tab_close', 'Close a card tab by ID, or your current tab.', { tabId: n }, [], 'interact')
]
export const OBSERVE_TOOLS = BROWSER_TOOLS.filter(t => t.access === 'observe').map(t => t.name)
export const INTERACT_TOOLS = BROWSER_TOOLS.filter(t => t.access === 'interact').map(t => t.name)
