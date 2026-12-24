import { boundedDetail, type LimitKind, type LimitUnavailable, type LimitUnavailableReason, type LimitWindow } from '../../shared/usage/limits'

/**
 * Small, provider-agnostic helpers shared by the limit adapters. Nothing here knows about a specific
 * harness's payload shape: the adapters do that mapping, this file only converts values that several
 * providers report differently (percentages, window durations, reset times) into the contract's vocabulary.
 */

/** A quota measured in `percent` always has this cap; the underlying absolute allowance stays unknown. */
export const PERCENT_CAP = 100

/** A "could not report this kind" entry, with provider text kept short and credential-free. */
export function unavailable(kind: LimitKind, reason: LimitUnavailableReason, detail?: string | null): LimitUnavailable {
  return { kind, reason, detail: boundedDetail(detail) }
}

/** Round a 0–1 fraction to a two-decimal percentage. `0` stays `0`; a missing fraction stays missing. */
export function percentFromFraction(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.round(value * 10_000) / 100
}

/** A non-negative finite number from a provider payload (some providers send numbers as strings). */
export function numberFrom(value: unknown): number | null {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null
}

/** Epoch seconds (Codex) → ISO-8601 UTC; anything unusable is `null`, never "now". */
export function isoFromEpochSeconds(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  const ms = value * 1000
  if (ms > 8.64e15) return null
  return new Date(ms).toISOString()
}

/** An ISO-8601 timestamp from a provider payload → normalized UTC; invalid values are `null`. */
export function isoFromTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : null
}

const DURATION_MINUTES: Record<string, number> = {
  minute: 1,
  hour: 60,
  day: 1440,
  week: 10080,
  month: 43200
}

/**
 * A provider window duration in minutes → the contract's window vocabulary. 300 minutes is the
 * five-hour "session" allowance both Claude Code and Codex expose; an unrecognized duration is `null`
 * rather than a guess.
 */
export function windowFromMinutes(minutes: unknown): LimitWindow | null {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return null
  for (const [window, size] of Object.entries(DURATION_MINUTES)) {
    if (size === minutes) return window as LimitWindow
  }
  return minutes === 300 ? 'session' : null
}

/** A provider's own window label (`weekly`, `5h`, `daily`, …) → the contract's window vocabulary. */
export function windowFromLabel(label: unknown): LimitWindow | null {
  if (typeof label !== 'string') return null
  const text = label.trim().toLowerCase()
  if (text === 'weekly' || text === 'week' || text === '7d') return 'week'
  if (text === '5h' || text === 'five_hour' || text === 'five-hour' || text === 'session') return 'session'
  if (text === 'daily' || text === 'day' || text === '24h') return 'day'
  if (text === 'hourly' || text === 'hour') return 'hour'
  if (text === 'monthly' || text === 'month') return 'month'
  if (text === 'minute') return 'minute'
  if (text === 'lifetime' || text === 'total') return 'lifetime'
  return null
}

/** A stable id fragment from a provider label ("Claude and GPT models" → "claude-and-gpt-models"). */
export function slug(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return text === '' ? null : text
}

/* ---------------------------------------------------------------------------------------------------------
 * Reset text
 * ------------------------------------------------------------------------------------------------------ */

const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11
}

const formatters = new Map<string, Intl.DateTimeFormat>()

function wallParts(ms: number, zone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  let format = formatters.get(zone)
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
    formatters.set(zone, format)
  }
  const parts: Record<string, number> = {}
  for (const part of format.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') parts[part.type] = Number(part.value)
  }
  return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute }
}

/** The UTC instant whose wall clock in `zone` is the given date and time (or local time when no zone). */
function zonedWallTime(year: number, month: number, day: number, hour: number, minute: number, zone: string | null): Date {
  if (zone === null) return new Date(year, month, day, hour, minute)
  const wanted = Date.UTC(year, month, day, hour, minute)
  try {
    let guess = wanted
    for (let attempt = 0; attempt < 3; attempt++) {
      const parts = wallParts(guess, zone)
      const actual = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
      if (actual === wanted) break
      guess += wanted - actual
    }
    return new Date(guess)
  } catch {
    // Unknown IANA zone: the CLI formatted in this machine's local time anyway.
    return new Date(year, month, day, hour, minute)
  }
}

