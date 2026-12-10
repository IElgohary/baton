import { describe, expect, it } from 'vitest'
import {
  BILLING_BASES,
  TOKEN_CATEGORIES,
  analyticsDateBounds,
  emptyAnalyticsRollup,
  endOfUtcDayExclusive,
  validateAnalyticsQuery,
  validateAnalyticsScope,
  buildEpicSessionAttribution,
  buildPrReviewAttribution,
  buildTicketChatAttribution,
  classifyCoverage,
  countersReset,
  deltaTokens,
  emptyTokenCounts,
  isDuplicateObservation,
  modelKey,
  normalizeActivityAttribution,
  normalizeBillingBasis,
  normalizeCharge,
  normalizeModelIdentity,
  normalizeRequestedModel,
  normalizeTokenCounts,
  normalizeUsagePayload,
  observationDedupeKey,
  type ActivityAttribution,
  type EpicSessionAttributionInput,
  type PrReviewAttributionInput,
  type TicketChatAttributionInput,
  type TokenCounts,
  type UsageObservation
} from './analytics'

function tokens(overrides: Partial<TokenCounts> = {}): TokenCounts {
  return { ...emptyTokenCounts(), ...overrides }
}

function observation(overrides: Partial<UsageObservation> = {}): UsageObservation {
  return {
    schemaVersion: 1,
    event: 'usage_observation',
    identity: { eventId: 'evt-1', sessionId: 'sess-1', runId: 41, attempt: 1 },
    attribution: { kind: 'ticket_chat', boardId: 1, taskId: 7, epicId: null, trigger: 'column_trigger' },
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: tokens({ input: 100, output: 50, cache_read: 10, cache_write: 5 }),
    semantics: 'cumulative',
    charge: { amount: 0.02, currency: 'USD', source: 'harness' },
    billingBasis: 'metered',
    timestamps: {
      observedAt: '2026-01-01T10:05:00.000Z',
      sessionStartedAt: '2026-01-01T10:00:00.000Z',
      collectedAt: '2026-01-01T10:05:01.000Z',
      durationMs: 1000
    },
    collection: { status: 'active', coverage: 'collected' },
    harness: { id: 'claude', version: '2.0.0' },
    ...overrides
  }
}

const CLAUDE_RESULT = {
  type: 'result',
  subtype: 'success',
  session_id: 'claude-session-1',
  total_cost_usd: 0.0123,
  usage: {
    input_tokens: 120,
    output_tokens: 60,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 30
  },
  modelUsage: { 'claude-opus-4-5': { inputTokens: 120 } }
}

const PI_MESSAGE = {
  type: 'message_end',
  message: {
    role: 'assistant',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 18,
      cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0.0002, total: 0.0033 }
    },
    model: { id: 'claude-opus-4-5', name: 'Claude Opus 4.5', provider: 'anthropic', api: 'anthropic-messages' }
  }
}

const ANTIGRAVITY_STEP = {
  usage: { input_tokens: 20, output_tokens: 8, thinking_tokens: 4, cache_read_tokens: 3, total_tokens: 35 }
}

