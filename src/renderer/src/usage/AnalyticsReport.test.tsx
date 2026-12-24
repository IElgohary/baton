import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { emptyAnalyticsRollup, type AnalyticsResult } from '../../../shared/usage/analytics'
import { ALL_PROJECTS_PATH } from './analytics-navigation'
import { EMPTY_ANALYTICS_FILTERS } from './analytics-query'
import { AnalyticsReport } from './AnalyticsReport'
import { boardPath, boards, chatPath, limitsSnapshot, rollup, result, ticketPath } from './analytics.fixtures'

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

it('shows the aggregate graph and card usage together on the all-projects view', () => {
  const html = renderReport({ path: ALL_PROJECTS_PATH, result: result('global') })
  expect(html).toContain('Daily usage by model')
  expect(html).toContain('All usage and cost')
  expect(html).toContain('Usage by card')
  expect(html).toContain('Fix login')
  expect(html).toContain('More usage details')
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
