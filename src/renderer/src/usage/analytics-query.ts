import type { AnalyticsGrouping, AnalyticsQuery, AnalyticsResult, AnalyticsScope } from '../../../shared/usage/analytics'
import { validateAnalyticsQuery } from '../../../shared/usage/analytics'
import type { AnalyticsPath } from './analytics-navigation'

/* ---------------------------------------------------------------------------------------------------------
 * Filters and the shared query contract
 * ------------------------------------------------------------------------------------------------------ */

export interface AnalyticsFilters {
  /** Inclusive UTC calendar date (`YYYY-MM-DD`); empty = unbounded. */
  startDate: string
  /** Inclusive UTC calendar date (`YYYY-MM-DD`); empty = unbounded. */
  endDate: string
  harness: string
  resolvedModel: string
}

export const EMPTY_ANALYTICS_FILTERS: AnalyticsFilters = {
  startDate: '',
  endDate: '',
  harness: '',
  resolvedModel: ''
}

export function normalizeAnalyticsFilters(filters: Partial<AnalyticsFilters> = {}): AnalyticsFilters {
  return {
    startDate: filters.startDate ?? '',
    endDate: filters.endDate ?? '',
    harness: filters.harness ?? '',
    resolvedModel: filters.resolvedModel ?? ''
  }
}

/** Board rollups also request the ticket breakdown used for the board -> ticket drill-down. */
export function analyticsGroupings(scope: AnalyticsScope): AnalyticsGrouping[] {
  const groupings: AnalyticsGrouping[] = ['harness', 'resolved_model', 'activity_type', 'model_day']
  if (scope === 'board' || scope === 'global') groupings.push('ticket')
  return groupings
}

function optionalFilter(value: string): string | null {
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

/**
 * Build the exact query sent through IPC. The shared validator is the source of truth for dates, empty
 * filters and grouping names, so a reversed or impossible date never reaches the database.
 */
export function buildAnalyticsQuery(scope: AnalyticsScope, filters: AnalyticsFilters): AnalyticsQuery {
  const query: AnalyticsQuery = {
    startDate: optionalFilter(filters.startDate),
    endDate: optionalFilter(filters.endDate),
    harness: optionalFilter(filters.harness),
    resolvedModel: optionalFilter(filters.resolvedModel),
    groupBy: analyticsGroupings(scope)
  }
  validateAnalyticsQuery(query)
  return query
}

export function analyticsFilterError(scope: AnalyticsScope, filters: AnalyticsFilters): string | null {
  try {
    buildAnalyticsQuery(scope, filters)
    return null
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

export type AnalyticsMethod =
  | 'getGlobalAnalytics'
  | 'getBoardAnalytics'
  | 'getTicketAnalytics'
  | 'getChatAnalytics'

export type AnalyticsRequest =
  | { method: 'getGlobalAnalytics'; args: [AnalyticsQuery] }
  | { method: 'getBoardAnalytics'; args: [number, AnalyticsQuery] }
  | { method: 'getTicketAnalytics'; args: [number, AnalyticsQuery] }
  | { method: 'getChatAnalytics'; args: [number, AnalyticsQuery] }

/** Map a drill-down path to the existing shared rollup API, without adding another endpoint. */
export function analyticsRequest(path: AnalyticsPath, query: AnalyticsQuery): AnalyticsRequest {
  switch (path.scope) {
    case 'global':
      return { method: 'getGlobalAnalytics', args: [query] }
    case 'board':
      if (path.boardId === null) throw new Error('A board analytics scope requires a board id')
      return { method: 'getBoardAnalytics', args: [path.boardId, query] }
    case 'ticket':
      if (path.ticketId === null) throw new Error('A ticket analytics scope requires a ticket id')
      return { method: 'getTicketAnalytics', args: [path.ticketId, query] }
    case 'chat':
      if (path.ticketId === null) throw new Error('A chat analytics scope requires a ticket id')
      return { method: 'getChatAnalytics', args: [path.ticketId, query] }
  }
}

export interface AnalyticsFacetOptions {
  harnesses: string[]
  models: string[]
}

/** Selectable exact filters come from rollup facets; `unknown` is shown in results but cannot be filtered. */
export function analyticsFacets(result: AnalyticsResult | null): AnalyticsFacetOptions {
  const harnesses = new Set<string>()
  const models = new Set<string>()
  for (const group of result?.groups ?? []) {
    if (group.key === 'unknown') continue
    if (group.groupBy === 'harness') harnesses.add(group.key)
    if (group.groupBy === 'resolved_model') models.add(group.key)
  }
  return {
    harnesses: [...harnesses].sort((a, b) => a.localeCompare(b)),
    models: [...models].sort((a, b) => a.localeCompare(b))
  }
}

export function mergeFacets(a: AnalyticsFacetOptions, b: AnalyticsFacetOptions): AnalyticsFacetOptions {
  return {
    harnesses: [...new Set([...a.harnesses, ...b.harnesses])].sort((x, y) => x.localeCompare(y)),
    models: [...new Set([...a.models, ...b.models])].sort((x, y) => x.localeCompare(y))
  }
}

export function withSelected(values: string[], selected: string): string[] {
  if (!selected || values.includes(selected)) return values
  return [...values, selected].sort((a, b) => a.localeCompare(b))
}

export function hasActiveFilters(filters: AnalyticsFilters): boolean {
  return Boolean(filters.startDate || filters.endDate || filters.harness || filters.resolvedModel)
}