describe('usage observation contract', () => {
  it('represents a ticket-chat observation (column trigger) with every contract field', () => {
    const parsed = normalizeUsagePayload(CLAUDE_RESULT, { semantics: 'cumulative' })
    const attribution = buildTicketChatAttribution({ boardId: 2, taskId: 17, epicId: 3, trigger: 'column_trigger' })
    const obs = observation({
      identity: { eventId: 'result-1', sessionId: 'claude-session-1', runId: 9, attempt: 1 },
      attribution,
      model: { ...parsed.model, requestedModel: 'opus' },
      tokens: parsed.tokens,
      charge: parsed.charge,
      semantics: parsed.semantics,
      harness: { id: 'claude', version: '2.0.0' }
    })

    expect(obs).toMatchObject({
      schemaVersion: 1,
      event: 'usage_observation',
      identity: { eventId: 'result-1', sessionId: 'claude-session-1', runId: 9, attempt: 1 },
      attribution: { kind: 'ticket_chat', boardId: 2, taskId: 17, epicId: 3, trigger: 'column_trigger' },
      tokens: { input: 120, output: 60, cache_read: 0, cache_write: 30, reasoning: null },
      semantics: 'cumulative',
      charge: { amount: 0.0123, currency: 'USD', source: 'harness' },
      billingBasis: 'metered',
      collection: { status: 'active', coverage: 'collected' },
      harness: { id: 'claude', version: '2.0.0' }
    })
    expect(obs.timestamps.observedAt).toBe('2026-01-01T10:05:00.000Z')
    expect(new Date(obs.timestamps.observedAt).toISOString()).toBe(obs.timestamps.observedAt)
    expect(Object.keys(obs).sort()).toEqual([
      'attribution',
      'billingBasis',
      'charge',
      'collection',
      'event',
      'harness',
      'identity',
      'model',
      'schemaVersion',
      'semantics',
      'timestamps',
      'tokens'
    ])
  })

  it('represents an epic-session observation (breakdown) with no run row', () => {
    const attribution = buildEpicSessionAttribution({ boardId: 2, epicId: 5, mode: 'breakdown' })
    const obs = observation({
      identity: { eventId: 'epic-1', sessionId: null, runId: null, attempt: 1 },
      attribution,
      semantics: 'incremental',
      billingBasis: 'subscription',
      charge: null,
      harness: { id: 'pi', version: null }
    })

    expect(obs.attribution).toEqual({ kind: 'epic_session', boardId: 2, epicId: 5, mode: 'breakdown' })
    expect(obs.identity.runId).toBeNull()
    expect(obs.identity.sessionId).toBeNull()
    expect(obs.semantics).toBe('incremental')
    expect(obs.charge).toBeNull()
    expect(obs.harness.version).toBeNull()
    expect(normalizeActivityAttribution(obs.attribution)).toEqual(obs.attribution)
  })

  it('represents a PR-review observation with the PR number and URL', () => {
    const parsed = normalizeUsagePayload(PI_MESSAGE, { semantics: 'incremental' })
    const attribution = buildPrReviewAttribution({
      boardId: 2,
      taskId: 17,
      prNumber: 42,
      prUrl: 'https://github.com/example/repo/pull/42'
    })
    const obs = observation({
      identity: { eventId: 'pi-msg-1', sessionId: 'pi-session-1', runId: 9, attempt: 1 },
      attribution,
      model: parsed.model,
      tokens: parsed.tokens,
      charge: parsed.charge,
      semantics: parsed.semantics,
      harness: { id: 'pi', version: '1.2.3' }
    })

    expect(obs.attribution).toEqual({
      kind: 'pr_review',
      boardId: 2,
      taskId: 17,
      prNumber: 42,
      prUrl: 'https://github.com/example/repo/pull/42'
    })
    expect(obs.tokens).toEqual({ input: 10, output: 5, cache_read: 2, cache_write: 1, reasoning: null })
    expect(obs.charge).toEqual({ amount: 0.0033, currency: 'USD', source: 'harness' })
    expect(obs.model).toEqual({
      provider: 'anthropic',
      requestedModel: null,
      resolvedModel: 'claude-opus-4-5'
    })
    expect(obs.semantics).toBe('incremental')
  })
})

describe('token categories', () => {
  it('reads all five categories and keeps a reported zero as zero', () => {
    expect(
      normalizeTokenCounts({
        ...ANTIGRAVITY_STEP.usage,
        cache_write_tokens: 0,
        total_tokens: 999,
        future_tokens: 1234
      })
    ).toEqual({ input: 20, output: 8, cache_read: 3, cache_write: 0, reasoning: 4 })
  })

  it('leaves a category the harness did not report as null, never as zero', () => {
    expect(normalizeTokenCounts({ input_tokens: 5 })).toEqual({
      input: 5,
      output: null,
      cache_read: null,
      cache_write: null,
      reasoning: null
    })
  })

  it('ignores unknown categories and rejects negative, non-finite or non-numeric counts', () => {
    expect(
      normalizeTokenCounts({
        input_tokens: -1,
        output_tokens: Number.NaN,
        cache_read_input_tokens: Number.POSITIVE_INFINITY,
        cache_creation_input_tokens: '12',
        thinking_tokens: null,
        mystery_tokens: 7
      })
    ).toEqual(emptyTokenCounts())
    expect(normalizeTokenCounts(null)).toEqual(emptyTokenCounts())
    expect(normalizeTokenCounts('not a payload')).toEqual(emptyTokenCounts())
  })
})

