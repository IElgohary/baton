import type { SearchOptions } from '../../shared/search/types'
import type { Check } from '../platform/ipc-checks'
import { id, nullable, opt, patch, bool, queryStr } from '../platform/ipc-checks'
import type { SearchRepository } from './repository'

export interface SearchApiDeps {
  db: Pick<SearchRepository, 'search'>
}

/** Grouped search across cards, sessions, artifacts and epics. */
export function createSearchApi(d: SearchApiDeps) {
  return {
    listSearchResults: (query: string, opts?: SearchOptions) => d.db.search(query, opts)
  }
}

export type SearchApi = ReturnType<typeof createSearchApi>

export const searchArgs: { [K in keyof SearchApi]: Check[] } = {
  listSearchResults: [queryStr, opt(patch({ boardId: opt(nullable(id)), includeArchived: opt(bool), limit: opt(id) }))]
}
