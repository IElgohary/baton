import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPricingCatalog, parseModelsCatalog } from './pricingCatalog'
import { priceUsage } from '../../shared/usage/pricing'
import { emptyTokenCounts } from '../../shared/usage/observations'

const payload = (input = 2) => ({ openai: { models: {
  'test-model': { cost: { input, output: 8, cache_read: 0.2 } },
  tiered: { cost: { input: 1, output: 2, tiers: [{}] } }
} }, anthropic: { models: {} }, google: { models: {} }, openrouter: { models: {} } })
const response = (data: unknown) => (async () => new Response(JSON.stringify(data), { status: 200 })) as typeof fetch
const instant = (value: string) => () => new Date(value)

describe('refreshable price catalog', () => {
  it('uses only valid flat token rates and does not backdate a fetched price', () => {
    const cards = parseModelsCatalog(payload(), '2026-01-01T00:00:00.000Z')
    expect(cards).toHaveLength(1)
    expect(cards[0]).toMatchObject({ model: 'test-model', effectiveFrom: '2026-01-01T00:00:00.000Z', rates: { input: 2, output: 8 } })
    expect(() => parseModelsCatalog({}, '2026-01-01T00:00:00.000Z')).toThrow()
  })

  it('persists snapshots, preserves historical prices, and survives a failed refresh', async () => {
    const file = join(mkdtempSync(join(tmpdir(), 'baton-prices-')), 'prices.json')
    const first = createPricingCatalog(file, { fetcher: response(payload()), now: instant('2026-01-01T00:00:00.000Z') })
    expect((await first.refresh()).checkedAt).toBe('2026-01-01T00:00:00.000Z')
    const second = createPricingCatalog(file, { fetcher: response(payload(3)), now: instant('2026-02-01T00:00:00.000Z') })
    const state = await second.refresh()
    const cards = state.catalog.rateCards.filter((card) => card.model === 'test-model')
    expect(cards.map((card) => [card.rates.input, card.effectiveFrom, card.effectiveTo])).toEqual([
      [2, '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'],
      [3, '2026-02-01T00:00:00.000Z', null]
    ])
    const before = readFileSync(file, 'utf8')
    const offline = createPricingCatalog(file, { fetcher: (async () => { throw new Error('offline') }) as typeof fetch })
    const failed = await offline.refresh()
    expect(failed.error).toBe('offline')
    expect(readFileSync(file, 'utf8')).toBe(before)
    const input = { model: { provider: 'openai', requestedModel: null, resolvedModel: 'test-model' }, tokens: { ...emptyTokenCounts(), input: 1_000_000, output: 0 }, billingBasis: 'subscription' as const, observedAt: '2026-01-15T00:00:00.000Z' }
    expect(priceUsage(input, failed.catalog).estimate?.amount).toBe(2)
    expect(priceUsage({ ...input, observedAt: '2025-12-31T00:00:00.000Z' }, failed.catalog).coverage).toBe('unpriced')
  })
})
