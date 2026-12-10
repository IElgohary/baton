import { describe, expect, it } from 'vitest'
import {
  LIMIT_KINDS,
  LIMIT_SCOPE_KINDS,
  LIMIT_STATUSES,
  LIMIT_UNAVAILABLE_REASONS,
  LIMIT_UNITS,
  LIMIT_WINDOWS,
  boundedDetail,
  limitKey,
  normalizeLimitReading,
  normalizeLimitRecord,
  normalizeLimitUnavailable,
  withLimitState,
  type ApiRateLimitReading,
  type ContextWindowLimitReading,
  type QuotaLimitReading,
  type RemainingAllowanceReading,
  type ResetReading,
  type SpendLimitReading
} from './limits'

const account = { kind: 'account' as const, id: 'acct-1' }
const resetAt = '2026-02-01T00:00:00.000Z'

function quota(overrides: Partial<QuotaLimitReading> = {}): QuotaLimitReading {
  return {
    schemaVersion: 1,
    kind: 'quota',
    provider: 'anthropic',
    model: null,
    scope: account,
    limit: 100,
    used: 25,
    unit: 'tokens',
    window: 'month',
    resetAt,
    ...overrides
  }
}

function contextWindow(overrides: Partial<ContextWindowLimitReading> = {}): ContextWindowLimitReading {
  return {
    schemaVersion: 1,
    kind: 'context_window',
    provider: 'anthropic',
    model: 'claude-opus-4-5',
    scope: { kind: 'model', id: 'claude-opus-4-5' },
    maxTokens: 200_000,
    usedTokens: 0,
    ...overrides
  }
}

describe('normalized limit variants', () => {
  it('normalizes a quota reading, including a reported zero', () => {
    const reading = normalizeLimitReading({
      kind: 'quota',
      provider: ' anthropic ',
      model: '   ',
      scope: { kind: 'account', id: ' acct-1 ' },
      limit: 0,
      used: 120,
      unit: 'tokens',
      window: 'month',
      resetAt: '2026-02-01T05:30:00+05:30',
      futureField: 'ignored'
    })

    expect(reading).toEqual({
      schemaVersion: 1,
      kind: 'quota',
      provider: 'anthropic',
      model: null,
      scope: { kind: 'account', id: 'acct-1' },
      limit: 0,
      used: 120,
      unit: 'tokens',
      window: 'month',
      resetAt: '2026-02-01T00:00:00.000Z'
    })
    expect(Object.keys(reading!).sort()).toEqual([
      'kind',
      'limit',
      'model',
      'provider',
      'resetAt',
      'schemaVersion',
      'scope',
      'unit',
      'used',
      'window'
    ])
    expect(Object.keys(reading!.scope).sort()).toEqual(['id', 'kind'])
  })

  it('normalizes a remaining-allowance reading and keeps a zero', () => {
    const reading = normalizeLimitReading({
      kind: 'remaining_allowance',
      provider: 'openrouter',
      model: 'moonshotai/kimi-k2',
      scope: { kind: 'project', id: 'proj-1' },
      remaining: 0,
      unit: 'credits',
      window: 'day',
      resetAt
    })
    expect(reading).toEqual({
      schemaVersion: 1,
      kind: 'remaining_allowance',
      provider: 'openrouter',
      model: 'moonshotai/kimi-k2',
      scope: { kind: 'project', id: 'proj-1' },
      remaining: 0,
      unit: 'credits',
      window: 'day',
      resetAt
    } satisfies RemainingAllowanceReading)
  })

  it('normalizes a standalone reset reading', () => {
    const reading = normalizeLimitReading({
      kind: 'reset',
      provider: 'anthropic',
      scope: { kind: 'organization', id: 'org-1' },
      window: 'week',
      resetAt
    })
    expect(reading).toEqual({
      schemaVersion: 1,
      kind: 'reset',
      provider: 'anthropic',
      model: null,
      scope: { kind: 'organization', id: 'org-1' },
      window: 'week',
      resetAt
    } satisfies ResetReading)
  })

  it('normalizes a context-window reading with an unknown used count', () => {
    const reading = normalizeLimitReading({
      kind: 'context_window',
      provider: 'anthropic',
      model: 'claude-opus-4-5',
      scope: { kind: 'model', id: 'claude-opus-4-5' },
      maxTokens: 200_000
    })
    expect(reading).toEqual(contextWindow({ usedTokens: null }) satisfies ContextWindowLimitReading)
  })

  it('normalizes an API rate reading and keeps a zero remaining count', () => {
    const reading = normalizeLimitReading({
      kind: 'api_rate',
      provider: 'anthropic',
      scope: account,
      limit: 1000,
      remaining: 0,
      window: 'minute',
      resetAt
    })
    expect(reading).toEqual({
      schemaVersion: 1,
      kind: 'api_rate',
      provider: 'anthropic',
      model: null,
      scope: account,
      limit: 1000,
      remaining: 0,
      window: 'minute',
      resetAt
    } satisfies ApiRateLimitReading)
  })

  it('normalizes a spend reading, including a zero and an uppercased currency', () => {
    const reading = normalizeLimitReading({
      kind: 'spend',
      provider: 'openai',
      scope: { kind: 'project', id: 'proj-1' },
      limit: 50,
      spent: 0,
      currency: ' usd ',
      window: 'month',
      resetAt
    })
    expect(reading).toEqual({
      schemaVersion: 1,
      kind: 'spend',
      provider: 'openai',
      model: null,
      scope: { kind: 'project', id: 'proj-1' },
      limit: 50,
      spent: 0,
      currency: 'USD',
      window: 'month',
      resetAt
    } satisfies SpendLimitReading)
  })

  it('leaves every unreported value null instead of inventing one', () => {
    const reading = normalizeLimitReading({ kind: 'quota', scope: { kind: 'session', id: 'sess-1' } })
    expect(reading).toEqual({
      schemaVersion: 1,
      kind: 'quota',
      provider: null,
      model: null,
      scope: { kind: 'session', id: 'sess-1' },
      limit: null,
      used: null,
      unit: null,
      window: null,
      resetAt: null
    })
  })
})

