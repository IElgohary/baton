import type { StoredUsageObservation, UsageCheckpoint, UsageCollectionRecord, UsageObservationFilter, UsageRecordResult } from './types'
import type { MoneySum, MutableGroup, MutableRollup } from './rollup'
import { ANALYTICS_ACTIVITY_KINDS, validateAnalyticsQuery, validateAnalyticsScope, type AnalyticsActivityKind, type AnalyticsActivityRollup, type AnalyticsGroup, type AnalyticsGrouping, type AnalyticsPreCollection, type AnalyticsQuery, type AnalyticsResult, type AnalyticsScope } from '../../shared/usage/analytics'
import { TOKEN_CATEGORIES, classifyCoverage, countersReset, emptyTokenCounts, modelKey, observationDedupeKey, type ActivityAttribution, type BillingBasis, type Charge, type ChargeSource, type CollectionStatusKind, type Coverage, type EpicSessionMode, type HarnessIdentity, type ModelIdentity, type ObservationTimestamps, type TicketChatTrigger, type TokenCategory, type UsageObservation, type UsageSemantics } from '../../shared/usage/observations'
import { type PricingCatalog } from '../../shared/usage/pricing'
import type { Settings } from '../../shared/settings/types'
import type { Connection, Row } from '../platform/db/connection'
import { checkpointCharge, checkpointScope, checkpointTokens, countedChargeContribution, countedTokenContribution, sameTokenCounts } from './accounting'
import { addMoney, addObservation, emptyRollup, finalizeRollup, groupDescriptor, moneyTotals, priceObservation } from './rollup'

