import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import type { InboxItem } from '../../shared/types'
import { Inbox } from './Inbox'

const item = (o: Partial<InboxItem>): InboxItem => ({
  kind: 'task', id: 1, board_id: 1, board_name: 'alpha', title: 't', attention: 'done', column_name: 'Build', detail: null, ...o
})
const render = (items: InboxItem[]) => renderToStaticMarkup(createElement(Inbox, { items, act: async (p) => p, onOpen: () => {} }))

test('groups by what is needed, in order, with the matching actions', () => {
  const html = render([
    item({ id: 1, title: 'Shipped', attention: 'done' }),
    item({ id: 2, title: 'Broke', attention: 'failed', detail: 'tests failed' }),
    item({ id: 3, title: 'Asks', attention: 'question', detail: 'Which color?' }),
    item({ kind: 'epic', id: 4, title: 'Old epic question', attention: 'question', column_name: null, detail: null })
  ])
  const order = ['Waiting for your answer · 2', 'Failed · 1', 'Finished · 1'].map((h) => html.indexOf(h))
  expect(order.every((i, n) => i >= 0 && (n === 0 || i > order[n - 1]))).toBe(true)
  expect(html).toContain('Which color?')
  expect(html).toContain('tests failed')
  expect(html).toContain('alpha · Build')
  expect(html.match(/>Answer</g)).toHaveLength(1) // the epic question was lost with its session: Open only
  expect(html.match(/>Run again</g)).toHaveLength(1)
  expect(html.match(/>Dismiss</g)).toHaveLength(2) // questions can't be dismissed, only answered
  expect(html).toContain('>Epic<')
})

test('empty inbox says so', () => {
  expect(render([])).toContain('Nothing needs you right now.')
})

test('a Markdown detail is previewed as plain text', () => {
  const html = render([item({ attention: 'failed', detail: '## Review: PR #794\n\n**Blocking:** tests' })])
  expect(html).toContain('Review: PR #794\nBlocking: tests')
})
