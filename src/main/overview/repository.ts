import type { Breakdown, Epic } from '../../shared/epics/types'
import type { OverviewEpicItem, OverviewItem, OverviewResponse, OverviewSection, OverviewTaskItem, InboxItem } from '../../shared/overview/types'
import type { Run } from '../../shared/execution/types'
import type { BoardData, Task } from '../../shared/board/types'
import type { TaskBlocker } from '../../shared/verification/types'
import { deriveEpicStatus } from '../../shared/epics/epicStatus'
import { blockerSummary } from '../../shared/verification/blockers'
import type { Connection } from '../platform/db/connection'

export function createOverviewRepository(conn: Connection, deps: { getBoard: (boardId: number) => BoardData; listRuns: (taskId: number) => Run[] }) {
  const { all } = conn
  /** Cards and epics wanting attention, across boards: questions, then failures, then the rest. */
  const inboxItems = () => all<InboxItem>(`SELECT * FROM (
      SELECT 'task' AS kind, t.id, t.board_id, b.name AS board_name, t.title, t.attention, c.name AS column_name, t.number,
        CASE t.attention
          WHEN 'question' THEN (SELECT r.question FROM runs r WHERE r.task_id = t.id AND r.question IS NOT NULL ORDER BY r.id DESC LIMIT 1)
          WHEN 'failed' THEN (SELECT r.summary FROM runs r WHERE r.task_id = t.id ORDER BY r.id DESC LIMIT 1)
        END AS detail, t.blocker_json
      FROM tasks t JOIN boards b ON b.id = t.board_id JOIN columns c ON c.id = t.column_id
      WHERE t.attention IS NOT NULL AND t.archived_at IS NULL
      UNION ALL
      SELECT 'epic', e.id, e.board_id, b.name, e.title, e.attention, NULL, NULL, NULL, NULL
      FROM epics e JOIN boards b ON b.id = e.board_id WHERE e.attention IS NOT NULL)
    ORDER BY CASE attention WHEN 'question' THEN 0 WHEN 'blocked' THEN 1 WHEN 'failed' THEN 2 ELSE 3 END, board_id, kind DESC, id DESC`)
    .map(({ blocker_json, ...item }: InboxItem & { blocker_json?: string | null }): InboxItem => {
      if (item.attention !== 'blocked' || !blocker_json) return item
      try { return { ...item, detail: blockerSummary(JSON.parse(blocker_json) as TaskBlocker) } } catch { return item }
    })

  /** A card's Overview row, with its column, attention detail and every session (metadata only). */
  const taskItem = (task: Task, data: BoardData): Omit<OverviewTaskItem, 'section'> => {
    const runs = deps.listRuns(task.id)
    // Same detail the inbox shows: the newest pending question, or the latest session's summary.
    const detail = task.attention === 'question'
      ? (runs.find((r) => r.question !== null)?.question ?? null)
      : task.attention === 'failed' ? (runs[0]?.summary ?? null) : null
    return {
      kind: 'task',
      id: task.id,
      board: data.board,
      title: task.title,
      column: data.columns.find((c) => c.id === task.column_id) ?? null,
      attention: task.attention,
      detail,
      live: task.status === 'running' || runs.some((r) => r.ended_at === null),
      status: task.status,
      task,
      runs
    }
  }

  /** Done/total from the board's tasks: archived work still counts, matching deriveEpicStatus. */
  const epicProgress = (epicId: number, data: BoardData) => {
    const doneColumnIds = new Set(data.columns.filter((c) => c.is_done === 1).map((c) => c.id))
    const tasks = data.tasks.filter((t) => t.epic_id === epicId)
    return { total: tasks.length, done: tasks.filter((t) => doneColumnIds.has(t.column_id)).length }
  }

  const NO_BREAKDOWN: Breakdown = { running: false, events: [], error: null, question: null }

  /** An epic's Overview row. Its status uses the same rules as the board (deriveEpicStatus). */
  const epicItem = (epic: Epic, data: BoardData, breakdownOf: (epicId: number) => Breakdown): Omit<OverviewEpicItem, 'section'> => {
    const breakdown = breakdownOf(epic.id)
    return {
      kind: 'epic',
      id: epic.id,
      board: data.board,
      title: epic.title,
      column: null,
      attention: epic.attention,
      detail: null, // an epic's detail lives in its in-memory session (merged by the API)
      live: breakdown.running || breakdown.question !== null,
      status: deriveEpicStatus(epic.id, data.columns, data.tasks),
      ...epicProgress(epic.id, data),
      epic,
      breakdown
    }
  }

  type OverviewCandidate = Omit<OverviewTaskItem, 'section'> | Omit<OverviewEpicItem, 'section'>

  const SECTION_ORDER: OverviewSection[] = ['needs', 'failed', 'finished', 'running', 'active']

  /** Attention wins over running/active; only the remaining running cards and live epics reach the fallbacks. */
  const sectionOf = (item: OverviewCandidate): OverviewSection => {
    if (item.attention === 'question' || item.attention === 'blocked') return 'needs'
    if (item.attention === 'failed') return 'failed'
    if (item.attention === 'done') return 'finished'
    return item.kind === 'task' ? 'running' : 'active'
  }

  const place = (item: OverviewCandidate): OverviewItem => {
    const section = sectionOf(item)
    return item.kind === 'task' ? { ...item, section } : { ...item, section }
  }

  return {
    /** Cards and epics wanting the user's attention, across boards: questions, then failures, then the rest. */
    inbox: () => inboxItems(),
    overview(epicBreakdown: (epicId: number) => Breakdown = () => NO_BREAKDOWN): OverviewResponse {
      const boards = all<{ id: number }>('SELECT id FROM boards ORDER BY id').map((r) => deps.getBoard(r.id))
      const byId = new Map(boards.map((b) => [b.board.id, b]))
      // Keyed by kind and id: an item is listed once, in the section its attention earns first.
      const candidates = new Map<string, OverviewCandidate>()
      const put = (item: OverviewCandidate) => {
        const key = `${item.kind}:${item.id}`
        if (!candidates.has(key)) candidates.set(key, item)
      }
      for (const row of inboxItems()) {
        const data = byId.get(row.board_id)
        if (!data) continue
        if (row.kind === 'task') {
          const task = data.tasks.find((t) => t.id === row.id)
          if (task) put({ ...taskItem(task, data), detail: row.detail })
        } else {
          const epic = data.epics.find((e) => e.id === row.id)
          if (epic) put(epicItem(epic, data, epicBreakdown))
        }
      }
      for (const data of boards) {
        for (const task of data.tasks) {
          if (task.status !== 'running' && task.status !== 'queued') continue
          if (task.attention !== null || task.archived_at !== null) continue // already listed (or archived)
          put(taskItem(task, data))
        }
        for (const epic of data.epics) {
          if (candidates.has(`epic:${epic.id}`)) continue // already listed with its attention section
          const item = epicItem(epic, data, epicBreakdown)
          if (item.status !== 'in_progress' && !item.live) continue
          put(item)
        }
      }
      const items = [...candidates.values()]
        .map(place)
        .sort((a, b) => SECTION_ORDER.indexOf(a.section) - SECTION_ORDER.indexOf(b.section)
          || a.board.id - b.board.id || a.id - b.id)
      return { items, boards }
    },
  }
}

export type OverviewRepository = ReturnType<typeof createOverviewRepository>
