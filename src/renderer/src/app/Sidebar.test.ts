import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import type { Board, BoardSummary, Column, Task } from '../../../shared/board/types'
import type { Epic } from '../../../shared/epics/types'
import type { OverviewEpicItem, OverviewResponse, OverviewTaskItem } from '../../../shared/overview/types'
import { runningCount, Sidebar, type View } from './Sidebar'

const board = (id = 1, name = 'alpha'): Board => ({
  id,
  name,
  repo_path: `/${name}`,
  base_branch: 'main',
  finish_mode: 'merge', verification_required: 0, verification_checks: []
})

const column = (o: Partial<Column> = {}): Column => ({
  id: 1,
  board_id: 1,
  name: 'Build',
  position: 0,
  is_done: 0,
  finish_on_enter: 0,
  trigger: null, verify: null,
  ...o
})

const taskItem = (id: number, o: Partial<OverviewTaskItem> = {}): OverviewTaskItem => ({
  kind: 'task',
  id,
  board: board(),
  title: `task ${id}`,
  section: 'running',
  column: column(),
  attention: null,
  detail: null,
  live: false,
  status: 'idle',
  task: { id } as Task,
  runs: [],
  ...o
})

const epicItem = (id: number, o: Partial<OverviewEpicItem> = {}): OverviewEpicItem => ({
  kind: 'epic',
  id,
  board: board(),
  title: `epic ${id}`,
  section: 'active',
  column: null,
  attention: null,
  detail: null,
  live: false,
  status: 'in_progress',
  done: 0,
  total: 1,
  epic: { id } as Epic,
  breakdown: { running: false, events: [], error: null, question: null },
  ...o
})

const overview = (items: OverviewResponse['items'] = []): OverviewResponse => ({ items, boards: [] })

const boards: BoardSummary[] = [{ ...board(), attention: 0, questions: 0 }]

const render = (o: OverviewResponse) =>
  renderToStaticMarkup(
    createElement(Sidebar, {
      boards,
      boardId: null,
      view: 'overview' as View,
      overview: o,
      onSelect: () => {},
      onNewBoard: () => {}
    })
  )

test('labels the former Inbox slot Overview, above Boards, and never says Inbox', () => {
  const html = render(overview())
  expect(html).toContain('>Overview<')
  expect(html).not.toContain('>Inbox<')
  expect(html.indexOf('>Overview<')).toBeGreaterThan(-1)
  expect(html.indexOf('>Overview<')).toBeLessThan(html.indexOf('>Boards<'))
})

test('counts every attention item, including failed and done, for the attention badge', () => {
  const html = render(overview([
    taskItem(1, { section: 'needs', attention: 'question' }),
    taskItem(2, { section: 'failed', attention: 'failed' }),
    taskItem(3, { section: 'finished', attention: 'done' }),
    epicItem(4, { section: 'needs', attention: 'question' }),
    taskItem(5, { status: 'running' }) // no attention: not counted here
  ]))
  expect(html).toContain('data-attention-count="4"')
})

test('attention badge is amber when a question waits and neutral otherwise', () => {
  const waiting = render(overview([
    taskItem(1, { section: 'needs', attention: 'question' }),
    taskItem(2, { section: 'failed', attention: 'failed' })
  ]))
  expect(waiting).toContain('data-attention-count="2"')
  expect(waiting).toContain('bg-amber-500')

  const quiet = render(overview([
    taskItem(1, { section: 'failed', attention: 'failed' }),
    taskItem(2, { section: 'finished', attention: 'done' })
  ]))
  expect(quiet).toContain('data-attention-count="2"')
  expect(quiet).not.toContain('bg-amber-500')
  expect(quiet).toContain('bg-neutral-300')
})

test('the quiet play badge counts running/queued cards plus live-session epics exactly once', () => {
  const items: OverviewResponse['items'] = [
    taskItem(1, { status: 'running' }),
    taskItem(2, { status: 'queued' }),
    taskItem(3, { status: 'idle' }), // not counted
    taskItem(4, { section: 'needs', attention: 'question', status: 'running' }), // still running work
    epicItem(5, { live: true }),
    epicItem(6, { live: false }) // not counted
  ]
  const html = render(overview(items))
  expect(html).toContain('data-running-count="4"')
  expect(html).toContain('aria-label="4 running or queued cards or live sessions"')
  expect(runningCount(overview(items))).toBe(4)
})

test('the play badge is hidden when nothing is running or live', () => {
  const html = render(overview([
    taskItem(1, { status: 'idle' }),
    taskItem(2, { section: 'finished', attention: 'done' }),
    epicItem(3, { live: false })
  ]))
  expect(html).not.toContain('data-running-count')
  expect(html).not.toContain('running or queued')
})

test('both badges read the same Overview: a waiting, running card counts in each exactly once', () => {
  const items: OverviewResponse['items'] = [
    taskItem(1, { section: 'needs', attention: 'question', status: 'running', live: true }),
    taskItem(2, { status: 'queued' }),
    taskItem(3, { section: 'finished', attention: 'done' }),
    epicItem(4, { live: true })
  ]
  const o = overview(items)
  const html = render(o)
  expect(html).toContain('data-attention-count="2"') // the waiting card and the finished one
  expect(html).toContain('data-running-count="3"') // the asking card, the queued card and the live epic
  // Both numbers are derived from this one response, by the same item rules: no second source of truth.
  expect(items.filter((i) => i.attention !== null).length).toBe(2)
  expect(runningCount(o)).toBe(items.filter((i) => i.kind === 'task' ? i.status === 'running' || i.status === 'queued' : i.live).length)
})

test('a card listed only in Needs you still counts as running work, and never twice in the same badge', () => {
  const o = overview([
    taskItem(1, { section: 'needs', attention: 'question', status: 'queued', live: false }),
    taskItem(2, { section: 'needs', attention: 'failed', status: 'running', live: true })
  ])
  const html = render(o)
  expect(html).toContain('data-attention-count="2"')
  expect(html).toContain('data-running-count="2"')
  expect(runningCount(o)).toBe(2)
})