describe('provider and resolved model identity', () => {
  it('prefers the resolved model over the requested alias', () => {
    const model = normalizeModelIdentity({
      model: { id: 'claude-opus-4-5-20251101', provider: 'anthropic' },
      requestedModel: 'opus'
    })
    expect(model).toEqual({
      provider: 'anthropic',
      requestedModel: 'opus',
      resolvedModel: 'claude-opus-4-5-20251101'
    })
    expect(modelKey(model)).toBe('claude-opus-4-5-20251101')
    expect(modelKey({ provider: null, requestedModel: 'opus', resolvedModel: null })).toBe('opus')
    expect(modelKey({ provider: null, requestedModel: null, resolvedModel: null })).toBeNull()
  })

  it('prefers the provider responseModel over the requested model name', () => {
    const topLevel = normalizeModelIdentity({
      provider: 'openrouter',
      model: 'moonshotai/kimi-k2.7-code',
      responseModel: 'moonshotai/kimi-k2.7-code-20260101',
      requestedModel: 'moonshotai/kimi-k2.7-code'
    })
    expect(topLevel).toEqual({
      provider: 'openrouter',
      requestedModel: 'moonshotai/kimi-k2.7-code',
      resolvedModel: 'moonshotai/kimi-k2.7-code-20260101'
    })
    expect(modelKey(topLevel)).toBe('moonshotai/kimi-k2.7-code-20260101')
    expect(
      normalizeModelIdentity({
        message: { provider: 'anthropic', model: 'claude-opus-4-5', response_model: 'claude-opus-4-5-20251101' }
      })
    ).toEqual({ provider: 'anthropic', requestedModel: null, resolvedModel: 'claude-opus-4-5-20251101' })
  })

  it('keeps unknown providers and the harness default model as null', () => {
    expect(normalizeModelIdentity({ usage: { input_tokens: 1 } })).toEqual({
      provider: null,
      requestedModel: null,
      resolvedModel: null
    })
    expect(normalizeRequestedModel('')).toBeNull()
    expect(normalizeRequestedModel('   ')).toBeNull()
    expect(normalizeRequestedModel(42)).toBeNull()
    expect(normalizeRequestedModel('  sonnet  ')).toBe('sonnet')
  })

  it('reads the model from a get_state style response nested under data', () => {
    expect(
      normalizeModelIdentity({
        type: 'response',
        command: 'get_state',
        data: { model: { id: 'moonshotai/kimi-k2.7-code', provider: 'openrouter' }, sessionId: 's1' }
      })
    ).toEqual({ provider: 'openrouter', requestedModel: null, resolvedModel: 'moonshotai/kimi-k2.7-code' })
  })
})

describe('reported charges', () => {
  it('reads a harness-reported amount and currency', () => {
    expect(normalizeCharge({ total_cost_usd: 0.25 })).toEqual({ amount: 0.25, currency: 'USD', source: 'harness' })
    expect(normalizeCharge({ cost: { total: 1.5 } }, 'rate_card')).toEqual({
      amount: 1.5,
      currency: 'USD',
      source: 'rate_card'
    })
    expect(normalizeCharge({ amount: 0, currency: 'eur', source: 'rate_card' })).toEqual({
      amount: 0,
      currency: 'EUR',
      source: 'rate_card'
    })
  })

  it('returns null when no charge was reported or the value is unusable', () => {
    expect(normalizeCharge({ usage: { input_tokens: 1 } })).toBeNull()
    expect(normalizeCharge({ total_cost_usd: -1 })).toBeNull()
    expect(normalizeCharge({ total_cost_usd: Number.NaN })).toBeNull()
    expect(normalizeCharge({ cost: { total: 'included' } })).toBeNull()
    expect(normalizeCharge(null)).toBeNull()
  })
})

describe('billing basis', () => {
  it('passes known bases through and maps everything else to unknown', () => {
    expect(BILLING_BASES).toEqual(['subscription', 'metered', 'unknown'])
    expect(normalizeBillingBasis('subscription')).toBe('subscription')
    expect(normalizeBillingBasis('metered')).toBe('metered')
    expect(normalizeBillingBasis('unknown')).toBe('unknown')
    expect(normalizeBillingBasis('per-token')).toBe('unknown')
    expect(normalizeBillingBasis(null)).toBe('unknown')
    expect(normalizeBillingBasis(1)).toBe('unknown')
  })
})

