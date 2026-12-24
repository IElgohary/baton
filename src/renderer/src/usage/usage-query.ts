import type { AnalyticsQuery } from '../../../shared/usage/analytics'

/** The Analytics filters shared by every usage summary. Empty means "not filtered". */
export interface UsageFilters {
  /** Inclusive UTC calendar date (`YYYY-MM-DD`). */
  startDate: string
  /** Inclusive UTC calendar date (`YYYY-MM-DD`). */
  endDate: string
  harness: string
  /** Exact resolved model id. Never falls back to the requested model. */
  resolvedModel: string
}

export const EMPTY_USAGE_FILTERS: UsageFilters = {
  startDate: '',
  endDate: '',
  harness: '',
  resolvedModel: ''
}

/**
 * Build the one query both ticket and chat summaries use: the same common filters as Analytics, always grouped by
 * the resolved model. Empty form fields become `null` (unfiltered) instead of empty-string filters.
 */
export function usageQuery(filters: UsageFilters): AnalyticsQuery {
  return {
    startDate: filters.startDate.trim() || null,
    endDate: filters.endDate.trim() || null,
    harness: filters.harness.trim() || null,
    resolvedModel: filters.resolvedModel.trim() || null,
    groupBy: ['resolved_model']
  }
}