describe('limit value validation', () => {
  it('rejects negative, non-finite, non-numeric and unknown enum values', () => {
    const reading = normalizeLimitReading({
      kind: 'quota',
      provider: 'anthropic',
      scope: account,
      limit: -1,
      used: Number.NaN,
      unit: 'mystery',
      window: 'fortnight',
      resetAt: 'not-a-date'
    })
    expect(reading).toMatchObject({
      limit: null,
      used: null,
      unit: null,
      window: null,
      resetAt: null
    })

    expect(
      normalizeLimitReading({
        kind: 'api_rate',
        provider: 'anthropic',
        scope: account,
        limit: Number.POSITIVE_INFINITY,
        remaining: -0.01,
        resetAt: 42
      })
    ).toMatchObject({ limit: null, remaining: null, resetAt: null })
    expect(
      normalizeLimitReading({
        kind: 'spend',
        provider: 'openai',
        scope: account,
        limit: '50',
        spent: Number.NEGATIVE_INFINITY,
        currency: '',
        resetAt: null
      })
    ).toMatchObject({ limit: null, spent: null, currency: null, resetAt: null })
    expect(
      normalizeLimitReading({
        kind: 'context_window',
        provider: 'anthropic',
        model: 'm',
        scope: { kind: 'model', id: 'm' },
        maxTokens: Number.NaN,
        usedTokens: -5
      })
    ).toMatchObject({ maxTokens: null, usedTokens: null })
  })

  it('rejects an unknown kind, a missing scope and an unknown scope kind', () => {
    expect(normalizeLimitReading(null)).toBeNull()
    expect(normalizeLimitReading({ kind: 'mystery', scope: account })).toBeNull()
    expect(normalizeLimitReading({ kind: 'quota' })).toBeNull()
    expect(normalizeLimitReading({ kind: 'quota', scope: { kind: 'galaxy', id: 'x' } })).toBeNull()
  })

  it('normalizes full-record timestamps and rejects an unknown status', () => {
    const record = normalizeLimitRecord({
      ...quota(),
      status: 'stale',
      checkedAt: '2026-01-01T05:00:00+05:00',
      error: '  refresh failed  '
    })
    expect(record).toEqual({
      ...quota(),
      status: 'stale',
      checkedAt: '2026-01-01T00:00:00.000Z',
      error: 'refresh failed'
    })
    expect(normalizeLimitRecord({ ...quota(), status: 'bogus', checkedAt: null })).toBeNull()
    expect(normalizeLimitRecord({ ...quota(), status: 'available', checkedAt: 'nope' })?.checkedAt).toBeNull()
  })

  it('attaches service state without mutating the reading', () => {
    const reading = quota()
    const record = withLimitState(reading, { status: 'available', checkedAt: resetAt, error: null })
    expect(record).toEqual({ ...reading, status: 'available', checkedAt: resetAt, error: null })
    expect('status' in reading).toBe(false)
  })

  it('publishes complete enum lists', () => {
    expect(LIMIT_KINDS).toEqual([
      'quota',
      'remaining_allowance',
      'reset',
      'context_window',
      'api_rate',
      'spend'
    ])
    expect(LIMIT_STATUSES).toEqual(['available', 'stale', 'unavailable'])
    expect(LIMIT_SCOPE_KINDS).toEqual(['session', 'account', 'organization', 'project', 'model'])
    expect(LIMIT_WINDOWS).toEqual(['minute', 'hour', 'day', 'week', 'month', 'session', 'lifetime'])
    expect(LIMIT_UNITS).toEqual(['tokens', 'requests', 'credits', 'percent'])
    expect(LIMIT_UNAVAILABLE_REASONS).toEqual([
      'unsupported',
      'inaccessible',
      'unauthenticated',
      'unsupported_version',
      'malformed'
    ])
  })
})

