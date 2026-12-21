import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import {
  emptyAnalyticsRollup,
  validateAnalyticsQuery,
  type AnalyticsActivityRollup,
  type AnalyticsGroup,
  type AnalyticsResult,
  type AnalyticsRollup
} from '../../shared/analytics'
import type { BoardSummary } from '../../shared/types'
import type { LimitsSnapshot } from '../../shared/limits'
import {
  ALL_PROJECTS_PATH,
  AnalyticsReport,
  CardUsageList,
  modelPriceMatches,
  AnalyticsView,
  analyticsFacets,
  analyticsFilterError,
  analyticsNavReducer,
  analyticsRequest,
  buildAnalyticsQuery,
  EMPTY_ANALYTICS_FILTERS,
  type AnalyticsPath
} from './AnalyticsView'
import { Sidebar } from './Sidebar'

const boards: BoardSummary[] = [
  {
    id: 8,
    name: 'Baton',
    repo_path: '/repo/baton',
    base_branch: 'main',
    verification_required: 0, verification_checks: [],
    finish_mode: 'merge',
    attention: 0,
    questions: 0
  },
  {
    id: 9,
    name: 'Website',
    repo_path: '/repo/site',
    base_branch: 'main',
    verification_required: 0, verification_checks: [],
    finish_mode: 'pr',
    attention: 2,
    questions: 1
  }
]

function rollup(overrides: {
  input?: number
  output?: number
  reported?: number
  estimate?: number
  observations?: number
} = {}): AnalyticsRollup {
  const result = emptyAnalyticsRollup()
  result.observations = overrides.observations ?? 2
  result.collectedObservations = 1
  result.partialObservations = 1
  result.tokens = {
    input: overrides.input ?? 1234,
    output: overrides.output ?? 345,
    cache_read: 56,
    cache_write: 7,
    reasoning: 0
  }
  result.tokenCoverage = {
    input: { observations: 2, reportedZeros: 0, absent: 0 },
    output: { observations: 2, reportedZeros: 0, absent: 0 },
    cache_read: { observations: 2, reportedZeros: 0, absent: 0 },
    cache_write: { observations: 1, reportedZeros: 0, absent: 1 },
    reasoning: { observations: 1, reportedZeros: 1, absent: 1 }
  }
  result.reportedCharges = overrides.reported === undefined ? [] : [{ currency: 'USD', amount: overrides.reported }]
  result.estimates = overrides.estimate === undefined ? [] : [{ currency: 'USD', amount: overrides.estimate }]
  result.chargeCoverage = { reported: overrides.reported === undefined ? 0 : 1, absent: overrides.reported === undefined ? 2 : 1, reportedZeros: 0 }
  result.costCoverage = { priced: 4, partial: 2, unpriced: 1 }
  return result
}

function group(overrides: Pick<AnalyticsGroup, 'groupBy' | 'key'> & Partial<AnalyticsGroup>): AnalyticsGroup {
  const { groupBy, key, ...rest } = overrides
  return {
    groupBy,
    key,
    day: null,
    harness: null,
    resolvedModel: null,
    activity: null,
    ticketId: null,
    ticketTitle: null,
    epicId: null,
    epicTitle: null,
    prNumber: null,
    prUrl: null,
    totals: rollup(),
    ...rest
  }
}

function result(scope: AnalyticsPath['scope'] = 'board'): AnalyticsResult {
  const totals = rollup({ reported: 0.125, estimate: 0.5 })
  const groups: AnalyticsGroup[] = [
    group({ groupBy: 'harness', key: 'claude', harness: 'claude' }),
    group({ groupBy: 'harness', key: 'unknown' }),
    group({ groupBy: 'resolved_model', key: 'claude-opus-4-5', resolvedModel: 'claude-opus-4-5' }),
    group({ groupBy: 'resolved_model', key: 'mystery-model', resolvedModel: 'mystery-model' }),
    group({ groupBy: 'activity_type', key: 'ticket_chat', activity: 'ticket_chat', totals: rollup({ input: 900 }) }),
    group({ groupBy: 'activity_type', key: 'pr_review', activity: 'pr_review', totals: rollup({ input: 334 }) }),
    group({ groupBy: 'ticket', key: '12', ticketId: 12, ticketTitle: 'Fix login', totals: rollup({ input: 1234 }) }),
    group({ groupBy: 'ticket', key: 'unknown', totals: rollup({ input: 0, observations: 3 }) })
  ]
  const activity: AnalyticsActivityRollup[] = ['ticket_chat', 'epic_session', 'pr_review'].map((kind) => ({
    kind: kind as AnalyticsActivityRollup['kind'],
    ...(kind === 'ticket_chat' ? rollup({ input: 900 }) : kind === 'pr_review' ? rollup({ input: 334 }) : rollup({ input: 0, observations: 0 }))
  }))
  return {
    scope: scope === 'global'
      ? { kind: 'global', id: null }
      : scope === 'board'
        ? { kind: 'board', id: 8 }
        : { kind: scope, id: 12 },
    query: validateAnalyticsQuery({ groupBy: ['harness', 'resolved_model', 'activity_type', 'ticket'] }),
    totals,
    activity,
    groups,
    preCollection: {
      observations: 1,
      reportedTokens: { input: 10_000, output: 20, cache_read: 0, cache_write: 0, reasoning: 0 },
      reportedCharges: [{ currency: 'USD', amount: 5 }]
    }
  }
}