describe('cumulative versus incremental semantics', () => {
  const baseline = tokens({ input: 100, output: 50, cache_read: 10, cache_write: 5, reasoning: 2 })
  const current = tokens({ input: 130, output: 65, cache_read: 12, cache_write: 5, reasoning: 4 })

  it('measures a cumulative observation as the delta from the session baseline', () => {
    expect(deltaTokens(baseline, current)).toEqual({
      input: 30,
      output: 15,
      cache_read: 2,
      cache_write: 0,
      reasoning: 2
    })
    expect(countersReset(baseline, current)).toBe(false)
  })

  it('treats an incremental observation as only this step, so steps are summed', () => {
    const step1 = normalizeUsagePayload({ usage: { input_tokens: 10, output_tokens: 5 } }, { semantics: 'incremental' })
    const step2 = normalizeUsagePayload({ usage: { input_tokens: 20, output_tokens: 7 } }, { semantics: 'incremental' })
    expect(step1.semantics).toBe('incremental')
    expect(step2.tokens.input).toBe(20) // not 30: each message carries its own step
    expect((step1.tokens.input ?? 0) + (step2.tokens.input ?? 0)).toBe(30)
    expect((step1.tokens.output ?? 0) + (step2.tokens.output ?? 0)).toBe(12)
  })

  it('detects a counter reset and clamps the decrease to a zero delta', () => {
    const reset = tokens({ input: 20, output: 70, cache_read: 0, cache_write: 1, reasoning: null })
    expect(countersReset(baseline, reset)).toBe(true)
    expect(deltaTokens(baseline, reset)).toEqual({
      input: 0,
      output: 20,
      cache_read: 0,
      cache_write: 0,
      reasoning: null
    })
    // A reset baseline only seeds a partial observation; it cannot recover the pre-reset totals.
    const active = { status: 'active' as const, startedAt: '2026-01-01T10:00:00.000Z' }
    expect(classifyCoverage(observation({ tokens: reset }), { ...active, counterReset: true })).toBe('partial')
  })
})

describe('event identity, resume and duplicates', () => {
  const first = observation({ tokens: tokens({ input: 100, output: 40 }) })

  it('dedupes an exact replay by eventId and dedupe key', () => {
    const replay = observation({
      timestamps: { ...first.timestamps, observedAt: '2026-01-01T10:06:00.000Z' }
    })
    expect(observationDedupeKey(replay)).toBe(observationDedupeKey(first))
    expect(isDuplicateObservation(first, replay)).toBe(true)
  })

  it('treats a repeated cumulative total as a redundant, zero-delta observation', () => {
    const repeated = observation({
      identity: { eventId: 'evt-2', sessionId: 'sess-1', runId: 41, attempt: 1 },
      tokens: first.tokens,
      timestamps: { ...first.timestamps, observedAt: '2026-01-01T10:07:00.000Z' }
    })
    expect(observationDedupeKey(repeated)).not.toBe(observationDedupeKey(first))
    expect(isDuplicateObservation(first, repeated)).toBe(true)
    expect(deltaTokens(first.tokens, repeated.tokens)).toEqual(tokens({ input: 0, output: 0 }))
  })

  it('keeps the session id and baseline across a resume while attempt increments', () => {
    const afterResume = observation({
      identity: { eventId: 'evt-3', sessionId: 'sess-1', runId: 41, attempt: 2 },
      tokens: tokens({ input: 180, output: 70 })
    })
    expect(afterResume.identity.sessionId).toBe(first.identity.sessionId)
    expect(afterResume.identity.runId).toBe(first.identity.runId)
    expect(afterResume.identity.attempt).toBe(2)
    expect(observationDedupeKey(afterResume)).not.toBe(observationDedupeKey(first))
    // The counter continued across the resume: the contribution is 80, not the whole 180.
    expect(deltaTokens(first.tokens, afterResume.tokens)).toEqual(tokens({ input: 80, output: 30 }))
  })
})

