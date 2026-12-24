import { emptyAnalyticsRollup, validateAnalyticsQuery, type AnalyticsActivityRollup, type AnalyticsGroup, type AnalyticsResult, type AnalyticsRollup } from '../../../shared/usage/analytics'
import type { BoardSummary } from '../../../shared/board/types'
import type { LimitsSnapshot } from '../../../shared/usage/limits'
import type { AnalyticsPath } from './analytics-navigation'

/** Analytics test fixtures shared by the usage view and report tests. */
export const boards: BoardSummary[] = [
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

export function rollup(overrides: {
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

export function group(overrides: Pick<AnalyticsGroup, 'groupBy' | 'key'> & Partial<AnalyticsGroup>): AnalyticsGroup {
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

export function result(scope: AnalyticsPath['scope'] = 'board'): AnalyticsResult {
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

export const limitsSnapshot: LimitsSnapshot = {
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

export const boardPath: AnalyticsPath = { scope: 'board', boardId: 8, ticketId: null, ticketTitle: null }
export const ticketPath: AnalyticsPath = { scope: 'ticket', boardId: 8, ticketId: 12, ticketTitle: 'Fix login' }
export const chatPath: AnalyticsPath = { scope: 'chat', boardId: 8, ticketId: 12, ticketTitle: 'Fix login' }

