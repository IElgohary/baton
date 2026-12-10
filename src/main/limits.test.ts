import { describe, expect, it, vi } from 'vitest'
import type {
  ContextWindowLimitReading,
  LimitReport,
  QuotaLimitReading
} from '../shared/limits'
import { createLimits, DEFAULT_LIMIT_STALE_AFTER_MS } from './limits'
import type { Harness } from './harnesses/types'

const accountA = { kind: 'account' as const, id: 'acct-a' }
const accountB = { kind: 'account' as const, id: 'acct-b' }
const resetAt = '2026-02-01T00:00:00.000Z'

function quota(overrides: Partial<QuotaLimitReading> = {}): QuotaLimitReading {
  return {
    schemaVersion: 1,
    kind: 'quota',
    provider: 'anthropic',
    model: null,
    scope: accountA,
    limit: 100,
    used: 25,
    unit: 'tokens',
    window: 'month',
    resetAt,
    ...overrides
  }
}

function contextWindow(overrides: Partial<ContextWindowLimitReading> = {}): ContextWindowLimitReading {
  return {
    schemaVersion: 1,
    kind: 'context_window',
    provider: 'anthropic',
    model: 'claude-opus-4-5',
    scope: { kind: 'model', id: 'claude-opus-4-5' },
    maxTokens: 200_000,
    usedTokens: 1_000,
    ...overrides
  }
}

function fakeHarness(id: string, limits?: Harness['limits']): Harness {
  const harness: Harness = {
    id,
    name: id.toUpperCase(),
    bin: id,
    loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => [],
    encodeTurn: (text) => text,
    parser: () => ({ line: () => [] })
  }
  if (limits) harness.limits = limits
  return harness
}

function setup(
  harnesses: Harness[],
  options: { bins?: Record<string, string | null>; staleAfterMs?: number } = {}
) {
  let now = new Date('2026-01-01T10:00:00.000Z')
  const exec = vi.fn(async () => ({ code: 0, stdout: '', stderr: '' }))
  const limits = createLimits({
    harnesses,
    resolveBin: (id) => (id in (options.bins ?? {}) ? options.bins![id] : `/usr/bin/${id}`),
    exec,
    now: () => now,
    staleAfterMs: options.staleAfterMs ?? 60_000
  })
  return {
    limits,
    exec,
    advance(ms: number) {
      now = new Date(now.getTime() + ms)
    }
  }
}

function row(snapshot: ReturnType<ReturnType<typeof setup>['limits']['snapshot']>, id: string) {
  return snapshot.harnesses.find((h) => h.harnessId === id)!
}

describe('shared limits', () => {
  it('merges the same provider/account limit reported by two harnesses and keeps both sources', async () => {
    const claude = fakeHarness('claude', async () => ({ records: [quota()] }))
    const pi = fakeHarness('pi', async () => ({ records: [quota()] }))
    const { limits } = setup([claude, pi])

    const snapshot = await limits.refreshAll()

    expect(snapshot.limits).toHaveLength(1)
    expect(snapshot.limits[0]).toMatchObject({
      kind: 'quota',
      provider: 'anthropic',
      scope: accountA,
      limit: 100,
      status: 'available',
      checkedAt: '2026-01-01T10:00:00.000Z',
      harnessIds: ['claude', 'pi']
    })
  })

  it('does not merge limits from different account scopes', async () => {
    const claude = fakeHarness('claude', async () => ({ records: [quota()] }))
    const pi = fakeHarness('pi', async () => ({ records: [quota({ scope: accountB })] }))
    const { limits } = setup([claude, pi])

    const snapshot = await limits.refreshAll()

    expect(snapshot.limits).toHaveLength(2)
    expect(snapshot.limits.map((r) => r.harnessIds)).toEqual([['claude'], ['pi']])
    expect(snapshot.limits.map((r) => r.scope)).toEqual([accountA, accountB])
  })

  it('does not merge model-scoped context windows for different models', async () => {
    const sonnet = contextWindow({
      model: 'claude-sonnet-4-5',
      scope: { kind: 'model', id: 'claude-sonnet-4-5' }
    })
    const claude = fakeHarness('claude', async () => ({ records: [contextWindow()] }))
    const pi = fakeHarness('pi', async () => ({ records: [sonnet] }))
    const { limits } = setup([claude, pi])

    const snapshot = await limits.refreshAll()

    expect(snapshot.limits).toHaveLength(2)
    expect(snapshot.limits.map((r) => r.harnessIds)).toEqual([['claude'], ['pi']])
  })

  it('does not merge provider limits without an identifying account id', async () => {
    const anonymous = quota({ scope: { kind: 'account', id: null } })
    const claude = fakeHarness('claude', async () => ({ records: [anonymous] }))
    const pi = fakeHarness('pi', async () => ({ records: [anonymous] }))
    const { limits } = setup([claude, pi])

    const snapshot = await limits.refreshAll()

    expect(snapshot.limits).toHaveLength(2)
    expect(snapshot.limits.every((r) => r.harnessIds.length === 1)).toBe(true)
  })
})

