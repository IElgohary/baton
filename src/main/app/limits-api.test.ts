import { expect, test } from 'vitest'
import type { QuotaLimitReading } from '../../shared/usage/limits'
import type { Harness } from '../harnesses/types'
import { createApi } from './api'
import { createDb } from '../platform/db'
import { createLimits } from '../usage/limits'
import { fake } from '../../../test/fake-harness'

const quota: QuotaLimitReading = {
  schemaVersion: 1,
  kind: 'quota',
  provider: 'anthropic',
  model: null,
  scope: { kind: 'account', id: 'acct-a' },
  limit: 100,
  used: 25,
  unit: 'percent',
  window: 'week',
  resetAt: '2026-02-08T00:00:00.000Z'
}

/** The real refresh service, two harnesses, and stubbed side effects. */
async function setup() {
  const db = createDb(':memory:')
  const calls: string[] = []
  const good: Harness = {
    ...fake,
    id: 'good',
    name: 'Good',
    // Uses the resolved binary exactly as a real adapter would.
    limits: async (run) => { await run(['usage']); return { records: [quota] } }
  }
  const bad: Harness = {
    ...fake,
    id: 'bad',
    name: 'Bad',
    limits: async () => { throw new Error('quota endpoint offline') }
  }
  const harnesses = [good, bad]
  const limits = createLimits({
    harnesses,
    resolveBin: (id) => `/usr/local/bin/${id}`,
    exec: async (bin) => {
      calls.push(bin)
      return { code: 0, stdout: '', stderr: '' }
    }
  })
  const api = createApi({
    db, harnesses, limits,
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never, prs: {} as never,
    git: {} as never,
    exec: async (bin) => {
      calls.push(bin)
      return { code: 0, stdout: '', stderr: '' }
    },
    resolveBin: (id) => `/usr/local/bin/${id}`,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  return { api, calls }
}

test('a limit read is side-effect free and reports every harness as not yet checked', async () => {
  const { api, calls } = await setup()

  const before = api.getLimits()

  expect(calls).toEqual([]) // reading never runs a harness command
  expect(before.limits).toEqual([])
  expect(before.harnesses.map((h) => [h.harnessId, h.status, h.checkedAt]))
    .toEqual([['good', 'unavailable', null], ['bad', 'unavailable', null]])
  expect(before.harnesses[0].error).toMatch(/not been refreshed/i)
})

test('a refresh where one harness fails keeps the other harness readable', async () => {
  const { api, calls } = await setup()

  const refreshed = await api.refreshLimits()

  // One provider failure is isolated: the call resolves with a snapshot, not a rejection.
  const bad = refreshed.harnesses.find((h) => h.harnessId === 'bad')
  expect(bad).toMatchObject({ status: 'unavailable', checkedAt: null })
  expect(bad?.error).toContain('quota endpoint offline')
  expect(bad?.records).toEqual([])

  const good = refreshed.harnesses.find((h) => h.harnessId === 'good')
  expect(good?.status).toBe('available')
  expect(good?.checkedAt).not.toBeNull()
  expect(good?.records).toEqual([
    expect.objectContaining({ kind: 'quota', provider: 'anthropic', limit: 100, used: 25, unit: 'percent', window: 'week' })
  ])
  expect(refreshed.limits).toEqual([
    expect.objectContaining({ kind: 'quota', harnessIds: ['good'], status: 'available' })
  ])

  // The successful provider's quota stays readable through the plain snapshot read afterwards.
  expect(api.getLimits()).toEqual(refreshed)
  expect(calls).toEqual(['/usr/local/bin/good'])
})

test('a later failure marks the last values stale instead of erasing them', async () => {
  const db = createDb(':memory:')
  let online = true
  const flaky: Harness = {
    ...fake,
    id: 'flaky',
    name: 'Flaky',
    limits: async () => {
      if (!online) throw new Error('refresh failed: 429')
      return { records: [quota] }
    }
  }
  const limits = createLimits({
    harnesses: [flaky],
    resolveBin: () => '/usr/local/bin/flaky',
    exec: async () => ({ code: 0, stdout: '', stderr: '' })
  })
  const api = createApi({
    db, harnesses: [flaky], limits,
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never, prs: {} as never,
    git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveBin: () => '/usr/local/bin/flaky',
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  const available = await api.refreshLimits()
  expect(available.harnesses[0].status).toBe('available')

  online = false
  const stale = await api.refreshLimits()
  expect(stale.harnesses[0]).toMatchObject({
    status: 'stale',
    error: 'refresh failed: 429',
    checkedAt: available.harnesses[0].checkedAt
  })
  expect(stale.limits).toEqual([expect.objectContaining({ kind: 'quota', status: 'stale', used: 25 })])
})
