import type { LimitKind, LimitScope, LimitUnit, LimitWindow } from '../../../shared/usage/limits'

/* ---------------------------------------------------------------------------------------------------------
 * Formatting
 *
 * Everything is formatted explicitly (no locale-dependent output) so server-rendered markup is stable and
 * assertions stay readable. `null` always means "the provider did not report it" and is omitted, never shown
 * as an invented zero.
 * ------------------------------------------------------------------------------------------------------ */

const WINDOW_LABELS: Record<LimitWindow, string> = {
  minute: 'per minute',
  hour: 'per hour',
  day: 'daily',
  week: 'weekly',
  month: 'monthly',
  session: '5-hour / session',
  lifetime: 'lifetime'
}

const UNIT_LABELS: Record<Exclude<LimitUnit, 'percent'>, [string, string]> = {
  tokens: ['token', 'tokens'],
  requests: ['request', 'requests'],
  credits: ['credit', 'credits']
}

export const KIND_LABELS: Record<LimitKind, string> = {
  quota: 'Quota',
  remaining_allowance: 'Remaining allowance',
  reset: 'Reset',
  context_window: 'Context capacity',
  api_rate: 'API rate limit',
  spend: 'Spend'
}

const NUMBER = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 })

export function formatLimitNumber(value: number): string {
  return NUMBER.format(value)
}

/** A measured value with its unit, e.g. `1,000 tokens`, `25%`, `12.5 USD`. */
export function formatQuantity(value: number, unit: LimitUnit | null, currency: string | null = null): string {
  if (unit === 'percent') return `${formatLimitNumber(value)}%`
  if (unit !== null) {
    const [one, many] = UNIT_LABELS[unit]
    return `${formatLimitNumber(value)} ${value === 1 ? one : many}`
  }
  if (currency !== null) return `${formatLimitNumber(value)} ${currency}`
  return formatLimitNumber(value)
}

export function formatWindow(window: LimitWindow | null): string | null {
  return window === null ? null : WINDOW_LABELS[window]
}

/** An absolute instant in UTC: the renderer and tests must show the same text in every timezone. */
export function formatUtc(iso: string): string {
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return iso
  const d = new Date(time)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`
}

export function formatProvider(provider: string | null): string {
  if (provider === null) return 'Provider not reported'
  return provider.charAt(0).toUpperCase() + provider.slice(1)
}

/** `Account acct-a`, `Model claude-opus-4-5`, or an explicit "id not reported". */
export function formatScope(scope: LimitScope, model: string | null = null): string {
  const kind = scope.kind.charAt(0).toUpperCase() + scope.kind.slice(1)
  const id = scope.id ?? (scope.kind === 'model' ? model : null)
  return id === null ? `${kind} (id not reported)` : `${kind} ${id}`
}
