import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { HarnessLimitsSnapshot, LimitsSnapshot, SharedLimitRecord } from '../../../shared/usage/limits'
import { LimitsSection } from './LimitsSection'
import { formatScope, formatUtc } from './limit-format'
import { limitsView, timeLimitRows } from './limit-rows'

const CHECKED_AT = '2026-02-01T09:30:00.000Z'
const RESET_AT = '2026-02-08T00:00:00.000Z'

const account = { kind: 'account' as const, id: 'acct-a' }
const otherAccount = { kind: 'account' as const, id: 'acct-b' }

function quota(overrides: Partial<SharedLimitRecord> = {}): SharedLimitRecord {
  return {
    schemaVersion: 1,
    kind: 'quota',
    provider: 'anthropic',
    model: null,
    scope: account,
    limit: 100,
    used: 25,
    unit: 'percent',
    window: 'week',
    resetAt: RESET_AT,
    status: 'available',
    checkedAt: CHECKED_AT,
    error: null,
    harnessIds: ['claude'],
    ...overrides
  } as SharedLimitRecord
}

function remaining(overrides: Partial<SharedLimitRecord> = {}): SharedLimitRecord {
  return {
    schemaVersion: 1,
    kind: 'remaining_allowance',
    provider: 'anthropic',
    model: null,
    scope: account,
    remaining: 70,
    unit: 'percent',
    window: 'week',
    resetAt: null,
    status: 'available',
    checkedAt: CHECKED_AT,
    error: null,
    harnessIds: ['claude'],
    ...overrides
  } as SharedLimitRecord
}

function reset(overrides: Partial<SharedLimitRecord> = {}): SharedLimitRecord {
  return {
    schemaVersion: 1,
    kind: 'reset',
    provider: 'anthropic',
    model: null,
    scope: account,
    window: 'week',
    resetAt: RESET_AT,
    status: 'available',
    checkedAt: CHECKED_AT,
    error: null,
    harnessIds: ['claude'],
    ...overrides
  } as SharedLimitRecord
}

function contextWindow(overrides: Partial<SharedLimitRecord> = {}): SharedLimitRecord {
  return {
    schemaVersion: 1,
    kind: 'context_window',
    provider: 'openrouter',
    model: 'openrouter/qwen3-coder',
    scope: { kind: 'model', id: 'openrouter/qwen3-coder' },
    maxTokens: 256_000,
    usedTokens: null,
    status: 'available',
    checkedAt: CHECKED_AT,
    error: null,
    harnessIds: ['pi'],
    ...overrides
  } as SharedLimitRecord
}

function harness(overrides: Partial<HarnessLimitsSnapshot> & Pick<HarnessLimitsSnapshot, 'harnessId'>): HarnessLimitsSnapshot {
  return { status: 'available', checkedAt: CHECKED_AT, error: null, records: [], unavailable: [], ...overrides }
}

function snapshot(limits: SharedLimitRecord[], harnesses: HarnessLimitsSnapshot[]): LimitsSnapshot {
  return { limits, harnesses }
}