const limitsSnapshot: LimitsSnapshot = {
  limits: [
    {
      schemaVersion: 1, kind: 'quota', provider: 'anthropic', model: null,
      scope: { kind: 'account', id: 'acct-a' }, limit: 100, used: 25, unit: 'percent',
      window: 'week', resetAt: '2026-02-08T00:00:00.000Z',
      status: 'available', checkedAt: '2026-02-01T09:30:00.000Z', error: null, harnessIds: ['claude']
    },
    {
      schemaVersion: 1, kind: 'remaining_allowance', provider: 'anthropic', model: null,
      scope: { kind: 'account', id: 'acct-a' }, remaining: 70, unit: 'percent', window: 'week',
      resetAt: null, status: 'available', checkedAt: '2026-02-01T09:30:00.000Z', error: null,
      harnessIds: ['claude']
    }
  ],
  harnesses: [
    {
      harnessId: 'claude', status: 'available', checkedAt: '2026-02-01T09:30:00.000Z',
      error: null,
      records: [
        {
          schemaVersion: 1, kind: 'quota', provider: 'anthropic', model: null,
          scope: { kind: 'account', id: 'acct-a' }, limit: 100, used: 25, unit: 'percent',
          window: 'week', resetAt: '2026-02-08T00:00:00.000Z',
          status: 'available', checkedAt: '2026-02-01T09:30:00.000Z', error: null
        },
        {
          schemaVersion: 1, kind: 'remaining_allowance', provider: 'anthropic', model: null,
          scope: { kind: 'account', id: 'acct-a' }, remaining: 70, unit: 'percent', window: 'week',
          resetAt: null, status: 'available', checkedAt: '2026-02-01T09:30:00.000Z', error: null
        }
      ],
      unavailable: []
    },
    {
      harnessId: 'codex', status: 'unavailable', checkedAt: null,
      error: 'Codex CLI (codex) not found', records: [], unavailable: []
    }
  ]
}

const boardPath: AnalyticsPath = { scope: 'board', boardId: 8, ticketId: null, ticketTitle: null }
const ticketPath: AnalyticsPath = { scope: 'ticket', boardId: 8, ticketId: 12, ticketTitle: 'Fix login' }
const chatPath: AnalyticsPath = { scope: 'chat', boardId: 8, ticketId: 12, ticketTitle: 'Fix login' }

function renderReport(overrides: Partial<React.ComponentProps<typeof AnalyticsReport>> = {}) {
  return renderToStaticMarkup(createElement(AnalyticsReport, {
    boards,
    path: boardPath,
    filters: EMPTY_ANALYTICS_FILTERS,
    result: result('board'),
    loading: false,
    onNavigate: () => {},
    onFilterChange: () => {},
    onClearFilters: () => {},
    ...overrides
  }))
}

describe('analytics navigation', () => {
  it('drills from All projects to board, ticket and chat and back through each level', () => {
    let path = analyticsNavReducer(ALL_PROJECTS_PATH, { type: 'selectBoard', boardId: 8 })
    expect(path).toEqual(boardPath)

    path = analyticsNavReducer(path, { type: 'openTicket', ticketId: 12, ticketTitle: 'Fix login' })
    expect(path).toEqual(ticketPath)

    path = analyticsNavReducer(path, { type: 'openChat' })
    expect(path).toEqual(chatPath)

    path = analyticsNavReducer(path, { type: 'back' })
    expect(path).toEqual(ticketPath)
    path = analyticsNavReducer(path, { type: 'back' })
    expect(path).toEqual(boardPath)
    path = analyticsNavReducer(path, { type: 'back' })
    expect(path).toEqual(ALL_PROJECTS_PATH)
  })

  it('resets the drill path when the board changes and supports breadcrumb jumps', () => {
    const fromChat = analyticsNavReducer(chatPath, { type: 'selectBoard', boardId: 9 })
    expect(fromChat).toEqual({ scope: 'board', boardId: 9, ticketId: null, ticketTitle: null })

    expect(analyticsNavReducer(chatPath, { type: 'goToScope', scope: 'ticket' })).toEqual(ticketPath)
    expect(analyticsNavReducer(chatPath, { type: 'goToScope', scope: 'board' })).toEqual(boardPath)
    expect(analyticsNavReducer(ticketPath, { type: 'selectBoard', boardId: null })).toEqual(ALL_PROJECTS_PATH)
  })
})

