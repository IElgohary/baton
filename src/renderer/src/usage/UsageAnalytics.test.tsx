import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { emptyAnalyticsRollup, validateAnalyticsQuery, type AnalyticsGroup, type AnalyticsResult, type AnalyticsRollup } from '../../../shared/usage/analytics'
import { type TokenCategory } from '../../../shared/usage/observations'
import { UsageSummary } from './UsageAnalytics'
import { EMPTY_USAGE_FILTERS, usageQuery } from './usage-query'

const coverageFor = (
  observations: number,
  overrides: Partial<Record<TokenCategory, { observations: number; reportedZeros: number; absent: number }>> = {}
): AnalyticsRollup['tokenCoverage'] => Object.fromEntries(
  (['input', 'output', 'cache_read', 'cache_write', 'reasoning'] as const).map((category) => [
    category,
    { observations, reportedZeros: 0, absent: 0, ...overrides[category] }
  ])
) as AnalyticsRollup['tokenCoverage']

const rollup = (options: {
  observations?: number
  partial?: number
  preCollection?: number
  tokens?: Partial<AnalyticsRollup['tokens']>
  tokenCoverage?: Partial<AnalyticsRollup['tokenCoverage']>
  reportedCharges?: AnalyticsRollup['reportedCharges']
  estimates?: AnalyticsRollup['estimates']
  chargeCoverage?: AnalyticsRollup['chargeCoverage']
  costCoverage?: AnalyticsRollup['costCoverage']
} = {}): AnalyticsRollup => {
  const base = emptyAnalyticsRollup()
  const observations = options.observations ?? 0
  const partial = options.partial ?? 0
  const preCollection = options.preCollection ?? 0
  return {
    ...base,
    observations,
    collectedObservations: observations - partial - preCollection,
    partialObservations: partial,
    preCollectionObservations: preCollection,
    tokens: { ...base.tokens, ...options.tokens },
    tokenCoverage: options.tokenCoverage
      ? { ...coverageFor(observations - preCollection), ...options.tokenCoverage }
      : coverageFor(observations - preCollection),
    reportedCharges: options.reportedCharges ?? [],
    estimates: options.estimates ?? [],
    chargeCoverage: options.chargeCoverage ?? { reported: 0, absent: observations - preCollection, reportedZeros: 0 },
    costCoverage: options.costCoverage ?? { priced: 0, partial: 0, unpriced: 0 }
  }
}

const group = (model: string, totals: AnalyticsRollup): AnalyticsGroup => ({
  groupBy: 'resolved_model',
  key: model,
  day: null,
  harness: null,
  resolvedModel: model,
  activity: null,
  ticketId: null,
  ticketTitle: null,
  epicId: null,
  epicTitle: null,
  prNumber: null,
  prUrl: null,
  totals
})

const result = (
  totals: AnalyticsRollup,
  groups: AnalyticsGroup[] = [],
  preCollection: AnalyticsResult['preCollection'] = {
    observations: 0,
    reportedTokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
    reportedCharges: []
  },
  scope: 'ticket' | 'chat' = 'ticket'
): AnalyticsResult => ({
  scope: { kind: scope, id: 10 },
  query: validateAnalyticsQuery({ groupBy: 'resolved_model' }),
  totals,
  activity: [],
  groups,
  preCollection
})

describe('usageQuery', () => {
  it('uses the common Analytics filters and always groups by the resolved model', () => {
    expect(usageQuery(EMPTY_USAGE_FILTERS)).toEqual({
      startDate: null,
      endDate: null,
      harness: null,
      resolvedModel: null,
      groupBy: ['resolved_model']
    })
    expect(usageQuery({
      startDate: '2026-01-02',
      endDate: '2026-01-03',
      harness: 'claude',
      resolvedModel: 'claude-sonnet-4-5'
    })).toEqual({
      startDate: '2026-01-02',
      endDate: '2026-01-03',
      harness: 'claude',
      resolvedModel: 'claude-sonnet-4-5',
      groupBy: ['resolved_model']
    })
  })
})

