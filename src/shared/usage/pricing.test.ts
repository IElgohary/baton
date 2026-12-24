import { describe, expect, it } from 'vitest'
import { TOKEN_CATEGORIES, emptyTokenCounts, type TokenCounts } from './observations'
import {
  RATE_CARD_CATALOG,
  SEED_PRICING_CATALOG,
  priceUsage,
  resolveCanonicalModel,
  roundUsd,
  validatePricingCatalog,
  type PriceUsageInput,
  type PricingCatalog,
  type RateCard
} from './pricing'

function tokens(overrides: Partial<TokenCounts> = {}): TokenCounts {
  return { ...emptyTokenCounts(), input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, ...overrides }
}

const CARD: RateCard = {
  provider: 'test',
  model: 'model-a',
  aliases: ['alias-a', 'test/model-a', 'ALIAS-A'],
  effectiveFrom: '2026-01-01T00:00:00.000Z',
  effectiveTo: '2026-02-01T00:00:00.000Z',
  rates: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75, reasoning: 100 },
  overlaps: [{ category: 'reasoning', includedIn: 'output' }],
  source: 'test'
}

const CARD_NEXT: RateCard = {
  ...CARD,
  effectiveFrom: '2026-02-01T00:00:00.000Z',
  effectiveTo: null,
  rates: { input: 6, output: 30, cache_read: 0.6, cache_write: 7.5, reasoning: 200 }
}

const CATALOG: PricingCatalog = { rateCards: [CARD, CARD_NEXT], aliases: [] }

const PARTIAL_CARD: RateCard = {
  ...CARD,
  model: 'model-partial',
  aliases: ['partial'],
  rates: { input: 3, output: 15 }
}

function input(overrides: Partial<PriceUsageInput> = {}): PriceUsageInput {
  return {
    model: { provider: 'test', requestedModel: null, resolvedModel: 'model-a' },
    tokens: tokens(),
    billingBasis: 'metered',
    observedAt: '2026-01-15T00:00:00.000Z',
    ...overrides
  }
}

describe('model aliases', () => {
  it('resolves Claude aliases and exact ids to canonical models', () => {
    expect(resolveCanonicalModel({ provider: 'anthropic', requestedModel: 'opus', resolvedModel: null })).toEqual({
      provider: 'anthropic',
      model: 'claude-opus-4-5'
    })
    expect(resolveCanonicalModel({ provider: 'anthropic', requestedModel: 'sonnet', resolvedModel: null })).toEqual({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5'
    })
    // The harness resolves `haiku` to the newest Haiku; that model has no verified rate card in the seed.
    expect(resolveCanonicalModel({ provider: 'anthropic', requestedModel: 'haiku', resolvedModel: null })).toEqual({
      provider: 'anthropic',
      model: 'claude-haiku-5-5'
    })
    expect(
      resolveCanonicalModel({ provider: 'anthropic', requestedModel: 'claude-opus-4-5-20251101', resolvedModel: null })
    ).toEqual({ provider: 'anthropic', model: 'claude-opus-4-5' })
  })

  it('resolves provider-qualified ids, case and whitespace differences', () => {
    expect(
      resolveCanonicalModel({ provider: null, requestedModel: '  Anthropic/Claude-Opus-4-5  ', resolvedModel: null })
    ).toEqual({ provider: 'anthropic', model: 'claude-opus-4-5' })
    expect(
      resolveCanonicalModel({ provider: 'openrouter', requestedModel: 'openrouter/qwen/qwen3-coder', resolvedModel: null })
    ).toEqual({ provider: 'openrouter', model: 'qwen/qwen3-coder' })
    expect(
      resolveCanonicalModel({ provider: null, requestedModel: 'litellm/moonshotai.kimi-k3', resolvedModel: null })
    ).toEqual({ provider: 'litellm', model: 'moonshotai.kimi-k3' })
  })

  it('prices an alias with the canonical rate card', () => {
    const result = priceUsage(
      input({ model: { provider: 'test', requestedModel: 'alias-a', resolvedModel: null } }),
      CATALOG
    )
    expect(result.coverage).toBe('priced')
    expect(result.rateCard?.model).toBe('model-a')
  })

  it('prices a seeded Claude alias from its canonical card', () => {
    const result = priceUsage(
      input({
        model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: null },
        tokens: tokens({ input: 1_000_000 }),
        billingBasis: 'subscription',
        observedAt: '2026-01-15T00:00:00.000Z'
      }),
      SEED_PRICING_CATALOG
    )
    expect(result.coverage).toBe('priced')
    expect(result.estimate?.amount).toBe(5)
    expect(result.rateCard?.model).toBe('claude-opus-4-5')
  })

  it('leaves unknown aliases/models unpriced', () => {
    const result = priceUsage(
      input({ model: { provider: 'test', requestedModel: 'not-a-model', resolvedModel: null } }),
      CATALOG
    )
    expect(result.coverage).toBe('unpriced')
    expect(result.missing.model).toBe(true)
    expect(result.rateCard).toBeNull()
  })

  it('keeps known-but-unrated harness models distinct from unknown models', () => {
    const result = priceUsage(
      input({ model: { provider: 'anthropic', requestedModel: 'fable', resolvedModel: null } }),
      SEED_PRICING_CATALOG
    )
    expect(result.coverage).toBe('unpriced')
    expect(result.missing.model).toBe(false)
    expect(result.missing.rateCard).toBe(true)
    expect(result.rateCard).toBeNull()
  })
})