describe('analytics queries and API mapping', () => {
  it('builds the shared query with exact filters and independent groupings', () => {
    const query = buildAnalyticsQuery('board', {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      harness: ' claude ',
      resolvedModel: 'claude-opus-4-5'
    })
    expect(query).toEqual({
      startDate: '2026-01-01',
      endDate: '2026-01-31',
      harness: 'claude',
      resolvedModel: 'claude-opus-4-5',
      groupBy: ['harness', 'resolved_model', 'activity_type', 'model_day', 'ticket']
    })

    expect(buildAnalyticsQuery('global', EMPTY_ANALYTICS_FILTERS)).toEqual({
      startDate: null,
      endDate: null,
      harness: null,
      resolvedModel: null,
      groupBy: ['harness', 'resolved_model', 'activity_type', 'model_day', 'ticket']
    })
    expect(buildAnalyticsQuery('ticket', EMPTY_ANALYTICS_FILTERS).groupBy).not.toContain('ticket')
  })

  it('rejects reversed dates before any request is made', () => {
    const filters = { ...EMPTY_ANALYTICS_FILTERS, startDate: '2026-02-01', endDate: '2026-01-01' }
    expect(() => buildAnalyticsQuery('global', filters)).toThrow(/startDate must not be after endDate/)
    expect(analyticsFilterError('global', filters)).toMatch(/startDate must not be after endDate/)
    expect(analyticsFilterError('global', EMPTY_ANALYTICS_FILTERS)).toBeNull()
  })

  it('maps every scope to its existing shared rollup endpoint and arguments', () => {
    const query = buildAnalyticsQuery('board', EMPTY_ANALYTICS_FILTERS)
    expect(analyticsRequest(ALL_PROJECTS_PATH, query)).toEqual({ method: 'getGlobalAnalytics', args: [query] })
    expect(analyticsRequest(boardPath, query)).toEqual({ method: 'getBoardAnalytics', args: [8, query] })
    expect(analyticsRequest(ticketPath, query)).toEqual({ method: 'getTicketAnalytics', args: [12, query] })
    expect(analyticsRequest(chatPath, query)).toEqual({ method: 'getChatAnalytics', args: [12, query] })
  })

  it('derives filterable facets from rollup groups and excludes unknown buckets', () => {
    expect(analyticsFacets(result('board'))).toEqual({
      harnesses: ['claude'],
      models: ['claude-opus-4-5', 'mystery-model']
    })
  })
})