describe('collection start and coverage', () => {
  const startedAt = '2026-01-01T10:00:00.000Z'
  const active = { status: 'active' as const, startedAt }

  it('marks observations before collection started as pre_collection', () => {
    const before = observation({
      timestamps: { ...observation().timestamps, observedAt: '2026-01-01T09:59:59.000Z' }
    })
    expect(classifyCoverage(before, { ...active, baselineObservedAt: null })).toBe('pre_collection')
  })

  it('marks the first cumulative delta after the start as partial until the baseline is rebuilt', () => {
    expect(classifyCoverage(observation(), { ...active, baselineObservedAt: '2026-01-01T09:50:00.000Z' })).toBe('partial')
    expect(classifyCoverage(observation(), { ...active, baselineObservedAt: '2026-01-01T10:01:00.000Z' })).toBe('collected')
  })

  it('treats a first cumulative observation mid-session as partial, and one from the start as collected', () => {
    const midSession = observation({
      timestamps: { ...observation().timestamps, sessionStartedAt: '2026-01-01T09:30:00.000Z' }
    })
    expect(classifyCoverage(midSession, { ...active, baselineObservedAt: null })).toBe('partial')
    const fromStart = observation({
      timestamps: { ...observation().timestamps, sessionStartedAt: startedAt }
    })
    expect(classifyCoverage(fromStart, { ...active, baselineObservedAt: null })).toBe('collected')
  })

  it('treats incremental steps after the start as collected, and non-active statuses as pre_collection', () => {
    const incremental = observation({ semantics: 'incremental' })
    expect(classifyCoverage(incremental, { ...active, baselineObservedAt: '2026-01-01T09:00:00.000Z' })).toBe('collected')
    expect(classifyCoverage(observation(), { status: 'not_started', startedAt: null })).toBe('pre_collection')
    expect(classifyCoverage(observation(), { status: 'disabled', startedAt: null })).toBe('pre_collection')
    expect(classifyCoverage(observation(), { status: 'unknown', startedAt })).toBe('pre_collection')
  })
})

describe('unknown fields', () => {
  it('ignores extra and future fields instead of surfacing them or throwing', () => {
    const raw = {
      usage: {
        input_tokens: 3,
        output_tokens: 4,
        cache_read_input_tokens: 'not-a-number',
        cache_creation_input_tokens: null,
        future_tokens: 99
      },
      total_cost_usd: 0.02,
      cost: { total: 99, future: true },
      model: { id: 'model-1', provider: 'provider-1', future: 'x' },
      requested_model: 'alias-1',
      foo: 1,
      futureField: { nested: true },
      unexpectedArray: [1, 2],
      session_id: 'session-ignored-by-this-helper',
      message: { role: 'assistant', usage: { input: 999 } }
    }

    const parsed = normalizeUsagePayload(raw, { semantics: 'cumulative' })
    expect(Object.keys(parsed).sort()).toEqual(['charge', 'model', 'semantics', 'tokens'])
    expect(Object.keys(parsed.model).sort()).toEqual(['provider', 'requestedModel', 'resolvedModel'])
    expect(Object.keys(parsed.tokens).sort()).toEqual([...TOKEN_CATEGORIES].sort())
    expect(Object.keys(parsed.charge!).sort()).toEqual(['amount', 'currency', 'source'])
    expect(parsed.tokens).toEqual({ input: 3, output: 4, cache_read: null, cache_write: null, reasoning: null })
    expect(parsed.charge).toEqual({ amount: 0.02, currency: 'USD', source: 'harness' })
    expect(parsed.model).toEqual({ provider: 'provider-1', requestedModel: 'alias-1', resolvedModel: 'model-1' })
  })

  it('does not throw on malformed payloads and returns all-unknown values', () => {
    for (const raw of [null, undefined, 42, 'payload', [], { usage: 'nope' }, { message: [] }]) {
      expect(() => normalizeUsagePayload(raw, { semantics: 'incremental' })).not.toThrow()
      const parsed = normalizeUsagePayload(raw, { semantics: 'incremental' })
      expect(parsed.tokens).toEqual(emptyTokenCounts())
      expect(parsed.charge).toBeNull()
      expect(parsed.model).toEqual({ provider: null, requestedModel: null, resolvedModel: null })
    }
  })

  it('keeps only contract fields on an attribution parsed from untrusted data', () => {
    const parsed = normalizeActivityAttribution({
      kind: 'pr_review',
      boardId: 2,
      taskId: 17,
      prNumber: 42,
      prUrl: '  https://github.com/example/repo/pull/42  ',
      futureField: 'ignored'
    })
    expect(parsed).toEqual({
      kind: 'pr_review',
      boardId: 2,
      taskId: 17,
      prNumber: 42,
      prUrl: 'https://github.com/example/repo/pull/42'
    })
    expect(Object.keys(parsed!).sort()).toEqual(['boardId', 'kind', 'prNumber', 'prUrl', 'taskId'])
  })
})

