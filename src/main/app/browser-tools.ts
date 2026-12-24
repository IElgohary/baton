import { setTimeout as delay } from 'node:timers/promises'
import type { WebContents } from 'electron'
import { BROWSER_TOOLS, type BrowserBinding, type ToolResult } from '../../shared/execution/browserTools'
import type { Browsers } from './browser'

type Host = Pick<Browsers, 'tabFor' | 'bindTab' | 'webContents' | 'getState' | 'onTabCreated' |
  'markAgentActivity' | 'navigate' | 'back' | 'forward' | 'reload' | 'newTab' | 'closeTab'>
type Command = <T = unknown>(method: string, params?: Record<string, unknown>) => Promise<T>
type Request = { method: string; url: string }
type Remote = { value?: unknown; description?: string; unserializableValue?: string; objectId?: string }
type Evaluation = { result: Remote; exceptionDetails?: { text: string; exception?: Remote } }
type AxValue = { value?: unknown }
type AxNode = {
  nodeId: string; childIds?: string[]; ignored?: boolean; backendDOMNodeId?: number
  role?: AxValue; name?: AxValue; value?: AxValue; properties?: { name: string; value: AxValue }[]
}
type TabState = {
  refs: Map<string, number>; nextRef: number; revision: number
  console: string[]; network: string[]; requests: Map<string, Request>
  ready?: Promise<unknown>; cleanup: () => void
}
// Arguments are validated against the catalog before the MCP server calls this layer.
type Args = {
  url?: string; tabId?: number; fullPage?: boolean; direction?: string; amount?: number
  ref?: string; text?: string; textGone?: string; timeMs?: number; width?: number; height?: number
  doubleClick?: boolean; button?: string; submit?: boolean; key?: string; values?: string[]; expression?: string
}

const TIMEOUT = 30_000
const BUFFER_SIZE = 200
const tools = new Map(BROWSER_TOOLS.map(tool => [tool.name, tool]))
const message = (error: unknown) => error instanceof Error ? error.message : String(error)
const text = (text: string): ToolResult => ({ content: [{ type: 'text', text }] })
const failure = (error: string): ToolResult => ({ ...text(error), isError: true })
const staleRef = (ref: string) => new Error(`Unknown or stale ref ${ref}. Take a new browser_snapshot.`)
const location = (wc: WebContents) => `URL: ${wc.getURL()}\nTitle: ${wc.getTitle()}`
const truncate = (value: string, limit: number, note = '\n[truncated]') =>
  value.length <= limit ? value : value.slice(0, limit - note.length) + note
const append = (buffer: string[], entry: string) => {
  if (buffer.length === BUFFER_SIZE) buffer.shift()
  buffer.push(entry)
}

function invalidate(state: TabState) {
  state.revision++
  state.refs.clear()
}

function snapshot(header: string, nodes: AxNode[], state: TabState) {
  const limit = 40_000
  const byId = new Map(nodes.map(node => [node.nodeId, node]))
  const children = new Set(nodes.flatMap(node => node.childIds ?? []))
  const stack = nodes.filter(node => !children.has(node.nodeId)).reverse().map(node => ({ node, depth: 0 }))
  const interactive = /^(button|link|textbox|searchbox|checkbox|radio|switch|combobox|listbox|option|slider|spinbutton|menuitem.*|tab|treeitem)$/i
  const refs = new Map<string, number>()
  const lines = [truncate(header, limit - 60)]
  let length = lines[0].length
  let visited = 0
  while (stack.length) {
    const { node, depth } = stack.pop()!
    if (!node.ignored) {
      const role = String(node.role?.value ?? 'unknown')
      const name = node.name?.value
      const states = node.properties?.map(({ name, value }) => value.value === undefined ? '' :
        value.value === true ? name : `${name}=${JSON.stringify(value.value)}`).filter(Boolean) ?? []
      const id = node.backendDOMNodeId
      const ref = id !== undefined && (name || interactive.test(role) || states.includes('focusable'))
        ? `e${state.nextRef + 1}` : undefined
      const line = '  '.repeat(Math.min(depth, limit / 2)) + role +
        (name ? ` ${JSON.stringify(name)}` : '') +
        (node.value?.value === undefined ? '' : ` value=${JSON.stringify(node.value.value)}`) +
        (states.length ? ` [${states.join(', ')}]` : '') + (ref ? ` [ref=${ref}]` : '')
      if (length + line.length + 1 > limit - 60) {
        lines.push(`[truncated: ${nodes.length - visited} more AX nodes]`)
        break
      }
      lines.push(line)
      length += line.length + 1
      if (ref) {
        state.nextRef++
        refs.set(ref, id!)
      }
    }
    visited++
    for (const childId of (node.childIds ?? []).slice().reverse()) {
      const child = byId.get(childId)
      if (child) stack.push({ node: child, depth: depth + (node.ignored ? 0 : 1) })
    }
  }
  state.refs = refs
  return lines.join('\n')
}