describe('analytics report', () => {
  it('shows token totals by category with coverage, observations and separate cost sections', () => {
    const html = renderReport()

    expect(html).toContain('Token totals')
    expect(html).toContain('Input')
    expect(html).toContain('1,234')
    expect(html).toContain('Output')
    expect(html).toContain('345')
    expect(html).toContain('Cache read')
    expect(html).toContain('Cache write')
    expect(html).toContain('Reasoning')
    expect(html).toContain('did not report this category')
    expect(html).toContain('1 fully collected')
    expect(html).toContain('1 partially collected')
    expect(html).toContain('Reported charges')
    expect(html).toContain('USD 0.125')
    expect(html).toContain('Subscription: API-equivalent cost')
    expect(html).toContain('What subscription usage would cost at API rates; not an incurred charge.')
    expect(html).toContain('USD 0.50')
    expect(html).toContain('Fully priced')
    expect(html).toContain('Partially priced')
    expect(html).toContain('Unavailable / unpriced')
    expect(html).toContain('Before usage collection (context only)')
    expect(html).toContain('10,000')
    expect(html).toContain('USD 5.00')
  })

  it('keeps a missing reported charge distinct from a zero', () => {
    const missing = rollup({ reported: undefined, estimate: undefined })
    const html = renderReport({ result: { ...result('board'), totals: missing } })
    expect(html).toContain('Not reported')
    expect(html).not.toContain('USD 0.00')

    const zero = rollup({ reported: 0 })
    const zeroHtml = renderReport({ result: { ...result('board'), totals: zero } })
    expect(zeroHtml).toContain('USD 0.00')
  })

  it('renders harness, model, activity and board ticket breakdowns with drill affordances', () => {
    const html = renderReport()

    expect(html).toContain('Usage by harness')
    expect(html).toContain('claude')
    expect(html).toContain('Unknown harness')
    expect(html).toContain('Usage by resolved model')
    expect(html).toContain('claude-opus-4-5')
    expect(html).toContain('Usage by activity type')
    expect(html).toContain('Ticket chat')
    expect(html).toContain('PR review')
    expect(html).toContain('Usage by ticket')
    expect(html).toContain('Fix login')
    expect(html).toContain('View →')
    expect(html).toContain('Other usage (epic sessions)')
    expect(html).toMatch(/Fix login<\/span>.*View →/s)
    expect(html).not.toMatch(/Other usage \(epic sessions\)<\/span>.*View →/s)
  })

  it('offers chat drill-down only for the ticket-chat activity row', () => {
    const html = renderReport({ path: ticketPath, result: result('ticket') })
    expect(html).toContain('Ticket chat')
    expect(html).toMatch(/Ticket chat<\/span>.*View →/s)
    expect(html).not.toMatch(/PR review<\/span>.*View →/s)
  })

  it('shows breadcrumbs and clear labels for deleted tickets', () => {
    const html = renderReport({ path: { ...chatPath, ticketTitle: null } })
    expect(html).toContain('All projects')
    expect(html).toContain('Baton')
    expect(html).toContain('Deleted ticket #12')
    expect(html).toContain('Ticket chat')
    expect(html).toMatch(/<span aria-current="page">Ticket chat<\/span>/)
  })

  it('distinguishes no usage from a filtered-empty result and handles no boards', () => {
    const empty = emptyAnalyticsRollup()
    const noUsage = { ...result('global'), totals: empty, groups: [], activity: [] }
    expect(renderReport({ path: ALL_PROJECTS_PATH, result: noUsage, boards: [] }))
      .toContain('No usage recorded yet.')
    expect(renderReport({ path: ALL_PROJECTS_PATH, result: noUsage, boards: [] }))
      .toContain('No boards available yet.')

    expect(renderReport({
      path: boardPath,
      result: { ...noUsage, scope: { kind: 'board', id: 8 } },
      filters: { ...EMPTY_ANALYTICS_FILTERS, startDate: '2026-01-01' }
    })).toContain('No usage matches these filters.')
  })

  it('shows an empty message for an individual breakdown while other usage exists', () => {
    const onlyHarness = { ...result('board'), groups: result('board').groups.filter((g) => g.groupBy === 'harness') }
    const html = renderReport({ result: onlyHarness })
    expect(html).toContain('No model usage in this selection.')
    expect(html).toContain('No activity usage in this selection.')
    expect(html).toContain('No ticket usage in this selection.')
  })

  it('keeps provider limits visible without any usage result and offers a refresh', () => {
    const html = renderReport({ initialTab: 'limits', result: null, limits: limitsSnapshot, onRefreshLimits: () => {} })

    expect(html).not.toContain('No analytics available yet.')
    expect(html).toContain('Provider limits')
    expect(html).toContain('Anthropic · Account acct-a')
    expect(html).toContain('Remaining 70% (reported)')
    expect(html).toContain('Refresh limits')
    expect(html).not.toContain('Start date')
    expect(html).not.toContain('Token totals')
  })

  it('keeps provider limits visible when the usage filters match nothing', () => {
    const empty = emptyAnalyticsRollup()
    const noUsage = { ...result('global'), totals: empty, groups: [], activity: [] }
    const html = renderReport({
      initialTab: 'limits',
      result: { ...noUsage, scope: { kind: 'board', id: 8 } },
      filters: { ...EMPTY_ANALYTICS_FILTERS, startDate: '2026-01-01' },
      limits: limitsSnapshot,
      onRefreshLimits: () => {}
    })

    expect(html).not.toContain('No usage matches these filters.')
    expect(html).toContain('Provider limits')
    expect(html).toContain('Available')
    expect(html).toContain('Codex CLI (codex) not found')
  })

  it('reports invalid filter ranges and load failures without hiding the last result', () => {
    const html = renderReport({ filterError: 'Analytics query: startDate must not be after endDate', loadError: 'offline' })
    expect(html).toContain('startDate must not be after endDate')
    expect(html).toContain('Unable to load analytics: offline')
    expect(html).toContain('Token totals')
  })
})