describe('attribution validation', () => {
  it('requires the ids each surface needs', () => {
    expect(() =>
      buildTicketChatAttribution({ boardId: 1, trigger: 'column_trigger' } as unknown as TicketChatAttributionInput)
    ).toThrow(/taskId/)
    expect(() =>
      buildEpicSessionAttribution({ boardId: 1, mode: 'brainstorm' } as unknown as EpicSessionAttributionInput)
    ).toThrow(/epicId/)
    expect(() =>
      buildPrReviewAttribution({ boardId: 1, taskId: 2 } as unknown as PrReviewAttributionInput)
    ).toThrow(/prNumber/)
    expect(() =>
      buildTicketChatAttribution({ boardId: 1, taskId: 2, trigger: 'bogus' } as unknown as TicketChatAttributionInput)
    ).toThrow(/trigger/)
    expect(() => buildEpicSessionAttribution({ boardId: 1, epicId: 2, mode: 'plan' } as unknown as EpicSessionAttributionInput)).toThrow(
      /mode/
    )
  })

  it('rejects unknown attribution kinds instead of guessing', () => {
    expect(normalizeActivityAttribution({ kind: 'mystery', boardId: 1 })).toBeNull()
    expect(normalizeActivityAttribution(null)).toBeNull()
    expect(normalizeActivityAttribution({ kind: 'ticket_chat', boardId: 1, taskId: 0, trigger: 'answer' })).toBeNull()
    expect(normalizeActivityAttribution({ kind: 'epic_session', boardId: 1, epicId: 2, mode: 'plan' })).toBeNull()
    const valid: ActivityAttribution = { kind: 'ticket_chat', boardId: 1, taskId: 2, epicId: null, trigger: 'answer' }
    expect(normalizeActivityAttribution(valid)).toEqual(valid)
  })
})