describe('staleness', () => {
  it('keeps the last successful values but marks them stale after the threshold', async () => {
    const claude = fakeHarness('claude', async () => ({ records: [quota()] }))
    const { limits, advance } = setup([claude], { staleAfterMs: 60_000 })

    await limits.refresh('claude')
    expect(limits.snapshot().harnesses[0]).toMatchObject({
      status: 'available',
      checkedAt: '2026-01-01T10:00:00.000Z',
      error: null
    })

    advance(60_001)
    const snapshot = limits.snapshot()

    expect(snapshot.harnesses[0]).toMatchObject({
      status: 'stale',
      checkedAt: '2026-01-01T10:00:00.000Z',
      error: null
    })
    expect(snapshot.limits[0]).toMatchObject({
      kind: 'quota',
      limit: 100,
      status: 'stale',
      checkedAt: '2026-01-01T10:00:00.000Z',
      error: null
    })
  })

  it('becomes available again after a successful refresh', async () => {
    const claude = fakeHarness('claude', async () => ({ records: [quota()] }))
    const { limits, advance } = setup([claude], { staleAfterMs: 60_000 })

    await limits.refresh('claude')
    advance(60_001)
    expect(limits.snapshot().harnesses[0].status).toBe('stale')

    await limits.refresh('claude')
    expect(limits.snapshot().harnesses[0]).toMatchObject({
      status: 'available',
      checkedAt: '2026-01-01T10:01:00.001Z'
    })
  })
})

describe('refresh failures', () => {
  it('retains the last successful values and check time when a later refresh fails', async () => {
    let calls = 0
    const claude = fakeHarness('claude', async () => {
      calls += 1
      if (calls === 1) return { records: [quota()] }
      throw new Error('provider offline')
    })
    const { limits, advance } = setup([claude])

    await limits.refresh('claude')
    advance(1_000)
    const after = await limits.refresh('claude')

    expect(after).toMatchObject({
      status: 'stale',
      checkedAt: '2026-01-01T10:00:00.000Z',
      error: 'provider offline'
    })
    expect(after.records).toHaveLength(1)
    expect(after.records[0]).toMatchObject({
      kind: 'quota',
      limit: 100,
      status: 'stale',
      checkedAt: '2026-01-01T10:00:00.000Z',
      error: 'provider offline'
    })
    expect(limits.snapshot().limits[0]).toMatchObject({ limit: 100, status: 'stale' })
  })

  it('marks a harness unavailable when its first refresh fails, without inventing values', async () => {
    const claude = fakeHarness('claude', async () => {
      throw new Error('limit endpoint failed')
    })
    const { limits } = setup([claude])

    const snapshot = await limits.refreshAll()
    const claudeRow = row(snapshot, 'claude')

    expect(claudeRow).toMatchObject({
      status: 'unavailable',
      checkedAt: null,
      error: 'limit endpoint failed',
      records: []
    })
    expect(snapshot.limits).toEqual([])
  })

  it('treats an invalid report as a failed refresh', async () => {
    const claude = fakeHarness('claude', async () => ({ records: [{ kind: 'mystery' }] }) as never)
    const { limits } = setup([claude])

    const snapshot = await limits.refreshAll()

    expect(row(snapshot, 'claude')).toMatchObject({
      status: 'unavailable',
      records: [],
      error: 'Limit report contained an invalid record'
    })
  })
})

describe('unavailable data', () => {
  it('reports harnesses without the capability, without a binary, or before the first refresh as unavailable', async () => {
    const noCapability = fakeHarness('_no_capability')
    const missingBin = fakeHarness('missing_bin', async () => ({ records: [quota()] }))
    const { limits } = setup([noCapability, missingBin], { bins: { missing_bin: null } })

    expect(limits.snapshot().harnesses.every((h) => h.status === 'unavailable')).toBe(true)
    expect(limits.snapshot().limits).toEqual([])

    const snapshot = await limits.refreshAll()

    expect(row(snapshot, '_no_capability')).toMatchObject({
      status: 'unavailable',
      checkedAt: null,
      records: [],
      error: '_NO_CAPABILITY does not report limits'
    })
    expect(row(snapshot, 'missing_bin')).toMatchObject({
      status: 'unavailable',
      checkedAt: null,
      records: [],
      error: 'MISSING_BIN CLI (missing_bin) not found'
    })
    expect(snapshot.limits).toEqual([])
  })
})

