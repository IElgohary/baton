import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import { CardUsageList } from './CardUsageList'
import { boardPath, boards, group } from './analytics.fixtures'

it('keeps the card list to five entries and exposes pagination for the rest', () => {
  const groups = Array.from({ length: 12 }, (_, index) => group({ groupBy: 'ticket', key: String(index + 1), ticketId: index + 1, ticketTitle: `Card ${index + 1}` }))
  const html = renderToStaticMarkup(createElement(CardUsageList, { groups, boards, path: boardPath, onNavigate: () => {} }))
  expect(html).toContain('Card 1')
  expect(html).toContain('Card 5')
  expect(html).not.toContain('Card 6')
  expect(html).toContain('Showing 1–5 of 12 cards')
  expect(html).toContain('Previous')
  expect(html).toContain('Next')
})
