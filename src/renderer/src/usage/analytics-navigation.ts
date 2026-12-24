import type { AnalyticsScope } from '../../../shared/usage/analytics'


/* ---------------------------------------------------------------------------------------------------------
 * Navigation
 *
 * The analytics page is a small drill-down: All projects -> board -> ticket -> chat. Keeping the path in a
 * pure reducer makes breadcrumb and back navigation deterministic and keeps filter state independent from it.
 * ------------------------------------------------------------------------------------------------------ */

export interface AnalyticsPath {
  scope: AnalyticsScope
  boardId: number | null
  ticketId: number | null
  /** The ticket title captured when drilling in; it may be absent for a deleted ticket. */
  ticketTitle: string | null
}

export const ALL_PROJECTS_PATH: AnalyticsPath = {
  scope: 'global',
  boardId: null,
  ticketId: null,
  ticketTitle: null
}

export type AnalyticsNavAction =
  | { type: 'selectBoard'; boardId: number | null }
  | { type: 'openTicket'; ticketId: number; boardId?: number | null; ticketTitle?: string | null }
  | { type: 'openChat'; ticketTitle?: string | null }
  | { type: 'goToScope'; scope: AnalyticsScope }
  | { type: 'back' }

export function analyticsNavReducer(state: AnalyticsPath, action: AnalyticsNavAction): AnalyticsPath {
  switch (action.type) {
    case 'selectBoard':
      return action.boardId === null
        ? ALL_PROJECTS_PATH
        : { scope: 'board', boardId: action.boardId, ticketId: null, ticketTitle: null }

    case 'openTicket': {
      const boardId = action.boardId ?? state.boardId
      if (boardId === null) return state
      return {
        scope: 'ticket',
        boardId,
        ticketId: action.ticketId,
        ticketTitle: action.ticketTitle ?? null
      }
    }

    case 'openChat':
      if (state.ticketId === null || state.boardId === null) return state
      return { ...state, scope: 'chat', ticketTitle: action.ticketTitle ?? state.ticketTitle }

    case 'goToScope':
      switch (action.scope) {
        case 'global':
          return ALL_PROJECTS_PATH
        case 'board':
          return state.boardId === null
            ? state
            : { scope: 'board', boardId: state.boardId, ticketId: null, ticketTitle: null }
        case 'ticket':
          return state.ticketId === null
            ? state
            : { ...state, scope: 'ticket' }
        case 'chat':
          return state.ticketId === null
            ? state
            : { ...state, scope: 'chat' }
      }

    case 'back':
      switch (state.scope) {
        case 'chat':
          return { ...state, scope: 'ticket' }
        case 'ticket':
          return { scope: 'board', boardId: state.boardId, ticketId: null, ticketTitle: null }
        case 'board':
          return ALL_PROJECTS_PATH
        case 'global':
          return state
      }
  }
}
