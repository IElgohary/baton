import { describe, expect, it } from 'vitest'
import { modelPriceMatches } from './model-prices'

it('searches current model prices by model, alias, or provider without listing the catalog by default', () => {
  const cards = [
    { provider: 'openai', model: 'gpt-example', aliases: ['example'], effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, rates: { input: 1.5, output: 6 }, source: 'test' },
    { provider: 'openai', model: 'gpt-example', aliases: [], effectiveFrom: '2025-01-01T00:00:00.000Z', effectiveTo: '2026-01-01T00:00:00.000Z', rates: { input: 2, output: 8 }, source: 'test' }
  ]
  expect(modelPriceMatches(cards, '')).toEqual([])
  expect(modelPriceMatches(cards, ' OPENAI ')).toEqual([cards[0]])
  expect(modelPriceMatches(cards, 'example')[0].rates).toEqual({ input: 1.5, output: 6 })
  expect(modelPriceMatches(cards, 'missing')).toEqual([])
})