export function createUsageRepository(conn: Connection, deps: { getSettings: () => Settings; pricingCatalog?: () => PricingCatalog }) {
  const { all, get, run, tx } = conn
  const toCheckpoint = (r: Row): UsageCheckpoint => ({
    scopeKey: r.scope_key as string,
    scopeKind: r.scope_kind as 'session' | 'event',
    sessionId: r.session_id as string | null,
    lastEventId: r.last_event_id as string,
    lastAttempt: r.last_attempt as number,
    lastObservedAt: r.last_observed_at as string,
    modelKey: (r.model_key as string | null) ?? null,
    tokens: checkpointTokens(r),
    charge: checkpointCharge(r)
  })

  const toStoredUsageObservation = (r: Row): StoredUsageObservation => {
    const id = r.id as number
    const tokens = emptyTokenCounts()
    const countedTokens = emptyTokenCounts()
    for (const t of all<{ category: TokenCategory; reported_count: number; counted_count: number }>(
      'SELECT category, reported_count, counted_count FROM usage_token_counts WHERE observation_id = ? ORDER BY category', id)) {
      tokens[t.category] = t.reported_count
      countedTokens[t.category] = t.counted_count
    }
    const chargeRow = get<{
      reported_amount: number; currency: string; source: ChargeSource; counted_amount: number
    }>('SELECT reported_amount, currency, source, counted_amount FROM usage_charges WHERE observation_id = ?', id)
    const charge: Charge = chargeRow
      ? { amount: chargeRow.reported_amount, currency: chargeRow.currency, source: chargeRow.source }
      : null
    const countedCharge: Charge = chargeRow
      ? { amount: chargeRow.counted_amount, currency: chargeRow.currency, source: chargeRow.source }
      : null

    const verified = get<{ amount: number; currency: string }>('SELECT amount, currency FROM verified_usage_charges WHERE observation_id = ?', id)

    let attribution: ActivityAttribution
    if (r.attribution_kind === 'ticket_chat') {
      attribution = {
        kind: 'ticket_chat',
        boardId: r.board_id as number,
        taskId: r.task_id as number,
        epicId: r.epic_id as number | null,
        trigger: r.ticket_trigger as TicketChatTrigger
      }
    } else if (r.attribution_kind === 'epic_session') {
      attribution = {
        kind: 'epic_session',
        boardId: r.board_id as number,
        epicId: r.epic_id as number,
        mode: r.epic_mode as EpicSessionMode
      }
    } else if (r.attribution_kind === 'pr_review') {
      attribution = {
        kind: 'pr_review',
        boardId: r.board_id as number,
        taskId: r.task_id as number,
        prNumber: r.pr_number as number,
        prUrl: r.pr_url as string | null
      }
    } else {
      throw new Error(`Unknown usage attribution kind: ${String(r.attribution_kind)}`)
    }

    return {
      id,
      dedupeKey: r.dedupe_key as string,
      schemaVersion: r.schema_version as 1,
      event: 'usage_observation',
      identity: {
        eventId: r.event_id as string,
        sessionId: r.session_id as string | null,
        runId: r.run_id as number | null,
        attempt: r.attempt as number
      },
      attribution,
      model: {
        provider: r.provider as string | null,
        requestedModel: r.requested_model as string | null,
        resolvedModel: r.resolved_model as string | null
      } satisfies ModelIdentity,
      tokens,
      semantics: r.semantics as UsageSemantics,
      charge,
      billingBasis: r.billing_basis as BillingBasis,
      timestamps: {
        observedAt: r.observed_at as string,
        sessionStartedAt: r.session_started_at as string | null,
        collectedAt: r.collected_at as string,
        durationMs: r.duration_ms as number | null
      } satisfies ObservationTimestamps,
      collection: { status: r.collection_status as CollectionStatusKind, coverage: r.coverage as Coverage },
      harness: { id: r.harness_id as string, version: r.harness_version as string | null } satisfies HarnessIdentity,
      countedTokens,
      countedCharge,
      verifiedCharge: verified ? { amount: verified.amount, currency: verified.currency } : null
    }
  }

  const loadUsageObservation = (id: number) => {
    const r = get<Row>('SELECT * FROM usage_observations WHERE id = ?', id)
    return r ? toStoredUsageObservation(r) : undefined
  }

  const readUsageCollectionState = (): UsageCollectionRecord => {
    const r = get<{ status: CollectionStatusKind; started_at: string | null }>(
      'SELECT status, started_at FROM usage_collection_state WHERE id = 1')
    return r ? { status: r.status, startedAt: r.started_at } : { status: 'not_started', startedAt: null }
  }

  const listUsage = (filter: UsageObservationFilter = {}): StoredUsageObservation[] => {
    const where: string[] = []
    const params: (string | number)[] = []
    if (filter.boardId !== undefined) { where.push('board_id = ?'); params.push(filter.boardId) }
    if (filter.taskId !== undefined) { where.push('task_id = ?'); params.push(filter.taskId) }
    if (filter.epicId !== undefined) { where.push('epic_id = ?'); params.push(filter.epicId) }
    if (filter.prNumber !== undefined) { where.push('pr_number = ?'); params.push(filter.prNumber) }
    if (filter.sessionId !== undefined) { where.push('session_id = ?'); params.push(filter.sessionId) }
    if (filter.eventId !== undefined) { where.push('event_id = ?'); params.push(filter.eventId) }
    if (filter.attempt !== undefined) { where.push('attempt = ?'); params.push(filter.attempt) }
    if (filter.attributionKind !== undefined) { where.push('attribution_kind = ?'); params.push(filter.attributionKind) }
    if (filter.observedFrom !== undefined) { where.push('observed_at >= ?'); params.push(filter.observedFrom) }
    if (filter.observedUntil !== undefined) { where.push('observed_at < ?'); params.push(filter.observedUntil) }
    if (filter.harnessId !== undefined) { where.push('harness_id = ?'); params.push(filter.harnessId) }
    if (filter.resolvedModel !== undefined) { where.push('resolved_model = ?'); params.push(filter.resolvedModel) }
    const sql = `SELECT * FROM usage_observations${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY observed_at, id`
    return all<Row>(sql, ...params).map(toStoredUsageObservation)
  }

  return {
    recordUsageObservation(observation: UsageObservation): UsageRecordResult {
      return tx(() => {
        const dedupeKey = observationDedupeKey(observation)
        const existing = get<Row>('SELECT * FROM usage_observations WHERE dedupe_key = ?', dedupeKey)
        if (existing) {
          const stored = toStoredUsageObservation(existing)
          return {
            observation: stored, inserted: false, duplicate: true,
            countedTokens: stored.countedTokens, countedCharge: stored.countedCharge
          }
        }

        const collection = readUsageCollectionState()
        const semantics = observation.semantics
        const model = modelKey(observation.model)
        const checkpointRow = semantics === 'cumulative'
          ? get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE scope_key = ?', checkpointScope(observation.identity, model))
          : undefined
        // A model change has no baseline of its own yet. The session's other-model checkpoint still proves the
        // session is already inside the collection window, so the first new-model total counts in full.
        const sessionCheckpoint = !checkpointRow && semantics === 'cumulative' && observation.identity.sessionId !== null
          ? get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE session_id = ? ORDER BY last_observed_at DESC, scope_key LIMIT 1',
            observation.identity.sessionId)
          : undefined
        const previousTokens = checkpointRow ? checkpointTokens(checkpointRow) : null
        const previousCharge = checkpointRow ? checkpointCharge(checkpointRow) : null
        const counterReset = previousTokens !== null && countersReset(previousTokens, observation.tokens)
        const baselineObservedAt = (checkpointRow ?? sessionCheckpoint)?.last_observed_at
        const coverage = classifyCoverage(observation, {
          status: collection.status,
          startedAt: collection.startedAt,
          baselineObservedAt: typeof baselineObservedAt === 'string' ? baselineObservedAt : null,
          counterReset
        })
        const repeated = previousTokens !== null && sameTokenCounts(previousTokens, observation.tokens)
        const countedTokens = countedTokenContribution(observation, coverage, previousTokens, repeated)
        const countedCharge = countedChargeContribution(observation, coverage, previousCharge, repeated)

        const a = observation.attribution
        const taskId = a.kind === 'epic_session' ? null : a.taskId
        const epicId = a.kind === 'pr_review' ? null : a.epicId
        const ticketTrigger = a.kind === 'ticket_chat' ? a.trigger : null
        const epicMode = a.kind === 'epic_session' ? a.mode : null
        const prNumber = a.kind === 'pr_review' ? a.prNumber : null
        const prUrl = a.kind === 'pr_review' ? a.prUrl : null

        const id = Number(run(`INSERT INTO usage_observations (
          schema_version, event_id, dedupe_key, session_id, run_id, attempt,
          attribution_kind, board_id, task_id, epic_id, ticket_trigger, epic_mode, pr_number, pr_url,
          provider, requested_model, resolved_model, semantics, billing_basis, harness_id, harness_version,
          observed_at, session_started_at, collected_at, duration_ms, collection_status, coverage
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          observation.schemaVersion, observation.identity.eventId, dedupeKey, observation.identity.sessionId,
          observation.identity.runId, observation.identity.attempt,
          a.kind, a.boardId, taskId, epicId, ticketTrigger, epicMode, prNumber, prUrl,
          observation.model.provider, observation.model.requestedModel, observation.model.resolvedModel,
          semantics, observation.billingBasis !== 'unknown' ? observation.billingBasis
            : (deps.getSettings().billingModes?.[observation.model.provider?.toLowerCase() ?? `harness-${observation.harness.id}`] ?? 'unknown'),
          observation.harness.id, observation.harness.version,
          observation.timestamps.observedAt, observation.timestamps.sessionStartedAt,
          observation.timestamps.collectedAt, observation.timestamps.durationMs,
          collection.status, coverage).lastInsertRowid)

        for (const category of TOKEN_CATEGORIES) {
          const reported = observation.tokens[category]
          if (reported === null) continue // absent means the harness did not report it; a reported 0 is stored
          run('INSERT INTO usage_token_counts (observation_id, category, reported_count, counted_count) VALUES (?, ?, ?, ?)',
            id, category, reported, countedTokens[category] ?? 0)
        }
        if (observation.charge !== null) {
          run(`INSERT INTO usage_charges (observation_id, reported_amount, currency, source, counted_amount)
               VALUES (?, ?, ?, ?, ?)`,
            id, observation.charge.amount, observation.charge.currency, observation.charge.source, countedCharge?.amount ?? 0)
        }

        if (semantics === 'cumulative') {
          const nextTokens = previousTokens ?? emptyTokenCounts()
          for (const category of TOKEN_CATEGORIES) {
            const current = observation.tokens[category]
            if (current !== null) nextTokens[category] = current // keep the last known baseline for unreported categories
          }
          // A repeated total must not absorb a new charge into the baseline: it was not counted this time.
          const nextCharge = repeated || observation.charge === null ? previousCharge : observation.charge
          run(`INSERT INTO usage_cumulative_checkpoints (
            scope_key, scope_kind, session_id, model_key, last_event_id, last_attempt, last_observed_at,
            input_baseline, output_baseline, cache_read_baseline, cache_write_baseline, reasoning_baseline,
            charge_baseline_amount, charge_baseline_currency, charge_baseline_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(scope_key) DO UPDATE SET
            scope_kind = excluded.scope_kind, session_id = excluded.session_id, model_key = excluded.model_key,
            last_event_id = excluded.last_event_id, last_attempt = excluded.last_attempt,
            last_observed_at = excluded.last_observed_at,
            input_baseline = excluded.input_baseline, output_baseline = excluded.output_baseline,
            cache_read_baseline = excluded.cache_read_baseline, cache_write_baseline = excluded.cache_write_baseline,
            reasoning_baseline = excluded.reasoning_baseline,
            charge_baseline_amount = excluded.charge_baseline_amount,
            charge_baseline_currency = excluded.charge_baseline_currency,
            charge_baseline_source = excluded.charge_baseline_source,
            updated_at = datetime('now')`,
            checkpointScope(observation.identity, model), observation.identity.sessionId === null ? 'event' : 'session',
            observation.identity.sessionId, model, observation.identity.eventId, observation.identity.attempt,
            observation.timestamps.observedAt,
            nextTokens.input, nextTokens.output, nextTokens.cache_read, nextTokens.cache_write, nextTokens.reasoning,
            nextCharge?.amount ?? null, nextCharge?.currency ?? null, nextCharge?.source ?? null)
        }

        const stored = loadUsageObservation(id)!
        return {
          observation: stored, inserted: true, duplicate: repeated,
          countedTokens: stored.countedTokens, countedCharge: stored.countedCharge
        }
      })
    },
    getUsageCollectionState: (): UsageCollectionRecord => readUsageCollectionState(),
    /** Start collection once for this installation. Later calls keep the original `started_at`. */
    startUsageCollection(startedAt = new Date().toISOString()): UsageCollectionRecord {
      const current = readUsageCollectionState()
      if (current.status === 'active' && current.startedAt !== null) return current
      run(`INSERT INTO usage_collection_state (id, status, started_at) VALUES (1, 'active', ?)
           ON CONFLICT(id) DO UPDATE SET status = 'active',
             started_at = COALESCE(usage_collection_state.started_at, excluded.started_at)`, startedAt)
      return readUsageCollectionState()
    },
    listUsageObservations: (filter: UsageObservationFilter = {}) => listUsage(filter),
    saveVerifiedOpenRouterCharge(observationId: number, generationId: string, amount: number): boolean {
      if (!Number.isFinite(amount) || amount < 0 || !/^gen-[0-9A-Za-z-]{1,124}$/.test(generationId)) throw new Error('Invalid verified charge')
      const observation = loadUsageObservation(observationId)
      if (!observation || observation.model.provider !== 'openrouter' || observation.semantics !== 'incremental' || observation.billingBasis === 'subscription' || observation.collection.coverage !== 'collected' || observation.identity.eventId !== `pi:${generationId}`) throw new Error('Generation does not match a collected OpenRouter observation')
      return Number(run(`INSERT OR IGNORE INTO verified_usage_charges (observation_id, provider, provider_request_id, amount, currency, verified_at) VALUES (?, 'openrouter', ?, ?, 'USD', ?)`, observationId, generationId, amount, new Date().toISOString()).changes) > 0
    },
    usageObservationsForTicket: (taskId: number) => listUsage({ taskId }),
    usageObservationsForEpic: (epicId: number) => listUsage({ epicId }),
    usageObservationsForPr: (boardId: number, prNumber: number) => listUsage({ boardId, prNumber }),
    usageObservationsForBoard: (boardId: number) => listUsage({ boardId }),
    usageObservationsForSession: (sessionId: string) => listUsage({ sessionId }),
    /**
     * One filtered analytics query shared by every scope. Scope predicates and common filters are applied here
     * only, so global/board/ticket/chat boundaries cannot drift. Group totals are accumulated from the same
     * per-observation contributions as the ungrouped totals.
     */
    getAnalytics(scope: AnalyticsScope, scopeId: number | null | undefined, query: AnalyticsQuery = {}): AnalyticsResult {
      const scopeRef = validateAnalyticsScope(scope, scopeId)
      const canonical = validateAnalyticsQuery(query)
      const filter: UsageObservationFilter = {}
      if (scopeRef.kind === 'board') filter.boardId = scopeRef.id!
      if (scopeRef.kind === 'ticket') filter.taskId = scopeRef.id!
      if (scopeRef.kind === 'chat') {
        filter.taskId = scopeRef.id!
        filter.attributionKind = 'ticket_chat'
      }
      if (canonical.dates.startInclusive !== null) filter.observedFrom = canonical.dates.startInclusive
      if (canonical.dates.endExclusive !== null) filter.observedUntil = canonical.dates.endExclusive
      if (canonical.harness !== null) filter.harnessId = canonical.harness
      if (canonical.resolvedModel !== null) filter.resolvedModel = canonical.resolvedModel

      const observations = listUsage(filter)
      const totals = emptyRollup()
      const activities = new Map<AnalyticsActivityKind, MutableRollup>(
        ANALYTICS_ACTIVITY_KINDS.map((kind) => [kind, emptyRollup()])
      )
      const groupBuckets = new Map<AnalyticsGrouping, Map<string, MutableGroup>>(
        canonical.groupBy.map((grouping) => [grouping, new Map<string, MutableGroup>()])
      )

      const taskIds = new Set<number>()
      const epicIds = new Set<number>()
      for (const observation of observations) {
        const a = observation.attribution
        if (a.kind !== 'epic_session') taskIds.add(a.taskId)
        if (a.kind === 'ticket_chat' && a.epicId !== null) epicIds.add(a.epicId)
        if (a.kind === 'epic_session') epicIds.add(a.epicId)
      }
      // Titles are optional labels. Usage history is never filtered through live task/epic rows: archived and
      // deleted tickets keep their stable id and simply have no title.
      const titlesFor = (table: 'tasks' | 'epics', ids: Set<number>): Map<number, string> => {
        const titles = new Map<number, string>()
        if (ids.size === 0) return titles
        const placeholders = [...ids].map(() => '?').join(', ')
        for (const row of all<{ id: number; title: string }>(
          `SELECT id, title FROM ${table} WHERE id IN (${placeholders})`, ...ids)) {
          titles.set(row.id, row.title)
        }
        return titles
      }
      const taskTitles = titlesFor('tasks', taskIds)
      const epicTitles = titlesFor('epics', epicIds)

      const preCollection: AnalyticsPreCollection = {
        observations: 0,
        reportedTokens: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 },
        reportedCharges: []
      }
      const preCollectionCharges: MoneySum = new Map()

      for (const observation of observations) {
        const contribution = priceObservation(observation, deps.pricingCatalog?.())
        addObservation(totals, observation, contribution)
        addObservation(activities.get(observation.attribution.kind)!, observation, contribution)

        for (const grouping of canonical.groupBy) {
          const descriptor = groupDescriptor(grouping, observation, taskTitles, epicTitles)
          const buckets = groupBuckets.get(grouping)!
          let bucket = buckets.get(descriptor.key)
          if (!bucket) {
            bucket = { ...descriptor, totals: emptyRollup() }
            buckets.set(descriptor.key, bucket)
          }
          addObservation(bucket.totals, observation, contribution)
        }

        if (observation.collection.coverage === 'pre_collection') {
          preCollection.observations++
          for (const category of TOKEN_CATEGORIES) {
            const reported = observation.tokens[category]
            if (reported !== null) preCollection.reportedTokens[category] += reported
          }
          if (observation.charge !== null) {
            addMoney(preCollectionCharges, observation.charge.currency, observation.charge.amount)
          }
        }
      }

      const groups: AnalyticsGroup[] = []
      for (const grouping of canonical.groupBy) {
        const buckets = [...groupBuckets.get(grouping)!.values()]
          .sort((a, b) => a.key.localeCompare(b.key, 'en', { numeric: true }))
        for (const bucket of buckets) groups.push({ ...bucket, totals: finalizeRollup(bucket.totals) })
      }

      preCollection.reportedCharges = moneyTotals(preCollectionCharges)

      return {
        scope: scopeRef,
        query: canonical,
        totals: finalizeRollup(totals),
        activity: ANALYTICS_ACTIVITY_KINDS.map((kind) => ({
          kind,
          ...finalizeRollup(activities.get(kind)!)
        })) as AnalyticsActivityRollup[],
        groups,
        preCollection
      }
    },
    /**
     * The next durable attempt for a harness session. A resume (even after a restart) increments it; a brand-new
     * session starts at 1. Id-less observations use attempt 1 without consuming a session's sequence.
     */
    allocateUsageAttempt(sessionId: string | null): number {
      if (sessionId === null) return 1
      return tx(() => {
        const row = get<{ last_attempt: number }>('SELECT last_attempt FROM usage_session_attempts WHERE session_id = ?', sessionId)
        const attempt = (row?.last_attempt ?? 0) + 1
        run(`INSERT INTO usage_session_attempts (session_id, last_attempt, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(session_id) DO UPDATE SET last_attempt = excluded.last_attempt, updated_at = excluded.updated_at`,
        sessionId, attempt)
        return attempt
      })
    },
    getUsageCheckpoint(scopeKey: string): UsageCheckpoint | undefined {
      const r = get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE scope_key = ?', scopeKey)
      return r ? toCheckpoint(r) : undefined
    },
    /** The session's latest baseline (a session may have one per model, if its model changed). */
    getUsageCheckpointForSession(sessionId: string): UsageCheckpoint | undefined {
      const r = get<Row>(`SELECT * FROM usage_cumulative_checkpoints WHERE session_id = ?
        ORDER BY last_observed_at DESC, scope_key LIMIT 1`, sessionId)
      return r ? toCheckpoint(r) : undefined
    },
    getUsageCheckpointForSessionModel(sessionId: string, model: string | null): UsageCheckpoint | undefined {
      const r = get<Row>('SELECT * FROM usage_cumulative_checkpoints WHERE scope_key = ?', checkpointScope({ eventId: '', sessionId, runId: null, attempt: 1 }, model))
      return r ? toCheckpoint(r) : undefined
    },
    listUsageCheckpoints: () => all<Row>('SELECT * FROM usage_cumulative_checkpoints ORDER BY scope_key').map(toCheckpoint),

  }
}

export type UsageRepository = ReturnType<typeof createUsageRepository>
