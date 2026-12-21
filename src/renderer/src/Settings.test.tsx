import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { HarnessInfo } from '../../shared/types'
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
