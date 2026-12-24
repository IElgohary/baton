import { describe, expect, it } from 'vitest'
import { validateAnalyticsQuery } from '../../../shared/usage/analytics'
import { ALL_PROJECTS_PATH, type AnalyticsPath } from './analytics-navigation'
import { analyticsFacets, analyticsFilterError, analyticsRequest, buildAnalyticsQuery, EMPTY_ANALYTICS_FILTERS } from './analytics-query'
import { boardPath, chatPath, result, ticketPath } from './analytics.fixtures'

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