function clockOf(text: string): { hour: number; minute: number } | null {
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i.exec(text.trim())
  if (!match) return null
  let hour = Number(match[1]) % 12
  if (match[3].toLowerCase() === 'pm') hour += 12
  const minute = match[2] ? Number(match[2]) : 0
  if (hour > 23 || minute > 59) return null
  return { hour, minute }
}

const RELATIVE = /^in\s+(.+)$/i
const RELATIVE_PART = /(\d+)\s*(minute|hour|day|week)s?/gi
const CALENDAR = /^([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:\s*,?\s*(?:at\s+)?(.+?))?(?:\s+\(([^()]+)\))?$/
const DAY_WORD = /^(today|tomorrow)(?:\s*,?\s*(?:at\s+)?(.+?))?(?:\s+\(([^()]+)\))?$/i

/**
 * Convert a provider's human reset text into an absolute ISO instant, or `null` when it cannot be read
 * unambiguously. Supports what the signed-in CLIs actually print: `Dec 12 at 10am (Africa/Cairo)`,
 * `in 2 hours`, `today at 5pm`, and plain ISO timestamps. A relative duration is resolved against
 * `now` (the moment the source was read); a calendar date keeps its wall-clock time in the zone the
 * provider named. A calendar date without a time is `null`: the day alone does not identify an instant.
 */
export function resetFromText(text: unknown, now: Date): string | null {
  if (typeof text !== 'string') return null
  const value = text.trim()
  if (value === '') return null

  const iso = isoFromTimestamp(value)
  if (iso !== null && /^\d{4}-\d{2}-\d{2}/.test(value)) return iso

  const relative = RELATIVE.exec(value)
  if (relative) {
    let minutes = 0
    let matched = false
    for (const part of relative[1].matchAll(RELATIVE_PART)) {
      minutes += Number(part[1]) * DURATION_MINUTES[part[2].toLowerCase()]
      matched = true
    }
    if (!matched) return null
    return new Date(now.getTime() + minutes * 60_000).toISOString()
  }

  const dayWord = DAY_WORD.exec(value)
  if (dayWord) {
    const clock = dayWord[2] ? clockOf(dayWord[2]) : null
    if (!clock) return null
    const zone = dayWord[3]?.trim() ?? null
    const base = new Date(now.getTime())
    if (zone !== null) {
      const parts = wallParts(base.getTime(), zone)
      const offset = dayWord[1].toLowerCase() === 'tomorrow' ? 1 : 0
      const date = new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offset))
      return zonedWallTime(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate(), clock.hour, clock.minute, zone).toISOString()
    }
    const local = new Date(base.getFullYear(), base.getMonth(), base.getDate() + (dayWord[1].toLowerCase() === 'tomorrow' ? 1 : 0), clock.hour, clock.minute)
    return local.toISOString()
  }

  const calendar = CALENDAR.exec(value)
  if (calendar) {
    const month = MONTHS[calendar[1].slice(0, 3).toLowerCase()]
    const day = Number(calendar[2])
    const clock = calendar[3] ? clockOf(calendar[3]) : null
    const zone = calendar[4]?.trim() ?? null
    if (month === undefined || !Number.isInteger(day) || day < 1 || day > 31 || !clock) return null
    // "resets Dec 12" means the next Dec 12: pick the first occurrence that is not already well past.
    for (const year of [now.getFullYear(), now.getFullYear() + 1]) {
      const candidate = zonedWallTime(year, month, day, clock.hour, clock.minute, zone)
      if (candidate.getTime() >= now.getTime() - 24 * 60 * 60_000) return candidate.toISOString()
    }
    return null
  }

  return null
}