function render(props: Parameters<typeof LimitsSection>[0]): string {
  const defaultHarnesses = [
    { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
    { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
    { id: 'antigravity', name: 'Antigravity', bin: 'agy', path: '/bin/agy', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
    { id: 'pi', name: 'pi', bin: 'pi', path: '/bin/pi', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false }
  ]
  return renderToStaticMarkup(createElement(LimitsSection, { harnesses: defaultHarnesses, ...props }))
}

describe('limit formatting', () => {
  it('identifies the provider and scope, and says when an id was not reported', () => {
    expect(formatScope({ kind: 'account', id: 'acct-a' })).toBe('Account acct-a')
    expect(formatScope({ kind: 'account', id: null })).toBe('Account (id not reported)')
    expect(formatScope({ kind: 'model', id: null }, 'claude-opus-4-5')).toBe('Model claude-opus-4-5')
    expect(formatUtc(CHECKED_AT)).toBe('2026-02-01 09:30 UTC')
  })
})

describe('grouping', () => {
  it('joins a quota, its remaining allowance and an unambiguous reset into one family', () => {
    const rows = timeLimitRows([quota(), remaining(), reset()])
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      window: 'week',
      resetAt: RESET_AT,
      limit: 100,
      used: 25,
      remaining: 70,
      remainingDerived: false,
      unit: 'percent',
      harnessIds: ['claude']
    })
    expect(rows[0].kinds).toEqual(['quota', 'remaining_allowance', 'reset'])
  })

  it('prefers reported remaining over a computed limit − used', () => {
    expect(timeLimitRows([quota(), remaining({ remaining: 0 })])[0]).toMatchObject({
      remaining: 0,
      remainingDerived: false
    })
  })

  it('derives remaining only when both limit and used were reported, keeping a reported zero', () => {
    expect(timeLimitRows([quota()])[0]).toMatchObject({ remaining: 75, remainingDerived: true })
    const unknown = timeLimitRows([quota({ limit: null, used: null })])[0]
    expect(unknown.remaining).toBeNull()
    expect(unknown.remainingDerived).toBe(false)
    expect(timeLimitRows([quota({ used: 100 })])[0]).toMatchObject({ remaining: 0, remainingDerived: true })
  })

  it('keeps different accounts, windows and units apart', () => {
    const rows = timeLimitRows([
      quota(),
      quota({ scope: otherAccount }),
      quota({ window: 'session' }),
      quota({ unit: 'tokens', limit: 1_000, used: 10 })
    ])
    expect(rows).toHaveLength(4)
  })

  it('keeps an ambiguous reset as its own row instead of guessing a family', () => {
    const rows = timeLimitRows([quota(), quota({ window: 'session' }), reset({ window: null })])
    // The reset names the provider and scope but not a window, so it matches two families: not attached.
    expect(rows).toHaveLength(3)
    expect(rows.filter((row) => row.kinds.includes('reset'))).toHaveLength(1)
    expect(rows[0].resetAt).toBe(RESET_AT) // the quota reported its own reset
  })

  it('separates context capacity from timed quotas', () => {
    const view = limitsView(snapshot([quota(), contextWindow()], [harness({ harnessId: 'claude' })]))
    expect(view.context).toHaveLength(1)
    expect(view.timed).toHaveLength(1)
    expect(view.context[0]).toMatchObject({ provider: 'openrouter', maxTokens: 256_000, usedTokens: null })
  })
})

describe('LimitsSection', () => {
  it('creates one card per harness with its 5-hour and weekly limits together', () => {
    const week = quota()
    const fiveHour = quota({ window: 'session', used: 10, resetAt: null })
    const html = render({
      snapshot: snapshot(
        [week, fiveHour, remaining(), reset()],
        [harness({ harnessId: 'claude', records: [week, fiveHour, remaining(), reset()] })]
      )
    })

    expect(html).toContain('Provider limits')
    expect(html).toContain('Harness limits')
    expect(html).toContain('Claude Code')
    expect(html).toContain('5-hour limit')
    expect(html).toContain('Weekly limit')
    expect(html).toContain('Anthropic · Account acct-a')
    expect(html).toContain('Limit 100%')
    expect(html).toContain('Used 25%')
    expect(html).toContain('Remaining 70% (reported)')
    expect(html).toContain('Resets 2026-02-08 00:00 UTC')
    expect(html).toContain('role="progressbar"')
    expect(html).toContain('aria-valuenow="25"')
    expect(html).toContain('Available')
    expect(html).toContain('Last checked 2026-02-01 09:30 UTC')
    expect(html.match(/data-harness="claude"/g)).toHaveLength(1)
  })

  it('keeps one card for every harness, including those without timed limits', () => {
    const html = render({
      snapshot: snapshot([contextWindow()], [
        harness({ harnessId: 'claude' }),
        harness({ harnessId: 'pi', records: [contextWindow()] })
      ])
    })

    expect(html).toContain('Claude Code')
    expect(html).toContain('pi')
    expect(html).not.toContain('openrouter/qwen3-coder')
    expect(html.match(/data-harness=/g)).toHaveLength(2)
    expect(html).toContain('Not reported')
  })

  it('keeps stale values visible with the stale warning and their last successful check', () => {
    const stale = quota({ status: 'stale', error: 'refresh failed: 429' })
    const html = render({
      snapshot: snapshot(
        [stale],
        [harness({
          harnessId: 'claude',
          status: 'stale',
          error: 'refresh failed: 429',
          records: [stale]
        })]
      )
    })

    expect(html).toContain('Stale')
    expect(html).toContain('showing the last successful values')
    expect(html).toContain('refresh failed: 429')
    expect(html).toContain('Limit 100%')
    expect(html).toContain('Remaining 75% (computed from limit − used)')
    expect(html).toContain('Last checked 2026-02-01 09:30 UTC')
  })

  it('shows unavailable harnesses with both limit sections and their reason', () => {
    const html = render({
      snapshot: snapshot([], [
        harness({
          harnessId: 'antigravity',
          status: 'unavailable',
          checkedAt: null,
          error: 'Antigravity CLI (agy) not found',
          unavailable: [{ kind: 'quota', reason: 'unauthenticated', detail: 'Not signed in' }]
        })
      ])
    })

    expect(html).toContain('Antigravity')
    expect(html).toContain('5-hour limit')
    expect(html).toContain('Weekly limit')
    expect(html).toContain('Unavailable')
    expect(html).toContain('Antigravity CLI (agy) not found')
    expect(html).toContain('Never checked')
    expect(html).toContain('Quota: unauthenticated — Not signed in')
  })

  it('never renders an unknown value as zero', () => {
    const unknown = quota({ limit: null, used: null, unit: null, window: null, resetAt: null })
    const html = render({
      snapshot: snapshot(
        [unknown, contextWindow({ maxTokens: null, usedTokens: null })],
        [harness({ harnessId: 'claude', records: [unknown] })]
      )
    })

    expect(html).toContain('No amounts reported.')
    expect(html).toContain('Reset time not reported')
    expect(html).not.toContain('Limit 0')
    expect(html).not.toContain('Used 0')
    expect(html).not.toContain('Remaining 0')
    expect(html).not.toContain('Maximum 0')
    expect(html).not.toContain('Resets')
  })

  it('keeps successful values visible next to a section-local refresh error', () => {
    const html = render({
      snapshot: snapshot([quota()], [
        harness({ harnessId: 'claude', records: [quota()] }),
        harness({ harnessId: 'codex', status: 'unavailable', checkedAt: null, error: 'Not signed in' })
      ]),
      error: 'refreshLimits failed',
      refreshing: true,
      onRefresh: () => {}
    })

    expect(html).toContain('Could not refresh limits: refreshLimits failed')
    expect(html).toContain('Limit 100%')
    expect(html).toContain('Not signed in')
    expect(html).toContain('Refreshing limits…')
  })

  it('renders a refresh affordance and a neutral empty state', () => {
    const html = render({ snapshot: null, loading: false, onRefresh: () => {} })
    expect(html).toContain('Refresh limits')
    expect(html).toContain('Limits have not been checked yet.')
    expect(html).not.toContain('Context capacity')
  })

  it('titles harness panels from the supplied harness list and updates on rename', () => {
    const harnesses = [
      { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
      { id: 'claude-1a2b3c4d', name: 'Work', bin: 'claude', path: '/bin/claude', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: true }
    ]
    const multiSnapshot: LimitsSnapshot = {
      ...snapshot,
      limits: [],
      harnesses: [
        { harnessId: 'claude', status: 'available', checkedAt: '2026-04-16T09:00:00.000Z', error: null, records: [], unavailable: [] },
        { harnessId: 'claude-1a2b3c4d', status: 'available', checkedAt: '2026-04-16T09:00:00.000Z', error: null, records: [], unavailable: [] }
      ]
    }

    const initial = render({ snapshot: multiSnapshot, harnesses })
    expect(initial).toContain('data-harness="claude"')
    expect(initial).toContain('data-harness="claude-1a2b3c4d"')
    expect(initial).toContain('>Claude Code<')
    expect(initial).toContain('>Work<')

    const renamed = render({
      snapshot: multiSnapshot,
      harnesses: harnesses.map((h) => (h.id === 'claude-1a2b3c4d' ? { ...h, name: 'Company' } : h))
    })
    expect(renamed).toContain('>Company<')
    expect(renamed).not.toContain('>Work<')
  })

  it('uses built-in harness names from the list and falls back to raw id when missing', () => {
    const harnesses = [
      { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
      { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
      { id: 'antigravity', name: 'Antigravity', bin: 'agy', path: '/bin/agy', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false },
      { id: 'pi', name: 'pi', bin: 'pi', path: '/bin/pi', version: '1.0.0', loggedIn: true, authDetail: '', models: [], added: false }
    ]
    const multiSnapshot: LimitsSnapshot = {
      ...snapshot,
      limits: [],
      harnesses: [
        ...harnesses.map((h) => ({ harnessId: h.id, status: 'available' as const, checkedAt: '2026-04-16T09:00:00.000Z', error: null, records: [], unavailable: [] })),
        { harnessId: 'claude-deadbeef', status: 'available', checkedAt: '2026-04-16T09:00:00.000Z', error: null, records: [], unavailable: [] }
      ]
    }

    const html = render({ snapshot: multiSnapshot, harnesses })
    expect(html).toContain('>Claude Code<')
    expect(html).toContain('>Codex<')
    expect(html).toContain('>Antigravity<')
    expect(html).toContain('>pi<')
    expect(html).toContain('>claude-deadbeef<')
  })
})