describe('independent refresh failures', () => {
  it('lets refresh-all succeed when one harness fails and keeps the other harness results', async () => {
    const claude = fakeHarness('claude', async () => {
      throw new Error('claude limits unavailable')
    })
    const pi = fakeHarness('pi', async () => ({ records: [quota({ scope: accountB })] }))
    const { limits } = setup([claude, pi])

    const snapshot = await limits.refreshAll()

    expect(row(snapshot, 'claude')).toMatchObject({
      status: 'unavailable',
      records: [],
      error: 'claude limits unavailable'
    })
    expect(row(snapshot, 'pi')).toMatchObject({
      status: 'available',
      records: [expect.objectContaining({ kind: 'quota', limit: 100, scope: accountB })]
    })
    expect(snapshot.limits).toHaveLength(1)
    expect(snapshot.limits[0].harnessIds).toEqual(['pi'])
  })

  it('refreshing one harness later does not disturb another harness snapshot', async () => {
    let claudeFails = true
    const claude = fakeHarness('claude', async () => {
      if (claudeFails) throw new Error('claude limits unavailable')
      return { records: [quota()] }
    })
    const pi = fakeHarness('pi', async () => ({ records: [quota({ scope: accountB })] }))
    const { limits, advance } = setup([claude, pi])

    await limits.refreshAll()
    const piBefore = row(limits.snapshot(), 'pi')
    expect(piBefore.status).toBe('available')

    advance(1_000)
    claudeFails = false
    await limits.refresh('claude')

    const snapshot = limits.snapshot()
    expect(row(snapshot, 'claude').status).toBe('available')
    expect(row(snapshot, 'pi')).toEqual(piBefore)
    expect(snapshot.limits.map((r) => r.harnessIds)).toEqual([['claude'], ['pi']])
  })

  it('ignores a late completion that would replace a newer snapshot', async () => {
    const pending: Array<{ resolve: (report: LimitReport) => void; reject: (error: Error) => void }> = []
    const claude = fakeHarness(
      'claude',
      () =>
        new Promise<LimitReport>((resolve, reject) => {
          pending.push({ resolve, reject })
        })
    )
    const { limits } = setup([claude])

    const first = limits.refresh('claude')
    const second = limits.refresh('claude')

    pending[1].resolve({ records: [quota({ limit: 200 })] })
    await second
    expect(limits.snapshot().limits[0]).toMatchObject({ limit: 200 })

    pending[0].resolve({ records: [quota({ limit: 100 })] })
    const afterLateSuccess = await first

    expect(afterLateSuccess.records[0]).toMatchObject({ kind: 'quota', limit: 200 })
    expect(limits.snapshot().limits[0]).toMatchObject({ limit: 200, status: 'available' })
  })

  it('ignores a late failure after a newer successful snapshot', async () => {
    const pending: Array<{ resolve: (report: LimitReport) => void; reject: (error: Error) => void }> = []
    const claude = fakeHarness(
      'claude',
      () =>
        new Promise<LimitReport>((resolve, reject) => {
          pending.push({ resolve, reject })
        })
    )
    const { limits } = setup([claude])

    const first = limits.refresh('claude')
    const second = limits.refresh('claude')

    pending[1].resolve({ records: [quota()] })
    await second

    pending[0].reject(new Error('stale failure'))
    const afterLateFailure = await first

    expect(afterLateFailure).toMatchObject({ status: 'available', error: null })
    expect(afterLateFailure.records[0]).toMatchObject({ kind: 'quota', limit: 100 })
    expect(limits.snapshot().harnesses[0].error).toBeNull()
  })

  it('rejects a targeted refresh for an unknown harness', async () => {
    const { limits } = setup([fakeHarness('claude')])
    await expect(limits.refresh('nope')).rejects.toThrow(/Unknown harness "nope"/)
  })

  it('runs the harness capability with the resolved binary and exec', async () => {
    const run = vi.fn(async () => ({ records: [quota()] }))
    const claude = fakeHarness('claude', async (runBin) => {
      await runBin(['limits', '--json'])
      return run()
    })
    const { limits, exec } = setup([claude], { bins: { claude: '/opt/claude' } })

    await limits.refresh('claude')

    expect(exec).toHaveBeenCalledWith('/opt/claude', ['limits', '--json'])
  })

  it('exposes a five-minute default stale threshold', () => {
    expect(DEFAULT_LIMIT_STALE_AFTER_MS).toBe(5 * 60_000)
  })
})
