import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { emptyAnalyticsRollup, type AnalyticsGroup } from '../../../shared/usage/analytics'
import { usageActivityDays, UsageActivityChart } from './UsageActivityChart'

function sample(day: string, model: string, input: number, reasoning = 0): AnalyticsGroup {
  const totals = emptyAnalyticsRollup()
  totals.collectedObservations = 1
  totals.tokens = { input, output: 20, cache_read: 5, cache_write: 0, reasoning }
  return { groupBy: 'model_day', key: `${day}/${model}`, day, resolvedModel: model, totals,
    harness: null, activity: null, ticketId: null, ticketTitle: null, epicId: null, epicTitle: null, prNumber: null, prUrl: null }
}

test('daily chart groups model values by day without counting reasoning twice', () => {
  const groups = [sample('2026-02-02', 'B', 10, 9), sample('2026-02-01', 'A', 100), sample('2026-02-02', 'A', 50)]
  const days = usageActivityDays(groups)
  expect(days.map((day) => [day.day, day.total])).toEqual([['2026-02-01', 125], ['2026-02-02', 110]])
  expect(days[1].models.get('B')).toBe(35)
  expect(usageActivityDays([sample('2026-02-01', 'A', 1), sample('2026-02-03', 'A', 1)])[1]).toMatchObject({ day: '2026-02-02', total: 0 })
  const html = renderToStaticMarkup(createElement(UsageActivityChart, { groups }))
  expect(html).toContain('Daily usage by model')
  expect(html).toContain('2026-02-02 · B: 35 tokens')
  expect(html).toContain('View daily data')
})


test('renders every selected date even when there are no usage observations', () => {
  const bounds = { startDate: '2026-02-01', endDate: '2026-02-03', today: '2026-02-05' }
  expect(usageActivityDays([], bounds).map((day) => [day.day, day.total])).toEqual([
    ['2026-02-01', 0], ['2026-02-02', 0], ['2026-02-03', 0]
  ])
  const html = renderToStaticMarkup(createElement(UsageActivityChart, { groups: [], startDate: bounds.startDate, endDate: bounds.endDate }))
  expect(html).toContain('No collected usage')
  expect(html).toContain('2026-02-01')
  expect(html).toContain('2026-02-02')
  expect(html).toContain('2026-02-03')
})

test('defaults to the last 30 UTC days with no activity', () => {
  const days = usageActivityDays([], { startDate: null, endDate: null, today: '2026-02-05' })
  expect(days).toHaveLength(30)
  expect(days[0].day).toBe('2026-01-07')
  expect(days[29].day).toBe('2026-02-05')
})