describe('Analytics page shell', () => {
  it('renders the initial report without issuing a request during server rendering', () => {
    const html = renderToStaticMarkup(createElement(AnalyticsView, {
      boards,
      initialPath: boardPath,
      initialResult: result('board')
    }))
    expect(html).toContain('Analytics')
    expect(html).toContain('Token totals')
    expect(html).toContain('Fix login')
  })

  it('server-renders seeded limits without issuing a request', () => {
    const html = renderToStaticMarkup(createElement(AnalyticsView, {
      boards,
      initialPath: boardPath,
      initialResult: result('board'),
      initialLimits: limitsSnapshot
    }))
    expect(html).toContain('5-hour and weekly limits')
    expect(html).not.toContain('Provider limits')
    expect(html).toContain('Token totals')
  })

  it('adds Analytics to the sidebar and marks it active only on the analytics view', () => {
    const analytics = renderToStaticMarkup(createElement(Sidebar, {
      boards,
      boardId: 8,
      view: 'analytics',
      overview: { items: [], boards: [] },
      onSelect: () => {},
      onNewBoard: () => {}
    }))
    expect(analytics).toMatch(/<button class="nav-item" aria-current="page"[^>]*><span class="flex-1">Analytics<\/span><\/button>/)
    expect(analytics).not.toContain('Pull requests')

    const board = renderToStaticMarkup(createElement(Sidebar, {
      boards,
      boardId: 8,
      view: 'board',
      overview: { items: [], boards: [] },
      onSelect: () => {},
      onNewBoard: () => {}
    }))
    expect(board).toContain('Analytics')
    expect(board).not.toMatch(/<button class="nav-item" aria-current="page"[^>]*><span class="flex-1">Analytics<\/span>/)
  })
})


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

it('labels harness filter options and usage groups from the harness list, keeps unknown and raw fallbacks, and updates on rename', () => {
  const harnesses = [
    { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
    { id: 'claude-1a2b3c4d', name: 'Work', bin: 'claude', path: '/bin/claude', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: true }
  ]
  const base = result('global')
  const sampleHarnessGroup = base.groups.find((g) => g.groupBy === 'harness')!
  const customResult: AnalyticsResult = {
    ...base,
    groups: [
      ...base.groups.filter((g) => g.groupBy !== 'harness'),
      { ...sampleHarnessGroup, key: 'claude' },
      { ...sampleHarnessGroup, key: 'claude-1a2b3c4d' },
      { ...sampleHarnessGroup, key: 'claude-removed1' },
      { ...sampleHarnessGroup, key: 'unknown' }
    ]
  }

  const initial = renderReport({ harnesses, result: customResult })
  expect(initial).toContain('<option value="claude">Claude Code</option>')
  expect(initial).toContain('<option value="claude-1a2b3c4d">Work</option>')
  expect(initial).toContain('<option value="claude-removed1">claude-removed1</option>')
  expect(initial).toContain('>Work<')
  expect(initial).toContain('>claude-removed1<')
  expect(initial).toContain('>Unknown harness<')

  const renamed = renderReport({
    harnesses: harnesses.map((h) => (h.id === 'claude-1a2b3c4d' ? { ...h, name: 'Company' } : h)),
    result: customResult
  })
  expect(renamed).toContain('<option value="claude-1a2b3c4d">Company</option>')
  expect(renamed).toContain('>Company<')
  expect(renamed).not.toContain('>Work<')
})


it('shows the aggregate graph and card usage together on the all-projects view', () => {
  const html = renderReport({ path: ALL_PROJECTS_PATH, result: result('global') })
  expect(html).toContain('Daily usage by model')
  expect(html).toContain('All usage and cost')
  expect(html).toContain('Usage by card')
  expect(html).toContain('Fix login')
  expect(html).toContain('More usage details')
})


it('keeps the card list to five entries and exposes pagination for the rest', () => {
  const groups = Array.from({ length: 12 }, (_, index) => group({ groupBy: 'ticket', key: String(index + 1), ticketId: index + 1, ticketTitle: `Card ${index + 1}` }))
  const html = renderToStaticMarkup(createElement(CardUsageList, { groups, boards, path: boardPath, onNavigate: () => {} }))
  expect(html).toContain('Card 1')
  expect(html).toContain('Card 5')
  expect(html).not.toContain('Card 6')
  expect(html).toContain('Showing 1–5 of 12 cards')
  expect(html).toContain('Previous')
  expect(html).toContain('Next')
})
