import { clickDom, mountDom } from '../ui/testDom'
import type { Settings as SettingsT } from '../../../shared/settings/types'
import * as api from '../app/api'
import { Settings } from './Settings'
import { describe, afterEach, vi } from 'vitest'
// @vitest-environment happy-dom
import { act as reactAct } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { HarnessCard, harnessState, NOTIFY_LABELS } from './Settings'

const h = (o: Partial<HarnessInfo> = {}): HarnessInfo => ({
  id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '2.1', loggedIn: true, authDetail: 'Signed in', models: [], added: false, ...o
})
const card = (o: Partial<HarnessInfo> = {}, override = '') => renderToStaticMarkup(
  <HarnessCard h={h(o)} override={override} act={(p) => p} onOverride={() => {}} />)

it('says whether each agent is usable, and what to do if not', () => {
  expect(harnessState(h())).toEqual({ label: 'Ready', tone: 'success' })
  expect(harnessState(h({ loggedIn: false }))).toEqual({ label: 'Sign in needed', tone: 'attention' })
  expect(harnessState(h({ path: null, loggedIn: false }))).toEqual({ label: 'Not installed', tone: 'danger' })
  expect(card({ loggedIn: false })).toContain('>Sign in<')
  expect(card()).not.toContain('>Sign in<')
  expect(card({ path: null })).toContain('was not found on your PATH')
})

it('folds the binary override away unless it is set or the CLI is missing', () => {
  expect(card()).toMatch(/<details class="mt-2">/)
  expect(card({}, '/opt/claude')).toMatch(/<details class="mt-2" open="">/)
  expect(card({ path: null })).toMatch(/<details class="mt-2" open="">/)
})

it('offers a desktop notification toggle for environment-blocked cards', () => {
  expect(NOTIFY_LABELS.blocked).toBe('A card is paused by an environment problem')
})

it('renders added harness rows with Sign in, Rename, Remove and no binary override', () => {
  const addedHtml = card({ id: 'claude-1', name: 'Work', added: true, loggedIn: true, authDetail: 'Signed in to Acme Inc' })
  expect(addedHtml).toContain('Claude Code account')
  expect(addedHtml).toContain('Signed in to Acme Inc')
  expect(addedHtml).toContain('>Sign in<')
  expect(addedHtml).toContain('>Rename<')
  expect(addedHtml).toContain('>Remove<')
  expect(addedHtml).not.toContain('Use a different binary')

  expect(card({ id: 'claude-1', name: 'Work', added: true, path: null, loggedIn: false })).not.toContain('>Sign in<')

  const builtinHtml = card({ added: false, loggedIn: true })
  expect(builtinHtml).not.toContain('>Sign in<')
  expect(builtinHtml).not.toContain('>Rename<')
  expect(builtinHtml).not.toContain('>Remove<')
  expect(builtinHtml).toContain('Use a different binary')
})

const baseSettings: SettingsT = {
  binPaths: {},
  maxConcurrency: 2,
  maxTurns: 20,
  idleTimeoutMin: 15,
  maxFailureBounces: 3,
  notifications: { question: true, done: true, failed: true, finished: true, epic: true, blocked: true },
  browserEnabled: true,
  remoteAccess: false,
  billingModes: {}
}

function setInputValue(el: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(el, value)
  el.dispatchEvent(new Event('input', { bubbles: true }))
  el.dispatchEvent(new Event('change', { bubbles: true }))
}

