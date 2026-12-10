import { expect, test } from 'vitest'
import { isoFromEpochSeconds, percentFromFraction, resetFromText, slug, windowFromLabel, windowFromMinutes } from './limits-util'

const now = new Date('2026-12-10T12:00:00.000Z')

test('reset text: a calendar date keeps its wall clock in the named zone and rolls to the next occurrence', () => {
  // 10:00 in Cairo (UTC+2 in December) is 08:00Z.
  expect(resetFromText('Dec 12 at 10am (Africa/Cairo)', now)).toBe('2026-12-12T08:00:00.000Z')
  expect(resetFromText('Dec 12 at 10:30pm (Africa/Cairo)', now)).toBe('2026-12-12T20:30:00.000Z')
  // Already past this year: the next occurrence, not a past instant.
  expect(resetFromText('Jan 3 at 9am (Africa/Cairo)', now)).toBe('2027-01-03T07:00:00.000Z')
})

test('reset text: relative durations resolve against the observation time, and unusable text is null', () => {
  expect(resetFromText('in 2 hours', now)).toBe('2026-12-10T14:00:00.000Z')
  expect(resetFromText('in 2 days, 14 hours', now)).toBe('2026-12-13T02:00:00.000Z')
  expect(resetFromText('2026-12-13T10:21:57Z', now)).toBe('2026-12-13T10:21:57.000Z')
  expect(resetFromText('Dec 12', now)).toBeNull() // a day alone does not identify an instant
  expect(resetFromText('soon', now)).toBeNull()
  expect(resetFromText('', now)).toBeNull()
  expect(resetFromText(undefined, now)).toBeNull()
})

test('reset text: an unknown zone falls back to local time instead of failing the reading', () => {
  const reset = resetFromText('Dec 12 at 10am (Not/AZone)', now)
  expect(reset).toBe(new Date(2026, 11, 12, 10, 0).toISOString())
})

test('window mapping: exact durations, the five-hour session, provider labels, unknown stays null', () => {
  expect(windowFromMinutes(60)).toBe('hour')
  expect(windowFromMinutes(1440)).toBe('day')
  expect(windowFromMinutes(10080)).toBe('week')
  expect(windowFromMinutes(300)).toBe('session')
  expect(windowFromMinutes(90)).toBeNull()
  expect(windowFromMinutes(undefined)).toBeNull()
  expect(windowFromLabel('weekly')).toBe('week')
  expect(windowFromLabel('5h')).toBe('session')
  expect(windowFromLabel('fortnight')).toBeNull()
})

test('value helpers: fractions become percentages, epoch seconds become ISO, labels become ids', () => {
  expect(percentFromFraction(0.9909102916717529)).toBe(99.09)
  expect(percentFromFraction(0)).toBe(0)
  expect(percentFromFraction(Number.NaN)).toBeNull()
  expect(percentFromFraction(undefined)).toBeNull()
  expect(isoFromEpochSeconds(1796936489)).toBe('2026-12-10T21:01:29.000Z')
  expect(isoFromEpochSeconds(0)).toBeNull()
  expect(isoFromEpochSeconds('1796936489')).toBeNull()
  expect(slug('Claude and GPT models')).toBe('claude-and-gpt-models')
  expect(slug('  ')).toBeNull()
})
