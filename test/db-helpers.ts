import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { type AnalyticsRollup } from '../src/shared/usage/analytics'
import { buildTicketChatAttribution, emptyTokenCounts, type TokenCounts, type UsageObservation } from '../src/shared/usage/observations'
import type { VerificationCheck } from '../src/shared/verification/types'
import type { Breakdown } from '../src/shared/epics/types'
import { createDb } from '../src/main/app/db'

export const setup = () => {
  const db = createDb(':memory:')
  const id = db.createBoard('b', '/repo', 'main', 'antigravity')
  return { db, id, cols: db.getBoard(id).columns }
}

export const order = (db: ReturnType<typeof createDb>, boardId: number, columnId: number) =>
  db.getBoard(boardId).tasks.filter((t) => t.column_id === columnId).sort((a, b) => a.position - b.position)
    .map((t) => [t.title, t.position])

export const usageTokens = (overrides: Partial<TokenCounts> = {}): TokenCounts => ({ ...emptyTokenCounts(), ...overrides })

export const observedAt = (at: string, sessionStartedAt: string | null = '2026-01-01T10:00:00.000Z'): UsageObservation['timestamps'] => ({
  observedAt: at, sessionStartedAt, collectedAt: at, durationMs: null
})

export const usageObservation = (overrides: Partial<UsageObservation> = {}): UsageObservation => ({
  schemaVersion: 1,
  event: 'usage_observation',
  identity: { eventId: 'evt-1', sessionId: 'sess-1', runId: null, attempt: 1 },
  attribution: buildTicketChatAttribution({ boardId: 1, taskId: 1, trigger: 'column_trigger' }),
  model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
  tokens: usageTokens({ input: 100, output: 50 }),
  semantics: 'cumulative',
  charge: { amount: 0.02, currency: 'USD', source: 'harness' },
  billingBasis: 'metered',
  timestamps: observedAt('2026-01-01T10:01:00.000Z'),
  collection: { status: 'active', coverage: 'collected' },
  harness: { id: 'claude', version: '2.0.0' },
  ...overrides
})

export const ALL_TOKEN_CATEGORIES = (input: number, output = 0, cache_read = 0, cache_write = 0, reasoning = 0): TokenCounts =>
  usageTokens({ input, output, cache_read, cache_write, reasoning })

/** Test helper: sum rollups the same way the database does, with per-currency money totals. */
export const sumRollups = (rollups: AnalyticsRollup[]): AnalyticsRollup => {
  const token = { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 }
  const report = new Map<string, number>()
  const estimate = new Map<string, number>()
  const piCosts = new Map<string, number>()
  const verified = new Map<string, number>()
  const google = new Map<string, number>()
  const result: AnalyticsRollup = {
    observations: 0,
    collectedObservations: 0,
    partialObservations: 0,
    preCollectionObservations: 0,
    tokens: token,
    tokenCoverage: {
      input: { observations: 0, reportedZeros: 0, absent: 0 },
      output: { observations: 0, reportedZeros: 0, absent: 0 },
      cache_read: { observations: 0, reportedZeros: 0, absent: 0 },
      cache_write: { observations: 0, reportedZeros: 0, absent: 0 },
      reasoning: { observations: 0, reportedZeros: 0, absent: 0 }
    },
    reportedCharges: [],
    piReportedCosts: [],
    verifiedCharges: [],
    verifiedChargeCount: 0,
    estimates: [],
    googleApiEstimates: [],
    billingCounts: { subscription: 0, metered: 0, unknown: 0 },
    chargeCoverage: { reported: 0, absent: 0, reportedZeros: 0 },
    costCoverage: { priced: 0, partial: 0, unpriced: 0 }
  }
  for (const rollup of rollups) {
    result.observations += rollup.observations
    result.collectedObservations += rollup.collectedObservations
    result.partialObservations += rollup.partialObservations
    result.preCollectionObservations += rollup.preCollectionObservations
    for (const category of Object.keys(token) as (keyof typeof token)[]) {
      result.tokens[category] += rollup.tokens[category]
      const target = result.tokenCoverage[category]
      const source = rollup.tokenCoverage[category]
      target.observations += source.observations
      target.reportedZeros += source.reportedZeros
      target.absent += source.absent
    }
    for (const money of rollup.reportedCharges) report.set(money.currency, (report.get(money.currency) ?? 0) + Math.round(money.amount * 1_000_000_000))
    for (const money of rollup.estimates) estimate.set(money.currency, (estimate.get(money.currency) ?? 0) + Math.round(money.amount * 1_000_000_000))
    for (const basis of ['subscription', 'metered', 'unknown'] as const) result.billingCounts[basis] += rollup.billingCounts[basis]
    for (const entry of rollup.piReportedCosts) piCosts.set(entry.currency, (piCosts.get(entry.currency) ?? 0) + Math.round(entry.amount * 1_000_000_000))
    for (const entry of rollup.verifiedCharges) verified.set(entry.currency, (verified.get(entry.currency) ?? 0) + Math.round(entry.amount * 1_000_000_000))
    result.verifiedChargeCount += rollup.verifiedChargeCount
    for (const entry of rollup.googleApiEstimates) google.set(entry.currency, (google.get(entry.currency) ?? 0) + Math.round(entry.amount * 1_000_000_000))
    result.chargeCoverage.reported += rollup.chargeCoverage.reported
    result.chargeCoverage.absent += rollup.chargeCoverage.absent
    result.chargeCoverage.reportedZeros += rollup.chargeCoverage.reportedZeros
    result.costCoverage.priced += rollup.costCoverage.priced
    result.costCoverage.partial += rollup.costCoverage.partial
    result.costCoverage.unpriced += rollup.costCoverage.unpriced
  }
  result.reportedCharges = [...report.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.piReportedCosts = [...piCosts.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.verifiedCharges = [...verified.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.googleApiEstimates = [...google.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.estimates = [...estimate.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  return result
}

/** The in-memory breakdown state the API hands the DB: only a running or paused epic surfaces from it. */
export const breakdown = (o: Partial<Breakdown> = {}): Breakdown =>
  ({ running: false, events: [], error: null, question: null, ...o })

export const verificationCheck = (id: string, patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id, name: id, cmd: 'npm', args: ['test'], cwd: '/repo', env: {}, required: true, preflight: false, timeoutSeconds: 60, ...patch
})

export const fileDb = () => join(mkdtempSync(join(tmpdir(), 'baton-verification-')), 'db.sqlite')
