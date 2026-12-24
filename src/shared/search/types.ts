import type { TaskStatus } from '../board/types'

export interface SearchOptions {
  /** Scope to one board when set; null/undefined searches across all boards. */
  boardId?: number | null
  /** Include archived cards (`archived_at IS NOT NULL`). Default: false. */
  includeArchived?: boolean
  /** Max grouped ticket + epic results returned. Default: 25. */
  limit?: number
}

export interface SearchSubHit {
  kind: 'description' | 'session' | 'artifact'
  /** Excerpt with `\u0001` / `\u0002` highlight markers around matched substrings. */
  snippet: string
  /** Set when `kind === 'session'`. */
  runId?: number
  columnName?: string | null
  harness?: string
  /** Set when `kind === 'artifact'`. */
  artifactName?: string
  /** Highlighted artifact name when the query matched in `artifact.name`. */
  artifactNameSnippet?: string | null
}

export interface TaskSearchResult {
  kind: 'task'
  taskId: number
  taskNumber?: number | null
  boardId: number
  boardName: string
  columnId: number
  columnName: string
  epicTitle: string | null
  epicColor: string | null
  title: string
  /** Highlighted title when the query matched in the task's title. */
  titleSnippet: string | null
  status: TaskStatus
  prNumber: number | null
  archived: boolean
  /** Top sub-hits (up to 3) across description, sessions, and artifacts. */
  hits: SearchSubHit[]
  /** How many additional sub-hits matched beyond `hits.length`. */
  moreHits: number
}

export interface EpicSearchResult {
  kind: 'epic'
  epicId: number
  boardId: number
  boardName: string
  title: string
  titleSnippet: string | null
  color: string
  /** Highlighted description / draft excerpt when matched outside the title. */
  snippet: string | null
}

export type SearchResult = TaskSearchResult | EpicSearchResult
