// @vitest-environment happy-dom
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { HarnessInfo, Settings as SettingsData } from '../../shared/types'
import { HarnessCard, harnessState, NOTIFY_LABELS, Settings } from './Settings'
import { clickDom, mountDom } from './testDom'

const h = (o: Partial<HarnessInfo> = {}): HarnessInfo => ({
  id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '2.1', loggedIn: true, authDetail: 'Signed in', models: [], ...o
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

it('shows the browser checkbox and saves each change', async () => {
  const settings: SettingsData = {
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
