import {
  limitKey,
  normalizeLimitReading,
  normalizeLimitUnavailable,
  withLimitState,
  type HarnessLimitsSnapshot,
  type LimitReading,
  type LimitRecord,
  type LimitsSnapshot,
  type LimitReport,
  type LimitStatus,
  type LimitUnavailable,
  type SharedLimitRecord
} from '../../shared/usage/limits'
import type { Harness } from '../harnesses'
import type { ExecResult } from '../platform/proc'
import { runRpc as runRpcProcess } from '../platform/proc'

/** How old a successful check may be before its records are reported as stale. */
export const DEFAULT_LIMIT_STALE_AFTER_MS = 5 * 60_000

export interface LimitsDeps {
  harnesses: Harness[]
  /** Absolute path of a harness binary, or null if it is not installed. */
  resolveBin: (harnessId: string) => string | null
  /** Command execution used to build the `RunBin` passed to the harness capability. */
  exec: (bin: string, args: string[], opts?: { env?: Record<string, string> }) => Promise<ExecResult>
  /** Request/response process used by harnesses whose limits need one (Codex app-server, pi RPC). */
  runRpc?: (bin: string, args: string[], lines: string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult>
  /** Injectable clock, primarily for tests. */
  now?: () => Date
  /** Age after which the last successful value is stale. Defaults to five minutes. */
  staleAfterMs?: number
}

interface HarnessState {
  /** Last successful readings. Retained on a later refresh failure. */
  readings: LimitReading[]
  /** Last successful "could not report" list. Retained on a later refresh failure, like the readings. */
  unavailable: LimitUnavailable[]
  /** Time of the last successful refresh (ISO-8601 UTC). */
  checkedAt: string | null
  /** At least one refresh has succeeded, so stale data exists to preserve. */
  hasSuccess: boolean
  /** Why the most recent refresh attempt failed; cleared by the next success. */
  failure: string | null
  /** Sequence of the most recently started refresh. */
  requested: number
  /** Sequence of the most recently applied result. Older/late results are ignored. */
  applied: number
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function statusRank(status: LimitStatus): number {
  return status === 'available' ? 2 : status === 'stale' ? 1 : 0
}

function isPreferred(candidate: LimitRecord, current: LimitRecord): boolean {
  const rank = statusRank(candidate.status) - statusRank(current.status)
  if (rank !== 0) return rank > 0
  const left = candidate.checkedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(candidate.checkedAt)
  const right = current.checkedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(current.checkedAt)
  return Number.isFinite(left) && left > right
}

export function createLimits(d: LimitsDeps) {
  const staleAfterMs = d.staleAfterMs ?? DEFAULT_LIMIT_STALE_AFTER_MS
  const states = new Map<string, HarnessState>()

  function stateFor(harnessId: string): HarnessState {
    let state = states.get(harnessId)
    if (!state) {
      state = { readings: [], unavailable: [], checkedAt: null, hasSuccess: false, failure: null, requested: 0, applied: 0 }
      states.set(harnessId, state)
    }
    return state
  }

  function clock(): Date {
    return d.now ? d.now() : new Date()
  }

  function statusOf(state: HarnessState): LimitStatus {
    if (!state.hasSuccess) return 'unavailable'
    if (state.failure !== null) return 'stale'
    if (state.checkedAt === null) return 'stale'
    const checked = Date.parse(state.checkedAt)
    if (!Number.isFinite(checked)) return 'stale'
    return clock().getTime() - checked > staleAfterMs ? 'stale' : 'available'
  }

  function errorOf(state: HarnessState): string | null {
    if (!state.hasSuccess) return state.failure ?? 'Limits have not been refreshed'
    return state.failure
  }

  function snapshotFor(harness: Harness): HarnessLimitsSnapshot {
    const state = states.get(harness.id) ?? {
      readings: [],
      unavailable: [],
      checkedAt: null,
      hasSuccess: false,
      failure: null,
      requested: 0,
      applied: 0
    }
    const status = statusOf(state)
    const error = errorOf(state)
    return {
      harnessId: harness.id,
      status,
      checkedAt: state.checkedAt,
      error,
      unavailable: [...state.unavailable],
      records: state.readings.map((reading) =>
        withLimitState(reading, {
          status,
          checkedAt: state.checkedAt,
          error: status === 'available' ? null : error
        })
      )
    }
  }

  function aggregate(rows: HarnessLimitsSnapshot[]): SharedLimitRecord[] {
    const merged: SharedLimitRecord[] = []
    const byKey = new Map<string, SharedLimitRecord>()

    for (const row of rows) {
      for (const record of row.records) {
        const key = limitKey(record)
        if (key === null) {
          merged.push({ ...record, harnessIds: [row.harnessId] })
          continue
        }

        const current = byKey.get(key)
        if (!current) {
          const candidate = { ...record, harnessIds: [row.harnessId] }
          byKey.set(key, candidate)
          merged.push(candidate)
          continue
        }

        if (!current.harnessIds.includes(row.harnessId)) current.harnessIds.push(row.harnessId)
        if (isPreferred(record, current)) {
          const harnessIds = current.harnessIds
          Object.assign(current, record)
          current.harnessIds = harnessIds
        }
      }
    }

    return merged
  }

  function snapshot(): LimitsSnapshot {
    const rows = d.harnesses.map(snapshotFor)
    return { harnesses: rows, limits: aggregate(rows) }
  }

  function normalizeReport(report: LimitReport): { readings: LimitReading[]; unavailable: LimitUnavailable[] } {
    if (!report || !Array.isArray(report.records)) {
      throw new Error('Limit report must contain a records array')
    }
    const readings: LimitReading[] = []
    for (const raw of report.records) {
      const reading = normalizeLimitReading(raw)
      if (!reading) throw new Error('Limit report contained an invalid record')
      readings.push(reading)
    }
    const unavailable: LimitUnavailable[] = []
    if (report.unavailable !== undefined) {
      if (!Array.isArray(report.unavailable)) throw new Error('Limit report unavailable must be an array')
      for (const raw of report.unavailable) {
        const entry = normalizeLimitUnavailable(raw)
        if (!entry) throw new Error('Limit report contained an invalid unavailable entry')
        unavailable.push(entry)
      }
    }
    return { readings, unavailable }
  }

  async function refreshOne(harness: Harness): Promise<HarnessLimitsSnapshot> {
    const state = stateFor(harness.id)
    const sequence = ++state.requested

    // Only the newest completed request may replace the snapshot. A slower, older request finishing after
    // a newer one is ignored, so it cannot roll the data back.
    const apply = (mutate: (state: HarnessState) => void) => {
      if (states.get(harness.id) !== state) return
      if (sequence <= state.applied) return
      mutate(state)
      state.applied = sequence
    }

    if (!harness.limits) {
      apply((s) => {
        s.readings = []
        s.unavailable = []
        s.checkedAt = null
        s.hasSuccess = false
        s.failure = `${harness.name} does not report limits`
      })
      return snapshotFor(harness)
    }

    const bin = d.resolveBin(harness.id)
    if (!bin) {
      apply((s) => {
        s.readings = []
        s.unavailable = []
        s.checkedAt = null
        s.hasSuccess = false
        s.failure = `${harness.name} CLI (${harness.bin}) not found`
      })
      return snapshotFor(harness)
    }

    try {
      const cliEnv = harness.cliEnv ? { ...process.env as Record<string, string>, ...harness.cliEnv } : undefined
      const report = await harness.limits(
        (args) => (cliEnv ? d.exec(bin, args, { env: cliEnv }) : d.exec(bin, args)),
        (args, lines, opts) => (d.runRpc ?? runRpcProcess)(bin, args, lines, cliEnv ? { ...opts, env: cliEnv } : opts)
      )
      const { readings, unavailable } = normalizeReport(report)
      // "Available with nothing to show" is a bug, not a reading: demand data or an explanation.
      if (readings.length === 0 && unavailable.length === 0) {
        throw new Error('Limit report contained no limits and no explanation')
      }
      apply((s) => {
        s.readings = readings
        s.unavailable = unavailable
        s.checkedAt = clock().toISOString()
        s.hasSuccess = true
        s.failure = null
      })
    } catch (error) {
      const message = messageOf(error)
      apply((s) => {
        if (s.hasSuccess) {
          // Keep the last successful snapshot and its original checkedAt; expose the new error as stale.
          s.failure = message
        } else {
          s.readings = []
          s.unavailable = []
          s.checkedAt = null
          s.failure = message
        }
      })
    }

    return snapshotFor(harness)
  }

  async function refresh(harnessId: string): Promise<HarnessLimitsSnapshot> {
    const harness = d.harnesses.find((h) => h.id === harnessId)
    if (!harness) throw new Error(`Unknown harness "${harnessId}"`)
    return refreshOne(harness)
  }

  async function refreshAll(): Promise<LimitsSnapshot> {
    // Every harness refreshes independently: a rejection is captured inside refreshOne, so one broken
    // provider cannot abort the others or erase their snapshots.
    await Promise.all(d.harnesses.map((harness) => refreshOne(harness)))
    return snapshot()
  }

  function remove(harnessId: string): void {
    states.delete(harnessId)
  }

  return { refresh, refreshAll, snapshot, remove }
}

export type Limits = ReturnType<typeof createLimits>