describe('UsageSummary', () => {
  it('shows every model row, token category, reported currency and labelled estimate', () => {
    const totals = rollup({
      observations: 2,
      tokens: { input: 150, output: 30, cache_read: 10, cache_write: 5, reasoning: 3 },
      reportedCharges: [{ currency: 'USD', amount: 1.25 }, { currency: 'EUR', amount: 0.5 }],
      estimates: [{ currency: 'USD', amount: 0.75 }],
      chargeCoverage: { reported: 2, absent: 0, reportedZeros: 0 },
      costCoverage: { priced: 1, partial: 1, unpriced: 0 }
    })
    const opus = rollup({
      observations: 1,
      tokens: { input: 100, output: 20, cache_read: 8, cache_write: 4, reasoning: 2 },
      reportedCharges: [{ currency: 'USD', amount: 1.25 }],
      estimates: [{ currency: 'USD', amount: 0.75 }],
      chargeCoverage: { reported: 1, absent: 0, reportedZeros: 0 },
      costCoverage: { priced: 1, partial: 0, unpriced: 0 }
    })
    const sonnet = rollup({
      observations: 1,
      tokens: { input: 50, output: 10, cache_read: 2, cache_write: 1, reasoning: 1 },
      reportedCharges: [{ currency: 'EUR', amount: 0.5 }],
      chargeCoverage: { reported: 1, absent: 0, reportedZeros: 0 },
      costCoverage: { priced: 0, partial: 1, unpriced: 0 }
    })
    const html = renderToStaticMarkup(
      <UsageSummary title="Ticket usage" scope="ticket" result={result(totals, [group('claude-opus-4-5', opus), group('claude-sonnet-4-5', sonnet)])} />
    )

    expect(html).toContain('Ticket usage')
    expect(html).toContain('Includes PR-review usage')
    expect(html).toContain('Total (all models)')
    expect(html).toContain('claude-opus-4-5')
    expect(html).toContain('claude-sonnet-4-5')
    for (const heading of ['Input', 'Output', 'Cache read', 'Cache write', 'Reasoning', 'Verified API charge', 'Harness-reported cost', 'Pi-reported cost', 'Subscription API-equivalent', 'Pricing']) {
      expect(html).toContain(heading)
    }
    expect(html).toContain('USD 1.25')
    expect(html).toContain('EUR 0.50')
    expect(html).toContain('USD 0.75')
    expect(html).toContain('API-equivalent')
    expect(html).toContain('partial — may undercount')
    expect(html).toContain('1 priced')
    expect(html).toContain('1 partial')
    expect(html).toContain('67.7%')
    expect(html).toContain('32.3%')
    expect(html).toContain('not incurred charges')
  })

  it('keeps a reported zero distinct from an absent token category', () => {
    const totals = rollup({
      observations: 2,
      tokenCoverage: {
        input: { observations: 2, reportedZeros: 1, absent: 0 },
        output: { observations: 0, reportedZeros: 0, absent: 2 }
      },
      chargeCoverage: { reported: 1, absent: 1, reportedZeros: 1 },
      costCoverage: { priced: 1, partial: 0, unpriced: 0 }
    })
    const html = renderToStaticMarkup(<UsageSummary title="Chat usage" scope="chat" result={result(totals, [group('model-a', totals)], undefined, 'chat')} />)

    expect(html).toContain('2 observation(s) reported this category; 1 reported zero; 0 did not report it')
    expect(html).toContain('Not reported by 2 observation(s)')
    expect(html).toContain('1 observation(s) reported a charge; 1 did not')
  })

  it('shows unpriced models without hiding tokens or reported charges', () => {
    const totals = rollup({
      observations: 1,
      tokens: { input: 10, output: 5 },
      reportedCharges: [{ currency: 'USD', amount: 0.01 }],
      chargeCoverage: { reported: 1, absent: 0, reportedZeros: 0 },
      costCoverage: { priced: 0, partial: 0, unpriced: 1 }
    })
    const html = renderToStaticMarkup(
      <UsageSummary title="Ticket usage" scope="ticket" result={result(totals, [group('claude-haiku-5-5', totals)])} />
    )

    expect(html).toContain('claude-haiku-5-5')
    expect(html).toContain('USD 0.01')
    expect(html).toContain('1 unpriced')
    expect(html).toContain('no rate-card estimate')
  })

  it('shows an unknown resolved model explicitly rather than falling back to a requested model', () => {
    const totals = rollup({
      observations: 1,
      tokens: { input: 4 },
      costCoverage: { priced: 0, partial: 0, unpriced: 1 }
    })
    const unknown = { ...group('unknown', totals), resolvedModel: null }
    const html = renderToStaticMarkup(<UsageSummary title="Chat usage" scope="chat" result={result(totals, [unknown], undefined, 'chat')} />)

    expect(html).toContain('Unknown model')
    expect(html).not.toContain('requested-model')
  })

  it('excludes pre-collection observations from totals and labels them not tracked', () => {
    const totals = rollup({ observations: 2, preCollection: 2 })
    const prior = rollup({ observations: 1, preCollection: 1 })
    const html = renderToStaticMarkup(<UsageSummary
      title="Chat usage"
      scope="chat"
      result={result(totals, [group('claude-opus-4-5', prior)], {
        observations: 2,
        reportedTokens: { input: 400, output: 100, cache_read: 5, cache_write: 0, reasoning: 0 },
        reportedCharges: [{ currency: 'USD', amount: 2 }]
      }, 'chat')}
    />)

    expect(html).toContain('No collected usage for these filters')
    expect(html).toContain('2 chat usage observations')
    expect(html).toContain('not tracked')
    expect(html).toContain('Input: 400')
    expect(html).toContain('Reported charges: USD 2.00')
    expect(html).not.toContain('claude-opus-4-5</span>')
  })

  it('renders empty, loading and error states without inventing totals', () => {
    const empty = renderToStaticMarkup(<UsageSummary title="Chat usage" scope="chat" result={result(rollup(), [], undefined, 'chat')} />)
    expect(empty).toContain('No collected usage for these filters')
    expect(empty).not.toContain('API-equivalent estimate')

    const loading = renderToStaticMarkup(<UsageSummary title="Chat usage" scope="chat" result={null} loading />)
    expect(loading).toContain('Loading…')

    const error = renderToStaticMarkup(<UsageSummary title="Chat usage" scope="chat" result={null} error="Usage could not be loaded." />)
    expect(error).toContain('Usage could not be loaded.')
  })
})