describe('date boundaries', () => {
  const millionInput = tokens({ input: 1_000_000 })

  it('is unpriced before the first effective date', () => {
    const result = priceUsage(input({ observedAt: '2025-12-31T23:59:59.999Z', tokens: millionInput }), CATALOG)
    expect(result.coverage).toBe('unpriced')
    expect(result.missing.rateCard).toBe(true)
    expect(result.rateCard).toBeNull()
  })

  it('includes the exact effectiveFrom instant', () => {
    const result = priceUsage(
      input({ observedAt: '2026-01-01T00:00:00.000Z', tokens: millionInput, billingBasis: 'subscription' }),
      CATALOG
    )
    expect(result.coverage).toBe('priced')
    expect(result.estimate?.amount).toBe(3)
    expect(result.rateCard?.effectiveFrom).toBe(CARD.effectiveFrom)
  })

  it('excludes the exact effectiveTo instant and selects the next card', () => {
    const result = priceUsage(
      input({ observedAt: '2026-02-01T00:00:00.000Z', tokens: millionInput, billingBasis: 'subscription' }),
      CATALOG
    )
    expect(result.coverage).toBe('priced')
    expect(result.estimate?.amount).toBe(6)
    expect(result.rateCard?.effectiveFrom).toBe(CARD_NEXT.effectiveFrom)
  })

  it('selects the correct historical entry between boundaries', () => {
    const first = priceUsage(
      input({ observedAt: '2026-01-31T23:59:59.999Z', tokens: millionInput, billingBasis: 'subscription' }),
      CATALOG
    )
    const second = priceUsage(
      input({ observedAt: '2026-02-01T00:00:00.000Z', tokens: millionInput, billingBasis: 'subscription' }),
      CATALOG
    )
    expect(first.estimate?.amount).toBe(3)
    expect(second.estimate?.amount).toBe(6)
  })

  it('treats an unparseable observation date as no applicable card', () => {
    const result = priceUsage(input({ observedAt: 'not-a-date', tokens: millionInput }), CATALOG)
    expect(result.coverage).toBe('unpriced')
    expect(result.missing.rateCard).toBe(true)
  })
})

