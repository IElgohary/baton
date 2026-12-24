import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import { emptyAnalyticsRollup } from '../../../shared/usage/analytics'
import { UsageAtGlance } from './UsageAtGlance'

test('shows token counts and clearly separates actual and estimated costs', () => {
  const rollup = emptyAnalyticsRollup()
  rollup.collectedObservations = 1
  rollup.tokens.input = 10
  rollup.tokenCoverage.input.observations = 1
  rollup.verifiedCharges = [{ currency: 'USD', amount: 1 }]
  rollup.reportedCharges = [{ currency: 'USD', amount: 1.1 }]
  rollup.estimates = [{ currency: 'USD', amount: 2 }]
  const html = renderToStaticMarkup(createElement(UsageAtGlance, { rollup }))
  expect(html).toContain('Input <b>10</b>')
  expect(html).toContain('Output <b>Not reported</b>')
  expect(html).toContain('Verified API cost')
  expect(html).toContain('Agent-reported cost')
  expect(html).toContain('Subscription API estimate')
  expect(html).toContain('should not be added together')
})
