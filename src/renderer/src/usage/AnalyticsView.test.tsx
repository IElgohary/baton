import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { AnalyticsView } from './AnalyticsView'
import { Sidebar } from '../app/Sidebar'
import { boardPath, boards, limitsSnapshot, result } from './analytics.fixtures'

describe('Analytics page shell', () => {
  it('renders the initial report without issuing a request during server rendering', () => {
    const html = renderToStaticMarkup(createElement(AnalyticsView, {
      boards,
      initialPath: boardPath,
      initialResult: result('board')
    }))
    expect(html).toContain('Analytics')
    expect(html).toContain('Token totals')
    expect(html).toContain('Fix login')
  })

  it('server-renders seeded limits without issuing a request', () => {
    const html = renderToStaticMarkup(createElement(AnalyticsView, {
      boards,
      initialPath: boardPath,
      initialResult: result('board'),
      initialLimits: limitsSnapshot
    }))
    expect(html).toContain('5-hour and weekly limits')
    expect(html).not.toContain('Provider limits')
    expect(html).toContain('Token totals')
  })

  it('adds Analytics to the sidebar and marks it active only on the analytics view', () => {
    const analytics = renderToStaticMarkup(createElement(Sidebar, {
      boards,
      boardId: 8,
      view: 'analytics',
      overview: { items: [], boards: [] },
      onSelect: () => {},
      onNewBoard: () => {}
    }))
    expect(analytics).toMatch(/<button class="nav-item" aria-current="page"[^>]*><span class="flex-1">Analytics<\/span><\/button>/)
    expect(analytics).not.toContain('Pull requests')

    const board = renderToStaticMarkup(createElement(Sidebar, {
      boards,
      boardId: 8,
      view: 'board',
      overview: { items: [], boards: [] },
      onSelect: () => {},
      onNewBoard: () => {}
    }))
    expect(board).toContain('Analytics')
    expect(board).not.toMatch(/<button class="nav-item" aria-current="page"[^>]*><span class="flex-1">Analytics<\/span>/)
  })
})