describe('Settings harness management', () => {
  let host: HTMLDivElement | null = null
  let root: Root | null = null

  afterEach(async () => {
    vi.restoreAllMocks()
    delete (window as { confirm?: unknown }).confirm
    if (root) {
      await reactAct(async () => { root!.unmount() })
      root = null
    }
    host?.remove()
    host = null
  })

  async function mount(node: React.ReactNode) {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    host = document.createElement('div')
    document.body.appendChild(host)
    root = createRoot(host)
    await reactAct(async () => { root!.render(node) })
    return host
  }

  it('adds a Claude Code harness, reloads on success, and keeps form open on server error', async () => {
    const reload = vi.fn(async () => {})
    const callSpy = vi.spyOn(api, 'call').mockImplementation((async (method: string) => {
      if (method === 'getSettings') return baseSettings
      if (method === 'getRemoteAccess') return { urls: [], error: null }
      if (method === 'addHarness') throw new Error('Name already in use')
      return undefined
    }) as never)

    const el = await mount(<Settings harnesses={[h()]} reload={reload} act={(p) => p.catch(() => undefined)} />)
    const addBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Add harness')!
    await reactAct(async () => { addBtn.click() })

    const select = el.querySelector('select[aria-label="Harness type"]') as HTMLSelectElement
    expect(select.options.length).toBe(1)
    expect(select.options[0].value).toBe('claude')
    expect(select.options[0].textContent).toBe('Claude Code')

    const input = el.querySelector('input[aria-label="Harness name"]') as HTMLInputElement
    await reactAct(async () => { setInputValue(input, 'Work') })

    const form = input.closest('form')!
    await reactAct(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })

    expect(callSpy).toHaveBeenCalledWith('addHarness', 'claude', 'Work')
    expect(el.textContent).toContain('Name already in use')
    expect(el.querySelector('input[aria-label="Harness name"]')).not.toBeNull()
    expect(reload).not.toHaveBeenCalled()

    callSpy.mockImplementation((async (method: string) => {
      if (method === 'addHarness') return h({ id: 'claude-1', name: 'Work', added: true })
      return undefined
    }) as never)
    await reactAct(async () => { form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })

    expect(reload).toHaveBeenCalledWith(true)
    expect(el.querySelector('input[aria-label="Harness name"]')).toBeNull()
  })

  it('renames and removes an added harness with confirmation', async () => {
    const onChanged = vi.fn(async () => {})
    const callSpy = vi.spyOn(api, 'call').mockResolvedValue(undefined as never)
    const confirmSpy = vi.fn()
    window.confirm = confirmSpy

    const el = await mount(
      <HarnessCard h={h({ id: 'claude-1', name: 'Work', added: true })} override="" act={(p) => p} onOverride={() => {}} onChanged={onChanged} />
    )

    const renameBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Rename')!
    await reactAct(async () => { renameBtn.click() })
    const renameInput = el.querySelector('input[aria-label="Rename Work"]') as HTMLInputElement
    await reactAct(async () => { setInputValue(renameInput, 'Company') })
    await reactAct(async () => { renameInput.closest('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })) })

    expect(callSpy).toHaveBeenCalledWith('renameHarness', 'claude-1', 'Company')
    expect(onChanged).toHaveBeenCalledTimes(1)

    confirmSpy.mockReturnValueOnce(false)
    const removeBtn = Array.from(el.querySelectorAll('button')).find((b) => b.textContent === 'Remove')!
    await reactAct(async () => { removeBtn.click() })
    expect(callSpy).not.toHaveBeenCalledWith('removeHarness', expect.anything())

    confirmSpy.mockReturnValueOnce(true)
    callSpy.mockRejectedValueOnce(new Error('Still used by board Alpha'))
    await reactAct(async () => { removeBtn.click() })
    expect(callSpy).toHaveBeenCalledWith('removeHarness', 'claude-1')
    expect(el.textContent).toContain('Still used by board Alpha')

    confirmSpy.mockReturnValueOnce(true)
    callSpy.mockResolvedValueOnce(undefined as never)
    await reactAct(async () => { removeBtn.click() })
    expect(onChanged).toHaveBeenCalledTimes(2)
  })
})

it('shows the browser checkbox and saves each change', async () => {
  const settings: SettingsT = {
    maxConcurrency: 3, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 3, binPaths: {},
    remoteAccess: false, browserEnabled: true,
    notifications: { question: true, done: true, failed: true, finished: true, epic: true, blocked: true }
  }
  const invoke = vi.fn(async (method: string) => {
    if (method === 'getSettings') return settings
    if (method === 'getRemoteAccess') return { urls: [], error: null }
  })
  window.api = { invoke, on: () => () => {} }
  const { container, unmount } = await mountDom(<Settings harnesses={[]} reload={async () => {}} act={(p) => p} />)
  try {
    const label = [...container.querySelectorAll('label')].find((label) => label.textContent?.includes("Let agents use Baton's browser"))
    const checkbox = label?.querySelector<HTMLInputElement>('input[type="checkbox"]')
    expect(checkbox?.checked).toBe(true)
    expect(container.querySelector('#browser-enabled-help')?.textContent).toBe('Applies to new sessions.')
    await clickDom(checkbox!)
    expect(checkbox?.checked).toBe(false)
    expect(invoke).toHaveBeenLastCalledWith('saveSettings', { ...settings, browserEnabled: false })
    await clickDom(checkbox!)
    expect(checkbox?.checked).toBe(true)
    expect(invoke).toHaveBeenLastCalledWith('saveSettings', settings)
  } finally {
    await unmount()
  }
})