describe('reported charges', () => {
  it('preserves a provider-reported amount exactly', () => {
    const charge = { amount: 0.123456, currency: 'USD', source: 'harness' as const }
    const result = priceUsage(input({ reportedCharge: charge }), CATALOG)
    expect(result.reportedCharge).toEqual(charge)
    expect(result.estimate).toBeNull()
  })

  it('preserves a reported zero', () => {
    const charge = { amount: 0, currency: 'USD', source: 'harness' as const }
    const result = priceUsage(input({ reportedCharge: charge }), CATALOG)
    expect(result.reportedCharge).toEqual(charge)
    expect(result.reportedCharge?.amount).toBe(0)
  })

  it('keeps a missing reported charge as null', () => {
    expect(priceUsage(input(), CATALOG).reportedCharge).toBeNull()
  })

  it('does not overwrite the provider charge with an estimate', () => {
    const charge = { amount: 0.42, currency: 'USD', source: 'harness' as const }
    const result = priceUsage(
      input({ billingBasis: 'subscription', reportedCharge: charge, tokens: tokens({ input: 1_000_000 }) }),
      CATALOG
    )
    expect(result.reportedCharge).toEqual(charge)
    expect(result.estimate).toMatchObject({ amount: 3, source: 'rate_card', label: 'api_equivalent' })
  })
})

describe('subscription estimates', () => {
  it('produces a clearly labelled API-equivalent estimate', () => {
    const result = priceUsage(
      input({
        billingBasis: 'subscription',
        tokens: tokens({
          input: 1_000_000,
          output: 500_000,
          cache_read: 2_000_000,
          cache_write: 100_000,
          reasoning: 250_000
        })
      }),
      CATALOG
    )

    expect(result.coverage).toBe('priced')
    expect(result.reportedCharge).toBeNull()
    expect(result.estimate).toEqual({
      amount: 11.475,
      currency: 'USD',
      source: 'rate_card',
      label: 'api_equivalent',
      rateCard: {
        provider: 'test',
        model: 'model-a',
        effectiveFrom: CARD.effectiveFrom,
        effectiveTo: CARD.effectiveTo
      }
    })
  })

  it('does not turn metered usage into an estimate', () => {
    const result = priceUsage(input({ billingBasis: 'metered' }), CATALOG)
    expect(result.coverage).toBe('priced')
    expect(result.estimate).toBeNull()
  })
})

describe('missing prices and details', () => {
  it('marks a known model with a missing category rate as partial', () => {
    const result = priceUsage(
      input({
        model: { provider: 'test', requestedModel: 'model-partial', resolvedModel: null },
        tokens: tokens({ input: 1_000_000, cache_read: 1_000, cache_write: 1_000 })
      }),
      { rateCards: [PARTIAL_CARD] }
    )
    expect(result.coverage).toBe('partial')
    expect(result.missing.rateCategories).toEqual(['cache_read', 'cache_write'])
  })

  it('does not treat missing token details as zero', () => {
    const result = priceUsage(
      input({ tokens: tokens({ input: 1_000_000, output: null, cache_read: null, cache_write: null, reasoning: null }) }),
      CATALOG
    )
    expect(result.coverage).toBe('partial')
    expect(result.missing.tokenCategories).toEqual(['output', 'cache_read', 'cache_write', 'reasoning'])
    expect(result.breakdown.find((entry) => entry.category === 'input')?.amount).toBe(3)
    expect(result.breakdown.find((entry) => entry.category === 'output')).toEqual({
      category: 'output',
      tokens: null,
      ratePerMillion: 15,
      amount: null
    })
  })

  it('marks an unknown model as unpriced', () => {
    const result = priceUsage(
      input({ model: { provider: 'test', requestedModel: 'unknown', resolvedModel: null } }),
      CATALOG
    )
    expect(result.coverage).toBe('unpriced')
    expect(result.missing).toMatchObject({ model: true, rateCard: true })
  })

  it('keeps a known zero count distinct from missing detail', () => {
    const result = priceUsage(input({ billingBasis: 'subscription', tokens: tokens() }), CATALOG)
    expect(result.coverage).toBe('priced')
    expect(result.missing.tokenCategories).toEqual([])
    expect(result.estimate?.amount).toBe(0)
  })

  it('is unpriced when no token information is available at all', () => {
    const result = priceUsage(input({ tokens: emptyTokenCounts() }), CATALOG)
    expect(result.coverage).toBe('unpriced')
    expect(result.missing.tokenCategories).toEqual([...TOKEN_CATEGORIES])
  })
})