function evalValue(response: Evaluation) {
  if (response.exceptionDetails) {
    throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
  }
  return response.result.value ?? response.result.unserializableValue ?? response.result.value
}

async function callOnNode(cdp: Command, backendNodeId: number, functionDeclaration: string, ...values: unknown[]) {
  const { object } = await cdp<{ object: Remote }>('DOM.resolveNode', { backendNodeId })
  if (!object.objectId) throw new Error('No node found')
  try {
    return evalValue(await cdp<Evaluation>('Runtime.callFunctionOn', {
      objectId: object.objectId, functionDeclaration, returnByValue: true,
      arguments: values.map(value => ({ value }))
    }))
  } finally {
    void cdp('Runtime.releaseObject', { objectId: object.objectId }).catch(() => {})
  }
}

function historyLoad(wc: WebContents, signal: AbortSignal, start: () => void) {
  let cleanup: () => void
  return new Promise<void>((resolve, reject) => {
    const finish = () => resolve()
    const inPage = (_event: unknown, _url: string, main: boolean) => { if (main) finish() }
    const failed = (_event: unknown, _code: number, description: string, _url: string, main: boolean) => {
      if (main) reject(new Error(description))
    }
    const abort = () => reject(signal.reason)
    const destroyed = () => reject(new Error('Browser tab was closed'))
    wc.on('did-finish-load', finish)
    wc.on('did-navigate-in-page', inPage)
    wc.on('did-fail-load', failed)
    wc.once('destroyed', destroyed)
    signal.addEventListener('abort', abort, { once: true })
    cleanup = () => {
      wc.off('did-finish-load', finish)
      wc.off('did-navigate-in-page', inPage)
      wc.off('did-fail-load', failed)
      wc.off('destroyed', destroyed)
      signal.removeEventListener('abort', abort)
    }
    try { start() } catch (error) { reject(error) }
  }).finally(() => cleanup())
}

const modifierKeys = {
  Alt: { mask: 1, code: 'AltLeft', vk: 18 },
  Control: { mask: 2, code: 'ControlLeft', vk: 17 },
  Meta: { mask: 4, code: 'MetaLeft', vk: 91 },
  Shift: { mask: 8, code: 'ShiftLeft', vk: 16 }
}
const namedKeys: Record<string, number> = {
  Backspace: 8, Tab: 9, Enter: 13, Escape: 27, Space: 32,
  PageUp: 33, PageDown: 34, End: 35, Home: 36, ArrowLeft: 37,
  ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Insert: 45, Delete: 46
}