describe('percentage-only limits', () => {
  it('keeps a reported percentage as a percent quota with an implicit 100 cap', () => {
    const reading = normalizeLimitReading({
      kind: 'quota',
      provider: 'anthropic',
      scope: account,
      limit: 100,
      used: 24,
      unit: 'percent',
      window: 'session',
      resetAt
    })
    expect(reading).toMatchObject({ kind: 'quota', limit: 100, used: 24, unit: 'percent', window: 'session' })
    expect(limitKey(reading!)).not.toBeNull()
  })

  it('does not let a percent reading share a key with a token reading', () => {
    const percent = quota({ unit: 'percent', limit: 100, used: 24 })
    expect(limitKey(percent)).not.toBe(limitKey(quota()))
  })
})

describe('explicitly unavailable data', () => {
  it('normalizes a bounded unsupported/unavailable entry', () => {
    expect(normalizeLimitUnavailable({ kind: 'spend', reason: 'unsupported' })).toEqual({
      kind: 'spend',
      reason: 'unsupported',
      detail: null
    })
    expect(
      normalizeLimitUnavailable({ kind: 'quota', reason: 'unauthenticated', detail: 'Not signed in: run `claude auth login`' })
    ).toEqual({ kind: 'quota', reason: 'unauthenticated', detail: 'Not signed in: run `claude auth login`' })
  })

  it('rejects unknown kinds/reasons and bounds the detail', () => {
    expect(normalizeLimitUnavailable({ kind: 'mystery', reason: 'unsupported' })).toBeNull()
    expect(normalizeLimitUnavailable({ kind: 'quota', reason: 'because' })).toBeNull()
    expect(normalizeLimitUnavailable(null)).toBeNull()
    const long = 'x'.repeat(500)
    expect(normalizeLimitUnavailable({ kind: 'quota', reason: 'malformed', detail: long })!.detail).toHaveLength(300)
    expect(boundedDetail('a\n\nb\t c')).toBe('a b c')
  })
})

describe('canonical limit keys', () => {
  it('gives identical shared limits the same key', () => {
    expect(limitKey(quota())).toBe(limitKey(quota()))
    expect(limitKey(quota())).not.toBeNull()
  })

  it('distinguishes account scopes, model applicability and windows', () => {
    expect(limitKey(quota({ scope: { kind: 'account', id: 'acct-2' } }))).not.toBe(limitKey(quota()))
    expect(limitKey(quota({ model: 'claude-opus-4-5' }))).not.toBe(limitKey(quota()))
    expect(limitKey(quota({ window: 'week' }))).not.toBe(limitKey(quota()))
    expect(limitKey(quota({ resetAt: '2026-02-08T00:00:00.000Z' }))).not.toBe(limitKey(quota()))
    expect(limitKey(quota({ unit: 'requests' }))).not.toBe(limitKey(quota()))
  })

  it('distinguishes model-scoped context windows', () => {
    const sonnet = contextWindow({
      model: 'claude-sonnet-4-5',
      scope: { kind: 'model', id: 'claude-sonnet-4-5' }
    })
    expect(limitKey(contextWindow())).not.toBe(limitKey(sonnet))
    expect(limitKey(contextWindow())).not.toBeNull()
  })

  it('returns null when two records cannot be proven shared', () => {
    expect(limitKey(quota({ provider: null }))).toBeNull()
    expect(limitKey(quota({ scope: { kind: 'account', id: null } }))).toBeNull()
    expect(limitKey(quota({ scope: { kind: 'project', id: null } }))).toBeNull()
    expect(limitKey(quota({ scope: { kind: 'session', id: null } }))).toBeNull()
    expect(limitKey(contextWindow({ model: null }))).toBeNull()
    expect(limitKey(contextWindow({ model: null, scope: { kind: 'model', id: null } }))).toBeNull()
  })

  it('allows a model scope identified only by its scope id', () => {
    const reading = quota({ model: null, scope: { kind: 'model', id: 'claude-opus-4-5' } })
    expect(limitKey(reading)).not.toBeNull()
  })

  it('distinguishes currencies on spend limits', () => {
    const usd: SpendLimitReading = {
      schemaVersion: 1,
      kind: 'spend',
      provider: 'openai',
      model: null,
      scope: account,
      limit: 50,
      spent: 0,
      currency: 'USD',
      window: 'month',
      resetAt
    }
    expect(limitKey({ ...usd, currency: 'EUR' })).not.toBe(limitKey(usd))
  })
})