describe('analytics query validation', () => {
  it('canonicalizes an empty query and computes half-open UTC boundaries', () => {
    expect(validateAnalyticsQuery({})).toEqual({
      startDate: null,
      endDate: null,
      harness: null,
      resolvedModel: null,
      groupBy: [],
      dates: { startDate: null, endDate: null, startInclusive: null, endExclusive: null }
    })
    expect(validateAnalyticsQuery({ startDate: '2026-01-02', endDate: '2026-01-03' }).dates).toEqual({
      startDate: '2026-01-02',
      endDate: '2026-01-03',
      startInclusive: '2026-01-02T00:00:00.000Z',
      endExclusive: '2026-01-04T00:00:00.000Z'
    })
    // A single end date includes the whole day, so a same-day range is valid.
    expect(validateAnalyticsQuery({ startDate: '2026-01-03', endDate: '2026-01-03' }).dates).toEqual({
      startDate: '2026-01-03',
      endDate: '2026-01-03',
      startInclusive: '2026-01-03T00:00:00.000Z',
      endExclusive: '2026-01-04T00:00:00.000Z'
    })
    expect(analyticsDateBounds('2026-02-28', '2026-02-28').endExclusive).toBe('2026-03-01T00:00:00.000Z')
    expect(endOfUtcDayExclusive('2026-12-31')).toBe('2027-01-01T00:00:00.000Z')
  })

  it('trims exact filters and rejects empty ones', () => {
    expect(validateAnalyticsQuery({ harness: '  claude  ', resolvedModel: ' claude-opus-4-5 ' }))
      .toMatchObject({ harness: 'claude', resolvedModel: 'claude-opus-4-5' })
    expect(() => validateAnalyticsQuery({ resolvedModel: null, harness: null })).not.toThrow()
    for (const query of [{ harness: '' }, { harness: '   ' }, { resolvedModel: '' }, { resolvedModel: 42 }, { harness: false }]) {
      expect(() => validateAnalyticsQuery(query)).toThrow(/Analytics query/)
    }
    expect(() => validateAnalyticsQuery({ startDate: '' })).toThrow(/startDate/)
  })

  it('rejects malformed and impossible dates and reversed ranges', () => {
    for (const value of ['2026-1-01', '2026-01-1', '01-01-2026', '2026-02-30', '2026-13-01', 'yesterday', '2026-01-01T00:00:00Z']) {
      expect(() => validateAnalyticsQuery({ startDate: value }), value).toThrow(/valid UTC calendar date/)
    }
    expect(() => validateAnalyticsQuery({ startDate: '2026-01-02', endDate: '2026-01-01' }))
      .toThrow(/startDate must not be after endDate/)
    expect(validateAnalyticsQuery({ startDate: null, endDate: '2026-01-01' }).startDate).toBeNull()
  })

  it('rejects unknown keys, group values and empty group lists', () => {
    expect(() => validateAnalyticsQuery({ scope: 'board' })).toThrow(/unknown field "scope"/)
    expect(() => validateAnalyticsQuery({ start_date: '2026-01-01' })).toThrow(/unknown field/)
    expect(() => validateAnalyticsQuery({ groupBy: 'bogus' })).toThrow(/unknown grouping/)
    expect(() => validateAnalyticsQuery({ groupBy: ['day', 'bogus'] })).toThrow(/unknown grouping/)
    expect(() => validateAnalyticsQuery({ groupBy: [] })).toThrow(/groupBy cannot be empty/)
    expect(() => validateAnalyticsQuery({ groupBy: [1] })).toThrow(/groupBy values must be strings/)
    expect(() => validateAnalyticsQuery(null as never)).toThrow(/must be an object/)
    expect(() => validateAnalyticsQuery([] as never)).toThrow(/must be an object/)
    expect(() => validateAnalyticsQuery(undefined)).not.toThrow() // omitted query is the same as {}
  })

  it('canonicalizes grouping aliases, order and duplicates', () => {
    expect(validateAnalyticsQuery({ groupBy: ['model', 'utc_day', 'activity', 'ticket', 'day'] }).groupBy)
      .toEqual(['day', 'resolved_model', 'activity_type', 'ticket'])
    expect(validateAnalyticsQuery({ groupBy: 'harness' }).groupBy).toEqual(['harness'])
    expect(validateAnalyticsQuery({ groupBy: ['epic', 'pr', 'pr_review'] }).groupBy).toEqual(['epic', 'pr_review'])
  })
})

describe('analytics scope validation', () => {
  it('accepts a global scope with no id and positive ids for the other scopes', () => {
    expect(validateAnalyticsScope('global')).toEqual({ kind: 'global', id: null })
    expect(validateAnalyticsScope('global', null)).toEqual({ kind: 'global', id: null })
    expect(validateAnalyticsScope('board', 3)).toEqual({ kind: 'board', id: 3 })
    expect(validateAnalyticsScope('ticket', 7)).toEqual({ kind: 'ticket', id: 7 })
    expect(validateAnalyticsScope('chat', 7)).toEqual({ kind: 'chat', id: 7 })
  })

  it('rejects unknown scopes and malformed ids', () => {
    for (const scope of ['everything', '', null, 1]) expect(() => validateAnalyticsScope(scope as never, 1)).toThrow(/scope/)
    for (const id of [0, -1, 1.5, '1', null, undefined, Infinity]) {
      expect(() => validateAnalyticsScope('board', id), String(id)).toThrow(/positive integer id/)
    }
    expect(() => validateAnalyticsScope('global', 1)).toThrow(/does not take an id/)
  })
})

describe('analytics rollup defaults', () => {
  it('starts every token category and coverage counter at zero', () => {
    const rollup = emptyAnalyticsRollup()
    expect(rollup.tokens).toEqual({ input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0 })
    expect(Object.keys(rollup.tokenCoverage)).toEqual([...TOKEN_CATEGORIES])
    for (const category of TOKEN_CATEGORIES) {
      expect(rollup.tokenCoverage[category]).toEqual({ observations: 0, reportedZeros: 0, absent: 0 })
    }
    expect(rollup.chargeCoverage).toEqual({ reported: 0, absent: 0, reportedZeros: 0 })
    expect(rollup.costCoverage).toEqual({ priced: 0, partial: 0, unpriced: 0 })
    expect(rollup.reportedCharges).toEqual([])
    expect(rollup.estimates).toEqual([])
  })
})
