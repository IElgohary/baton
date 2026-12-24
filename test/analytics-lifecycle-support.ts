// Test-only helpers for the offline analytics lifecycle matrix. They drive the real harness parsers
// through `startSession` with a tiny Node process that replays a captured provider fixture.

import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AnalyticsRollup } from '../src/shared/usage/analytics'
import type { ActivityAttribution } from '../src/shared/usage/observations'
import { createDb } from '../src/main/app/db'
import type { Harness } from '../src/main/harnesses/types'
import { startSession } from '../src/main/execution/session'

export const FIXTURE_DIR = join(__dirname, 'fixtures')

export function fixtureLines(name: string, dir = FIXTURE_DIR): string[] {
  return readFileSync(join(dir, name), 'utf8').split('\n').filter((line) => line.trim() !== '')
}

export function fixtureText(name: string, dir = FIXTURE_DIR): string {
  return readFileSync(join(dir, name), 'utf8')
}

/** Replace stable fixture ids without changing the captured payload shape. */
export function withReplacement(lines: string[], from: string, to: string): string[] {
  return lines.map((line) => line.replaceAll(from, to))
}

/** The captured CLI output, replayed by a Node child process after the session sends its first input. */
function replayHarness(harness: Harness, lines: string[]): Harness {
  const script = `
    const lines = ${JSON.stringify(lines)}
    let sent = false
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', () => {
      if (sent) return
      sent = true
      for (const line of lines) console.log(line)
    })
    process.stdin.on('end', () => process.exit(0))
  `
  return { ...harness, sessionArgs: () => ['-e', script] }
}

type Db = ReturnType<typeof createDb>

export interface FixtureSessionOptions {
  db: Db
  harness: Harness
  fixture?: string
  lines?: string[]
  attribution: ActivityAttribution
  requestedModel?: string | null
  harnessVersion?: string | null
  runId?: number | null
  resume?: string
  /** Override attempt allocation when a test needs to replay the same source event in a new process. */
  allocateAttempt?: (sessionId: string | null) => number
}

/** Run one captured stream through the adapter, session enrichment and the real database. */
export async function runFixtureSession(o: FixtureSessionOptions) {
  const lines = o.lines ?? fixtureLines(o.fixture!)
  return startSession({
    harness: replayHarness(o.harness, lines),
    bin: process.execPath,
    cwd: process.cwd(),
    model: o.requestedModel ?? '',
    permission: 'read',
    resume: o.resume,
    firstTurn: 'go',
    maxTurns: 1,
    idleTimeoutMin: 1,
    spawn,
    onEvent: () => {},
    onSessionId: () => {},
    onArtifact: () => {},
    usage: {
      attribution: o.attribution,
      runId: o.runId ?? null,
      requestedModel: o.requestedModel ?? null,
      harnessVersion: o.harnessVersion ?? null,
      allocateAttempt: o.allocateAttempt ?? ((sessionId) => o.db.allocateUsageAttempt(sessionId)),
      onObservation: (observation) => { o.db.recordUsageObservation(observation) }
    }
  }).result
}

/** Sum rollups the way the database finalizes totals, including per-currency money. */
export function sumRollups(rollups: AnalyticsRollup[]): AnalyticsRollup {
  const tokens = { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 }
  const reported = new Map<string, number>()
  const estimates = new Map<string, number>()
  const piCosts = new Map<string, number>()
  const verified = new Map<string, number>()
  const google = new Map<string, number>()
  const result: AnalyticsRollup = {
    observations: 0,
    collectedObservations: 0,
    partialObservations: 0,
    preCollectionObservations: 0,
    tokens,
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
    for (const category of Object.keys(tokens) as (keyof typeof tokens)[]) {
      result.tokens[category] += rollup.tokens[category]
      const target = result.tokenCoverage[category]
      const source = rollup.tokenCoverage[category]
      target.observations += source.observations
      target.reportedZeros += source.reportedZeros
      target.absent += source.absent
    }
    for (const money of rollup.reportedCharges) {
      reported.set(money.currency, (reported.get(money.currency) ?? 0) + Math.round(money.amount * 1_000_000_000))
    }
    for (const money of rollup.estimates) {
      estimates.set(money.currency, (estimates.get(money.currency) ?? 0) + Math.round(money.amount * 1_000_000_000))
    }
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
  const money = (values: Map<string, number>) => [...values.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amount]) => ({ currency, amount: amount / 1_000_000_000 }))
  result.reportedCharges = money(reported)
  result.piReportedCosts = money(piCosts)
  result.verifiedCharges = money(verified)
  result.googleApiEstimates = money(google)
  result.estimates = money(estimates)
  return result
}