describe('overlapping categories', () => {
  it('charges reasoning plus output once when reasoning is included in output', () => {
    const result = priceUsage(
      input({
        billingBasis: 'subscription',
        tokens: tokens({ output: 1_000_000, reasoning: 500_000 })
      }),
      CATALOG
    )

    expect(result.coverage).toBe('priced')
    expect(result.estimate?.amount).toBe(15)
    expect(result.breakdown.find((entry) => entry.category === 'reasoning')).toEqual({
      category: 'reasoning',
      tokens: 500_000,
      ratePerMillion: 15,
      amount: null,
      includedIn: 'output'
    })
  })

  it('reports partial when the charged category is smaller than the included category', () => {
    const result = priceUsage(
      input({ tokens: tokens({ output: 0, reasoning: 500_000 }) }),
      CATALOG
    )
    expect(result.coverage).toBe('partial')
    expect(result.missing.overlapCategories).toContain('reasoning')
  })
})

describe('units and arithmetic', () => {
  it('converts USD-per-million rates for individual tokens', () => {
    const result = priceUsage(
      input({
        billingBasis: 'subscription',
        tokens: tokens({ input: 1, cache_read: 1 })
      }),
      CATALOG
    )
    // 1 input token at $3/M + 1 cache-read token at $0.3/M.
    expect(result.estimate?.amount).toBe(0.0000033)
  })

  it('keeps fractional results', () => {
    const result = priceUsage(
      input({ billingBasis: 'subscription', tokens: tokens({ input: 333 }) }),
      CATALOG
    )
    expect(result.estimate?.amount).toBe(0.000999)
  })

  it('rounds to nano-dollars', () => {
    expect(roundUsd(1.2345678904)).toBe(1.23456789)
    expect(roundUsd(1.2345678906)).toBe(1.234567891)
    expect(roundUsd(0.0000000004)).toBe(0)
    expect(roundUsd(0.0000000006)).toBe(0.000000001)
  })
})

describe('catalog validation', () => {
  it('rejects an invalid effective window', () => {
    expect(() =>
      validatePricingCatalog({
        rateCards: [{ ...CARD, effectiveFrom: '2026-02-01T00:00:00.000Z', effectiveTo: '2026-01-01T00:00:00.000Z' }]
      })
    ).toThrow(/effectiveTo must be after effectiveFrom/)
  })

  it('rejects overlapping windows for the same provider/model', () => {
    expect(() =>
      validatePricingCatalog({
        rateCards: [CARD, { ...CARD_NEXT, effectiveFrom: '2026-01-15T00:00:00.000Z' }]
      })
    ).toThrow(/overlapping rate cards/)
  })

  it('rejects an overlap cycle', () => {
    expect(() =>
      validatePricingCatalog({
        rateCards: [
          {
            ...CARD,
            overlaps: [
              { category: 'reasoning', includedIn: 'output' },
              { category: 'output', includedIn: 'reasoning' }
            ]
          }
        ]
      })
    ).toThrow(/overlap cycle/)
  })

  it('accepts the seeded catalog and contiguous historical windows', () => {
    expect(() => validatePricingCatalog(SEED_PRICING_CATALOG)).not.toThrow()
    expect(() => validatePricingCatalog(CATALOG)).not.toThrow()
    expect(RATE_CARD_CATALOG.length).toBeGreaterThan(0)
  })
})
