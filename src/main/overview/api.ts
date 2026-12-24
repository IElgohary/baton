import type { OverviewResponse } from '../../shared/overview/types'
import type { Breakdowns } from '../epics'
import type { Check } from '../platform/ipc-checks'
import type { OverviewRepository } from './repository'

export interface OverviewApiDeps {
  db: Pick<OverviewRepository, 'overview'>
  /** Epic breakdown sessions live in memory; the overview reads them to spot live epics. */
  breakdowns: Pick<Breakdowns, 'get'>
}

/** The unified Overview: attention items, running/queued cards and active epics, plus every board's data. */
export function createOverviewApi(d: OverviewApiDeps) {
  return {
    listOverview: (): OverviewResponse => {
      // The DB assembles the cross-board candidates; the breakdown session lives in memory, so hand it the state
      // it needs to spot live epics, then merge an epic's question/error into its detail.
      const response = d.db.overview((epicId) => d.breakdowns.get(epicId))
      return {
        ...response,
        items: response.items.map((item) => item.kind !== 'epic' ? item : {
          ...item,
          detail: item.attention === 'question' ? item.breakdown.question
            : item.attention === 'failed' ? item.breakdown.error
              : item.detail
        })
      }
    }
  }
}

export type OverviewApi = ReturnType<typeof createOverviewApi>

export const overviewArgs: { [K in keyof OverviewApi]: Check[] } = {
  listOverview: []
}
