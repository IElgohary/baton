import { describe, expect, it } from 'vitest'
import { ALL_PROJECTS_PATH, analyticsNavReducer, type AnalyticsPath } from './analytics-navigation'
import { boardPath, ticketPath, chatPath } from './analytics.fixtures'

describe('analytics navigation', () => {
  it('drills from All projects to board, ticket and chat and back through each level', () => {
    let path = analyticsNavReducer(ALL_PROJECTS_PATH, { type: 'selectBoard', boardId: 8 })
    expect(path).toEqual(boardPath)

    path = analyticsNavReducer(path, { type: 'openTicket', ticketId: 12, ticketTitle: 'Fix login' })
    expect(path).toEqual(ticketPath)

    path = analyticsNavReducer(path, { type: 'openChat' })
    expect(path).toEqual(chatPath)

    path = analyticsNavReducer(path, { type: 'back' })
    expect(path).toEqual(ticketPath)
    path = analyticsNavReducer(path, { type: 'back' })
    expect(path).toEqual(boardPath)
    path = analyticsNavReducer(path, { type: 'back' })
    expect(path).toEqual(ALL_PROJECTS_PATH)
  })

  it('resets the drill path when the board changes and supports breadcrumb jumps', () => {
    const fromChat = analyticsNavReducer(chatPath, { type: 'selectBoard', boardId: 9 })
    expect(fromChat).toEqual({ scope: 'board', boardId: 9, ticketId: null, ticketTitle: null })

    expect(analyticsNavReducer(chatPath, { type: 'goToScope', scope: 'ticket' })).toEqual(ticketPath)
    expect(analyticsNavReducer(chatPath, { type: 'goToScope', scope: 'board' })).toEqual(boardPath)
    expect(analyticsNavReducer(ticketPath, { type: 'selectBoard', boardId: null })).toEqual(ALL_PROJECTS_PATH)
  })
})