async function pressKey(cdp: Command, chord: string) {
  const parts = chord === '+' ? ['+'] : chord.replace(/\+\+$/, '+Plus').split('+')
  const target = parts.pop()!
  const modifier = (key: string) => Object.hasOwn(modifierKeys, key)
    ? modifierKeys[key as keyof typeof modifierKeys] : undefined
  if (new Set(parts).size !== parts.length || parts.some(key => !modifier(key))) throw new Error(`Invalid key chord ${chord}`)
  const targetModifier = modifier(target)
  const key = target === 'Space' ? ' ' : target === 'Plus' ? '+' : target
  const printable = [...key].length === 1
  const letter = /^[a-z]$/i.test(key)
  const digit = /^[0-9]$/.test(key)
  const code = targetModifier?.code ?? (letter ? `Key${key.toUpperCase()}` : digit ? `Digit${key}` :
    key === ' ' ? 'Space' : printable ? undefined : target)
  const vk = targetModifier?.vk ?? (Object.hasOwn(namedKeys, code ?? '') ? namedKeys[code!] :
    letter || digit ? key.toUpperCase().charCodeAt(0) : undefined)
  if (!printable && vk === undefined) throw new Error(`Unsupported key ${target}`)

  let modifiers = 0
  const dispatch = (type: string, key: string, code?: string, windowsVirtualKeyCode?: number, extra = {}) =>
    cdp('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode, modifiers, ...extra })
  const pressed: string[] = []
  try {
    for (const name of parts) {
      const { mask, code, vk } = modifier(name)!
      modifiers |= mask
      pressed.push(name)
      await dispatch('rawKeyDown', name, code, vk)
    }
    modifiers |= targetModifier?.mask ?? 0
    const typed = modifiers & 7 ? undefined : key === 'Enter' ? '\r' : printable ? key : undefined
    const effectiveKey = letter && modifiers & 8 ? key.toUpperCase() : key
    const commands = key.toLowerCase() === 'a' && (modifiers === 2 || modifiers === 4) ? ['selectAll'] : undefined
    await dispatch(typed ? 'keyDown' : 'rawKeyDown', effectiveKey, code, vk,
      { text: typed && effectiveKey !== key ? effectiveKey : typed, commands })
    modifiers &= ~(targetModifier?.mask ?? 0)
    await dispatch('keyUp', effectiveKey, code, vk)
  } finally {
    for (const name of pressed.reverse()) {
      const { mask, code, vk } = modifier(name)!
      modifiers &= ~mask
      await dispatch('keyUp', name, code, vk)
    }
  }
}

export function createBrowserTools({ browsers }: { browsers: Host }) {
  const states = new Map<number, TabState>()

  function attach(tabId: number): Promise<unknown> {
    const wc = browsers.webContents(tabId)
    const debugger_ = wc.debugger
    let state = states.get(tabId)
    if (!state) {
      const tab: TabState = {
        refs: new Map(), nextRef: 0, revision: 0, console: [], network: [], requests: new Map(),
        cleanup: () => {
          states.delete(tabId)
          wc.off('destroyed', tab.cleanup)
          wc.off('did-start-navigation', navigating)
          wc.off('did-navigate-in-page', navigatedInPage)
          debugger_.off('message', record)
          debugger_.off('detach', detached)
          if (!wc.isDestroyed() && debugger_.isAttached()) debugger_.detach()
        }
      }
      const navigating = (details: { isMainFrame: boolean; isSameDocument: boolean }) => {
        if (!details.isMainFrame) return
        invalidate(tab)
        if (details.isSameDocument) return
        tab.console.length = 0
        tab.network.length = 0
        tab.requests.clear()
      }
      const navigatedInPage = (_event: unknown, _url: string, main: boolean) => {
        if (main) invalidate(tab)
      }
      const detached = () => {
        invalidate(tab)
        tab.requests.clear()
        tab.ready = undefined
      }
      const record = (_event: unknown, method: string, params: any) => {
        switch (method) {
          case 'Runtime.consoleAPICalled':
            append(tab.console, `[${params.type}] ${(params.args as Remote[]).map(arg =>
              arg.description ?? arg.unserializableValue ?? (typeof arg.value === 'string' ? arg.value : JSON.stringify(arg.value)) ?? 'undefined'
            ).join(' ')}`)
            break
          case 'Runtime.exceptionThrown': {
            const details = params.exceptionDetails
            append(tab.console, `[exception] ${details.exception?.description ?? details.text}`)
            break
          }
          case 'Network.requestWillBeSent':
            tab.requests.set(params.requestId, { method: params.request.method, url: params.request.url })
            break
          case 'Network.responseReceived': {
            const { response, requestId } = params
            if (response.status >= 400) {
              const verb = tab.requests.get(requestId)?.method ?? 'UNKNOWN'
              append(tab.network, `${verb} ${response.url} → ${response.status} ${response.statusText}`.trimEnd())
            }
            break
          }
          case 'Network.loadingFailed': {
            const request = tab.requests.get(params.requestId)
            append(tab.network, `${request?.method ?? 'UNKNOWN'} ${request?.url ?? '(URL unavailable)'} → ${params.errorText}`)
            tab.requests.delete(params.requestId)
            break
          }
          case 'Network.loadingFinished':
            tab.requests.delete(params.requestId)
            break
        }
      }
      wc.once('destroyed', tab.cleanup)
      wc.on('did-start-navigation', navigating)
      wc.on('did-navigate-in-page', navigatedInPage)
      debugger_.on('message', record)
      debugger_.on('detach', detached)
      states.set(tabId, tab)
      state = tab
    }
    if (state.ready) return state.ready
    if (!debugger_.isAttached()) debugger_.attach('1.3')
    const tab = state
    const enabling = Promise.all(['Page', 'Runtime', 'Network', 'DOM', 'Accessibility'].map(
      domain => debugger_.sendCommand(`${domain}.enable`)))
    tab.ready = enabling
    void enabling.catch(() => { if (tab.ready === enabling) tab.ready = undefined })
    return enabling
  }

  // Install listeners before the host begins loading newly mounted or restored pages.
  const unsubscribe = browsers.onTabCreated(tabId => {
    try { void attach(tabId).catch(() => {}) } catch { /* retry on the first tool call */ }
  })

  async function run(binding: BrowserBinding, tabId: number, name: string, args: Args, signal: AbortSignal): Promise<ToolResult> {
    const wc = browsers.webContents(tabId)
    const cardTabs = () => browsers.getState(binding.taskId).tabs
    const cardTab = (id: number) => {
      const tab = cardTabs().find(tab => tab.id === id)
      if (!tab) throw new Error(`Tab ${id} is not a tab of this card`)
      return tab
    }
    switch (name) {
      case 'browser_tabs':
        return text(cardTabs().map(tab =>
          `${tab.id}${tab.id === tabId ? ' (this tab)' : ''}  ${tab.title ?? ''}  ${tab.url}`).join('\n'))
      case 'browser_tab_new': {
        const id = browsers.bindTab(binding.sessionKey, browsers.newTab(binding.taskId, args.url))
        const opened = browsers.webContents(id)
        if (opened.isLoading()) await historyLoad(opened, signal, () => {})
        return text(`Tab ${id}\n${location(opened)}`)
      }
      case 'browser_tab_select':
        return text(`Tab ${browsers.bindTab(binding.sessionKey, cardTab(args.tabId!).id)}`)
      case 'browser_tab_close': {
        const closing = cardTab(args.tabId ?? tabId)
        browsers.closeTab(closing.id)
        if (closing.id !== tabId) return text(`Closed tab ${closing.id}`)
        const id = browsers.bindTab(binding.sessionKey)
        return text(`Closed tab ${closing.id}\nTab ${id} (this tab)`)
      }
    }

    await attach(tabId)
    signal.throwIfAborted()
    const state = states.get(tabId)!
    const cdp: Command = async (method, params) => {
      signal.throwIfAborted()
      const result = await wc.debugger.sendCommand(method, params)
      signal.throwIfAborted()
      return result
    }
    const evaluate = async (expression: string) => evalValue(await cdp<Evaluation>('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true
    }))
    const withRef = async (action: (command: Command, backendNodeId: number) => Promise<ToolResult>) => {
      const ref = args.ref!
      const id = state.refs.get(ref)
      if (id === undefined) throw staleRef(ref)
      const revision = state.revision
      const refCommand: Command = async (method, params) => {
        if (state.revision !== revision) throw staleRef(ref)
        return cdp(method, params)
      }
      try { return await action(refCommand, id) } catch (error) {
        if (/no node|could not find node|node is detached|cannot find context|context was destroyed/i.test(message(error))) {
          throw staleRef(ref)
        }
        throw error
      }
    }

    switch (name) {
      case 'browser_navigate':
        try { await browsers.navigate(tabId, args.url!) } catch (error) {
          return failure(`${message(error)}\n${location(wc)}`)
        }
        return text(location(wc))
      case 'browser_back':
      case 'browser_forward':
      case 'browser_reload':
        if (name === 'browser_back' && !wc.navigationHistory.canGoBack() ||
            name === 'browser_forward' && !wc.navigationHistory.canGoForward()) return text(`No history entry\n${location(wc)}`)
        await historyLoad(wc, signal, () => {
          if (name === 'browser_back') browsers.back(tabId)
          else if (name === 'browser_forward') browsers.forward(tabId)
          else browsers.reload(tabId)
        })
        return text(location(wc))
      case 'browser_snapshot': {
        const revision = state.revision
        const { nodes } = await cdp<{ nodes: AxNode[] }>('Accessibility.getFullAXTree')
        if (revision !== state.revision) throw new Error('Page changed. Take a new browser_snapshot.')
        return text(snapshot(location(wc), nodes, state))
      }
      case 'browser_screenshot': {
        const params: Record<string, unknown> = { format: 'png' }
        if (args.fullPage) {
          const { cssContentSize } = await cdp<{ cssContentSize: { x: number; y: number; width: number; height: number } }>(
            'Page.getLayoutMetrics')
          params.captureBeyondViewport = true
          params.clip = { ...cssContentSize, scale: 1 }
        }
        const { data } = await cdp<{ data: string }>('Page.captureScreenshot', params)
        return { content: [{ type: 'image', data, mimeType: 'image/png' }] }
      }
      case 'browser_scroll': {
        const horizontal = args.direction === 'left' || args.direction === 'right'
        const sign = args.direction === 'left' || args.direction === 'up' ? -1 : 1
        const amount = args.amount === undefined ? null : Math.abs(args.amount)
        if (args.ref !== undefined) return withRef(async (command, backendNodeId) => {
          await command('DOM.scrollIntoViewIfNeeded', { backendNodeId })
          await callOnNode(command, backendNodeId, `function(horizontal, sign, amount) {
            const distance = sign * (amount ?? (horizontal ? this.clientWidth : this.clientHeight));
            this.scrollBy(horizontal ? distance : 0, horizontal ? 0 : distance);
          }`, horizontal, sign, amount)
          return text('Scrolled')
        })
        const distance = `${sign} * (${amount ?? (horizontal ? 'innerWidth' : 'innerHeight')})`
        await evaluate(`window.scrollBy(${horizontal ? distance : 0}, ${horizontal ? 0 : distance})`)
        return text('Scrolled')
      }
      case 'browser_wait_for': {
        if (args.text === undefined && args.textGone === undefined) throw new Error('Provide text, textGone or timeMs')
        const expression = `(() => {
          const visible = document.body?.innerText ?? '';
          return ${args.text === undefined ? 'true' : `visible.includes(${JSON.stringify(args.text)})`}
            && ${args.textGone === undefined ? 'true' : `!visible.includes(${JSON.stringify(args.textGone)})`};
        })()`
        while (!await evaluate(expression)) await delay(200, undefined, { signal })
        return text('Wait complete')
      }
      case 'browser_console_messages':
        return text(state.console.join('\n') || '(none)')
      case 'browser_network_errors':
        return text(state.network.join('\n') || '(none)')
      case 'browser_resize': {
        const valid = (size: number) => Number.isInteger(size) && size >= 200 && size <= 4000
        if (!valid(args.width!) || !valid(args.height!)) throw new Error('Width and height must be integers from 200 to 4000')
        await cdp('Emulation.setDeviceMetricsOverride', { width: args.width, height: args.height, deviceScaleFactor: 1, mobile: false })
        return text(`Viewport: ${args.width} × ${args.height}`)
      }
      case 'browser_hover':
      case 'browser_click':
        return withRef(async (command, backendNodeId) => {
          await command('DOM.scrollIntoViewIfNeeded', { backendNodeId })
          // A detached WebContentsView needs a compositor frame for Chromium to hit-test pointer input.
          if (await evaluate('document.hidden')) {
            await command('Page.captureScreenshot', {
              format: 'png', clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 }
            })
          }
          const { model: { content } } = await command<{ model: { content: number[] } }>('DOM.getBoxModel', { backendNodeId })
          const x = (content[0] + content[2] + content[4] + content[6]) / 4
          const y = (content[1] + content[3] + content[5] + content[7]) / 4
          await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
          if (name === 'browser_hover') return text('Hovered')
          const button = args.button ?? 'left'
          const buttons = button === 'right' ? 2 : button === 'middle' ? 4 : 1
          for (let clickCount = 1; clickCount <= (args.doubleClick ? 2 : 1); clickCount++) {
            await command('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, buttons, clickCount })
            // Always release the mouse if clicking caused a navigation.
            await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, buttons: 0, clickCount })
          }
          return text('Clicked')
        })
      case 'browser_type':
        return withRef(async (command, backendNodeId) => {
          await command('DOM.focus', { backendNodeId })
          await command('Input.insertText', { text: args.text })
          if (args.submit) await pressKey(command, 'Enter')
          return text('Typed')
        })
      case 'browser_press_key':
        await pressKey(cdp, args.key!)
        return text('Key pressed')
      case 'browser_select_option':
        return withRef(async (command, backendNodeId) => {
          const selected = await callOnNode(command, backendNodeId, `function(values) {
            if (!(this instanceof HTMLSelectElement)) throw new Error('Element is not a select');
            const options = Array.from(this.options);
            const matches = values.map(value =>
              options.find(option => option.value === value) ?? options.find(option => option.label === value));
            if (matches.includes(undefined)) throw new Error('No option matches one or more requested values');
            if (!this.multiple && matches.length > 1) throw new Error('Select accepts only one option');
            this.selectedIndex = -1;
            for (const option of matches) option.selected = true;
            this.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return matches.map(option => option.value);
          }`, args.values)
          return text(JSON.stringify(selected))
        })
      case 'browser_evaluate': {
        const value = await evaluate(args.expression!)
        return text(truncate(JSON.stringify(value) ?? 'null', 20_000))
      }
      default:
        throw new Error(`Unknown browser tool ${name}`)
    }
  }

  async function callTool(binding: BrowserBinding, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const tool = tools.get(name)
    if (!tool) return failure(`Unknown browser tool ${name}`)
    if (tool.access === 'interact' && binding.permission !== 'full') return failure(`${name} requires full browser permission`)
    try {
      const tabId = browsers.tabFor(binding.sessionKey)
      if (!browsers.getState(binding.taskId).tabs.some(tab => tab.id === tabId)) {
        return failure(`Tab ${tabId} is not a tab of this card`)
      }
      browsers.markAgentActivity(tabId, true)
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        // The capped timer itself is the deadline for a fixed wait.
        if (name === 'browser_wait_for' && typeof args.timeMs === 'number') {
          const duration = Math.max(0, Math.min(TIMEOUT, args.timeMs))
          await new Promise<void>(resolve => { timer = setTimeout(resolve, duration) })
          return text('Wait complete')
        }
        const work = run(binding, tabId, name, args, controller.signal)
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`${name} timed out after 30 seconds`)
            reject(error)
            controller.abort(error)
          }, TIMEOUT)
        })
        return await Promise.race([work, deadline])
      } finally {
        clearTimeout(timer)
        browsers.markAgentActivity(tabId, false)
      }
    } catch (error) {
      return failure(message(error))
    }
  }

  return {
    callTool,
    dispose() {
      unsubscribe()
      for (const state of states.values()) state.cleanup()
    }
  }
}
