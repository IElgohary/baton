import type { TaskStatus } from '../../shared/board/types'
import type { EpicSearchResult, SearchOptions, SearchResult, SearchSubHit, TaskSearchResult } from '../../shared/search/types'
import { MARK_START, formatFtsSnippet, highlightTerms, makeHighlightedExcerpt, parseSearchQuery, toFtsPhrase, toLikeContains } from '../../shared/search/text'
import type { Connection } from '../platform/db/connection'

export function createSearchRepository(conn: Connection) {
  const { all, get } = conn

  return {
    search(query: string, opts?: SearchOptions): SearchResult[] {
      const pq = parseSearchQuery(query)
      if (!pq.raw) return []

      const boardId = opts?.boardId ?? null
      const includeArchived = opts?.includeArchived ?? false
      const limit = Math.max(1, Math.min(100, opts?.limit ?? 25))

      type RawHit = {
        kind: 'task' | 'run' | 'artifact' | 'epic'
        boardId: number
        taskId: number | null
        epicId: number | null
        targetId: number
        title: string
        bm25: number
        titleMatched: boolean
        bodyMatched: boolean
        bodySnippet: string
      }

      const rawHits: RawHit[] = []

      if (pq.ftsTerms.length > 0) {
        const phrases = pq.ftsTerms.map(toFtsPhrase).join(' ')
        const matchExpr = pq.terms.length === 1 ? `{title body} : ${phrases}` : phrases
        const clauses = ['search_fts MATCH ?']
        const params: (string | number | null)[] = [matchExpr]
        if (boardId !== null) {
          clauses.push('CAST(board_id AS INTEGER) = ?')
          params.push(boardId)
        }
        for (const st of pq.shortTerms) {
          clauses.push("lower(title || ' ' || body || ' ' || ctx) LIKE ? ESCAPE '\\'")
          params.push(toLikeContains(st))
        }
        const rows = all<{
          rowid: number
          kind: RawHit['kind']
          board_id: number
          task_id: number | null
          epic_id: number | null
          target_id: number
          title: string
          bm25_score: number
          title_snip: string
          body_snip: string
        }>(
          `SELECT rowid, kind,
                  CAST(board_id AS INTEGER) AS board_id,
                  CAST(task_id AS INTEGER) AS task_id,
                  CAST(epic_id AS INTEGER) AS epic_id,
                  CAST(target_id AS INTEGER) AS target_id,
                  title,
                  bm25(search_fts, 5.0, 1.0, 0.2) AS bm25_score,
                  snippet(search_fts, 0, char(1), char(2), '…', 64) AS title_snip,
                  snippet(search_fts, 1, char(1), char(2), '…', 64) AS body_snip
           FROM search_fts
           WHERE ${clauses.join(' AND ')}
           ORDER BY bm25_score
           LIMIT 300`,
          ...params
        )

        const hasShort = pq.shortTerms.length > 0
        for (const r of rows) {
          const tHl = highlightTerms(r.title, pq.terms)
          let bodyMatched = r.body_snip.includes(MARK_START)
          let bodySnippet = bodyMatched ? formatFtsSnippet(r.body_snip, pq.terms, hasShort) : ''
          if (!bodyMatched && hasShort) {
            const full = get<{ body: string }>('SELECT body FROM search_fts WHERE rowid = ?', r.rowid)?.body ?? ''
            if (pq.shortTerms.some((st) => full.toLowerCase().includes(st.toLowerCase()))) {
              bodyMatched = true
              bodySnippet = makeHighlightedExcerpt(full, pq.terms)
            }
          }
          if (!tHl.matched && !bodyMatched) continue
          rawHits.push({
            kind: r.kind,
            boardId: r.board_id,
            taskId: r.task_id,
            epicId: r.epic_id,
            targetId: r.target_id,
            title: r.title,
            bm25: r.bm25_score,
            titleMatched: tHl.matched,
            bodyMatched,
            bodySnippet
          })
        }
      } else if (pq.shortTerms.length > 0) {
        const clauses: string[] = []
        const params: (string | number | null)[] = []
        if (boardId !== null) {
          clauses.push('CAST(board_id AS INTEGER) = ?')
          params.push(boardId)
        }
        for (const st of pq.shortTerms) {
          clauses.push("lower(title || ' ' || body || ' ' || ctx) LIKE ? ESCAPE '\\'")
          params.push(toLikeContains(st))
        }
        const rows = all<{
          kind: RawHit['kind']
          board_id: number
          task_id: number | null
          epic_id: number | null
          target_id: number
          title: string
          body: string
        }>(
          `SELECT kind,
                  CAST(board_id AS INTEGER) AS board_id,
                  CAST(task_id AS INTEGER) AS task_id,
                  CAST(epic_id AS INTEGER) AS epic_id,
                  CAST(target_id AS INTEGER) AS target_id,
                  title,
                  body
           FROM search_fts
           WHERE ${clauses.join(' AND ')}
           LIMIT 300`,
          ...params
        )
        for (const r of rows) {
          const tHl = highlightTerms(r.title, pq.terms)
          const lowerBody = r.body.toLowerCase()
          const bodyMatched = pq.terms.some((t) => lowerBody.includes(t.toLowerCase()))
          if (!tHl.matched && !bodyMatched) continue
          rawHits.push({
            kind: r.kind,
            boardId: r.board_id,
            taskId: r.task_id,
            epicId: r.epic_id,
            targetId: r.target_id,
            title: r.title,
            bm25: 0,
            titleMatched: tHl.matched,
            bodyMatched,
            bodySnippet: bodyMatched ? makeHighlightedExcerpt(r.body, pq.terms) : ''
          })
        }
      }

      const taskIds = new Set<number>()
      const epicIds = new Set<number>()
      const runIds = new Set<number>()
      for (const h of rawHits) {
        if (h.taskId !== null) taskIds.add(h.taskId)
        if (h.kind === 'run') runIds.add(h.targetId)
        if (h.kind === 'epic' && h.epicId !== null) epicIds.add(h.epicId)
      }

      if (pq.exactId !== null) {
        const tClauses = ['(t.id = ? OR t.number = ? OR t.pr_number = ?)']
        const tParams: (string | number | null)[] = [pq.exactId, pq.exactId, pq.exactId]
        if (boardId !== null) { tClauses.push('t.board_id = ?'); tParams.push(boardId) }
        if (!includeArchived) tClauses.push('t.archived_at IS NULL')
        for (const r of all<{ id: number }>(`SELECT t.id FROM tasks t WHERE ${tClauses.join(' AND ')}`, ...tParams)) {
          taskIds.add(r.id)
        }
        const eClauses = ['e.id = ?']
        const eParams: (string | number | null)[] = [pq.exactId]
        if (boardId !== null) { eClauses.push('e.board_id = ?'); eParams.push(boardId) }
        for (const r of all<{ id: number }>(`SELECT e.id FROM epics e WHERE ${eClauses.join(' AND ')}`, ...eParams)) {
          epicIds.add(r.id)
        }
      }

      type TaskMeta = {
        id: number
        number: number | null
        board_id: number
        board_name: string
        column_id: number
        column_name: string
        title: string
        description: string
        status: TaskStatus
        pr_number: number | null
        archived_at: string | null
        epic_title: string | null
        epic_color: string | null
      }
      const taskMap = new Map<number, TaskMeta>()
      if (taskIds.size > 0) {
        const ids = [...taskIds]
        const placeholders = ids.map(() => '?').join(',')
        const clauses = [`t.id IN (${placeholders})`]
        const params: (string | number | null)[] = [...ids]
        if (boardId !== null) { clauses.push('t.board_id = ?'); params.push(boardId) }
        if (!includeArchived) clauses.push('t.archived_at IS NULL')
        const rows = all<TaskMeta>(
          `SELECT t.id, t.number, t.board_id, b.name AS board_name, t.column_id, c.name AS column_name,
                  t.title, t.description, t.status, t.pr_number, t.archived_at,
                  e.title AS epic_title, e.color AS epic_color
           FROM tasks t
           JOIN boards b ON b.id = t.board_id
           JOIN columns c ON c.id = t.column_id
           LEFT JOIN epics e ON e.id = t.epic_id
           WHERE ${clauses.join(' AND ')}`,
          ...params
        )
        for (const r of rows) taskMap.set(r.id, r)
      }

      const runMeta = new Map<number, { harness: string; column_name: string | null }>()
      if (runIds.size > 0) {
        const ids = [...runIds]
        const placeholders = ids.map(() => '?').join(',')
        for (const r of all<{ id: number; harness: string; column_name: string | null }>(
          `SELECT r.id, r.harness, c.name AS column_name
           FROM runs r LEFT JOIN columns c ON c.id = r.column_id
           WHERE r.id IN (${placeholders})`,
          ...ids
        )) {
          runMeta.set(r.id, { harness: r.harness, column_name: r.column_name })
        }
      }

      type EpicMeta = {
        id: number
        board_id: number
        board_name: string
        title: string
        description: string
        color: string
      }
      const epicMap = new Map<number, EpicMeta>()
      if (epicIds.size > 0) {
        const ids = [...epicIds]
        const placeholders = ids.map(() => '?').join(',')
        const clauses = [`e.id IN (${placeholders})`]
        const params: (string | number | null)[] = [...ids]
        if (boardId !== null) { clauses.push('e.board_id = ?'); params.push(boardId) }
        for (const r of all<EpicMeta>(
          `SELECT e.id, e.board_id, b.name AS board_name, e.title, e.description, e.color
           FROM epics e JOIN boards b ON b.id = e.board_id
           WHERE ${clauses.join(' AND ')}`,
          ...params
        )) {
          epicMap.set(r.id, r)
        }
      }

      const bm25Boost = (bm25: number) => Math.min(35, Math.abs(bm25) * 1e6)

      type ScoredSubHit = { score: number; orderId: number; hit: SearchSubHit }
      const subHitsByTask = new Map<number, ScoredSubHit[]>()
      const epicHits = new Map<number, RawHit>()

      for (const h of rawHits) {
        if (h.kind === 'epic' && h.epicId !== null) {
          if (!epicHits.has(h.epicId)) epicHits.set(h.epicId, h)
          continue
        }
        if (h.taskId === null || !taskMap.has(h.taskId)) continue
        let list = subHitsByTask.get(h.taskId)
        if (!list) { list = []; subHitsByTask.set(h.taskId, list) }

        const boost = bm25Boost(h.bm25)
        if (h.kind === 'task') {
          if (h.bodyMatched && h.bodySnippet) {
            list.push({
              score: 300 + boost,
              orderId: h.targetId,
              hit: { kind: 'description', snippet: h.bodySnippet }
            })
          }
        } else if (h.kind === 'artifact') {
          const nameHl = highlightTerms(h.title, pq.terms)
          const nameScore = nameHl.matchedCount === pq.terms.length ? 285 : nameHl.matched ? 240 : 155
          list.push({
            score: nameScore + boost,
            orderId: h.targetId,
            hit: {
              kind: 'artifact',
              artifactName: h.title,
              artifactNameSnippet: nameHl.matched ? nameHl.text : null,
              snippet: h.bodySnippet
            }
          })
        } else if (h.kind === 'run') {
          const rm = runMeta.get(h.targetId)
          list.push({
            score: 150 + boost,
            orderId: h.targetId,
            hit: {
              kind: 'session',
              runId: h.targetId,
              columnName: rm?.column_name ?? null,
              harness: rm?.harness,
              snippet: h.bodySnippet
            }
          })
        }
      }

      type ScoredResult = { score: number; sortId: number; item: SearchResult }
      const results: ScoredResult[] = []
      const lowerRaw = pq.raw.toLowerCase()

      for (const [taskId, task] of taskMap) {
        const hlTerms = pq.exactId !== null ? [...new Set([...pq.terms, String(pq.exactId)])] : pq.terms
        const titleHl = highlightTerms(task.title, hlTerms)
        const allTermsInTitle = pq.terms.length > 0 && highlightTerms(task.title, pq.terms).matchedCount === pq.terms.length
        const subs = (subHitsByTask.get(taskId) ?? []).sort((a, b) => b.score - a.score || b.orderId - a.orderId)
        const bestSubScore = subs[0]?.score ?? 0
        const isExactId = pq.exactId !== null && (task.id === pq.exactId || task.number === pq.exactId || task.pr_number === pq.exactId)

        let groupScore = bestSubScore
        if (isExactId) {
          groupScore = 1000
        } else if (allTermsInTitle) {
          const lowerTitle = task.title.toLowerCase()
          const bonus = lowerTitle === lowerRaw ? 30 : lowerTitle.startsWith(lowerRaw) ? 15 : 0
          groupScore = Math.max(groupScore, 450 + bonus)
        } else if (titleHl.matched && bestSubScore > 0) {
          groupScore = Math.max(groupScore, 220 + (bestSubScore % 50))
        }

        const item: TaskSearchResult = {
          kind: 'task',
          taskId: task.id,
          taskNumber: task.number,
          boardId: task.board_id,
          boardName: task.board_name,
          columnId: task.column_id,
          columnName: task.column_name,
          epicTitle: task.epic_title,
          epicColor: task.epic_color,
          title: task.title,
          titleSnippet: titleHl.matched ? titleHl.text : null,
          status: task.status,
          prNumber: task.pr_number,
          archived: task.archived_at !== null,
          hits: subs.slice(0, 3).map((s) => s.hit),
          moreHits: Math.max(0, subs.length - 3)
        }
        results.push({ score: groupScore, sortId: task.id, item })
      }

      for (const [epicId, epic] of epicMap) {
        const hlTerms = pq.exactId !== null ? [...new Set([...pq.terms, String(pq.exactId)])] : pq.terms
        const titleHl = highlightTerms(epic.title, hlTerms)
        const allTermsInTitle = pq.terms.length > 0 && highlightTerms(epic.title, pq.terms).matchedCount === pq.terms.length
        const hit = epicHits.get(epicId)
        const isExactId = pq.exactId !== null && epic.id === pq.exactId
        const boost = hit ? bm25Boost(hit.bm25) : 0

        let score = 295 + boost
        if (isExactId) score = 995
        else if (allTermsInTitle) {
          const lowerTitle = epic.title.toLowerCase()
          const bonus = lowerTitle === lowerRaw ? 30 : lowerTitle.startsWith(lowerRaw) ? 15 : 0
          score = 445 + bonus
        }

        const item: EpicSearchResult = {
          kind: 'epic',
          epicId: epic.id,
          boardId: epic.board_id,
          boardName: epic.board_name,
          title: epic.title,
          titleSnippet: titleHl.matched ? titleHl.text : null,
          color: epic.color,
          snippet: hit?.bodyMatched && hit.bodySnippet ? hit.bodySnippet : null
        }
        results.push({ score, sortId: epic.id, item })
      }

      results.sort((a, b) => b.score - a.score || b.sortId - a.sortId)
      return results.slice(0, limit).map((r) => r.item)
    },


  }
}

export type SearchRepository = ReturnType<typeof createSearchRepository>
