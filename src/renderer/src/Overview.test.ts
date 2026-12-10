import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test } from 'vitest'
import type {
  Board,
  Column,
  Epic,
  OverviewEpicItem,
  OverviewResponse,
  OverviewTaskItem,
  Run,
  Task
} from '../../shared/types'
import { Overview } from './Overview'

const board = (id = 1, name = 'alpha'): Board => ({
  id,
  name,
  repo_path: `/${name}`,
  base_branch: 'main',
  finish_mode: 'merge'
})

const column = (o: Partial<Column> = {}): Column => ({
  id: 1,
  board_id: 1,
  name: 'Build',
  position: 0,
  is_done: 0,
  finish_on_enter: 0,
  trigger: null,
  ...o
})

const task = (o: Partial<Task> & Pick<Task, 'id'>): Task => ({
  board_id: 1,
  epic_id: null,
  column_id: 1,
  position: 0,
  title: 'a card',
  description: '',
  branch: null,
  worktree_path: null,
  status: 'idle',
  artifacts: 0,
  blocked_by: [],
  blocked: false,
  resolved: false,
  auto_start: 0,
  merged_at: null,
  merge_base: null,
  pr_url: null,
  pr_number: null,
  published_at: null,
  finished_at: null,
  harness: null,
  model: null,
  finish_error: null,
  archived_at: null,
  attention: null,
  failure_bounces: 0,
  pr_comment_drafts: null,
  ...o
})

const run = (o: Partial<Run> & Pick<Run, 'id' | 'task_id'>): Run => ({
  column_id: 1,
  harness: 'h',
  model: '',
  session_id: null,
  started_at: '2026-01-01 00:00',
  ended_at: null,
  ok: null,
  summary: null,
  question: null,
  ...o
})

const epic = (o: Partial<Epic> & Pick<Epic, 'id'>): Epic => ({
  board_id: 1,
  title: 'an epic',
  description: '',
  color: '#6366f1',
  draft: null,
  attention: null,
  ...o
})

const taskItem = (t: Task, o: Partial<OverviewTaskItem> = {}): OverviewTaskItem => ({
  kind: 'task',
  id: t.id,
  board: board(t.board_id),
  title: t.title,
  section: 'running',
  column: column({ id: t.column_id }),
  attention: t.attention,
  detail: null,
  live: t.status === 'running',
  status: t.status,
  task: t,
  runs: [],
  ...o
})

const epicItem = (e: Epic, o: Partial<OverviewEpicItem> = {}): OverviewEpicItem => ({
  kind: 'epic',
  id: e.id,
  board: board(e.board_id),
  title: e.title,
  section: 'active',
  column: null,
  attention: e.attention,
  detail: null,
  live: false,
  status: 'in_progress',
  done: 0,
  total: 1,
  epic: e,
  breakdown: { running: false, events: [], error: null, question: null },
  ...o
})

const overview = (items: OverviewResponse['items'] = []): OverviewResponse => ({ items, boards: [] })

const render = (o: OverviewResponse) =>
  renderToStaticMarkup(
    createElement(Overview, { overview: o, harnesses: [], act: async (p) => p, onOpen: () => {} })
  )

const order = (html: string, headings: string[]) => {
  const indexes = headings.map((h) => html.indexOf(h))
  expect(indexes.every((i, n) => i >= 0 && (n === 0 || i > indexes[n - 1]))).toBe(true)
}

test('renders the sections in order, hiding empty ones, with each visible count', () => {
  const asking = task({ id: 1, title: 'Asks', attention: 'question' })
  const failed = task({ id: 2, title: 'Broke', attention: 'failed' })
  const done = task({ id: 3, title: 'Shipped', attention: 'done' })
  const running = task({ id: 4, title: 'Working', status: 'running' })
  const queued = task({ id: 5, title: 'Waiting', status: 'queued' })
  const active = epic({ id: 6, title: 'Active epic' })
  const html = render(overview([
    taskItem(asking, { section: 'needs', attention: 'question', detail: 'Which color?' }),
    taskItem(failed, { section: 'failed', attention: 'failed', detail: 'tests failed' }),
    taskItem(done, { section: 'finished', attention: 'done' }),
    taskItem(running),
    taskItem(queued, { status: 'queued', live: false }),
    epicItem(active)
  ]))
  expect(html).toContain('Overview')
  order(html, ['Needs you · 1', 'Running · 2', 'Active epics · 1', 'Failed · 1', 'Finished · 1'])
  expect(html).not.toContain('Needs you · 0')
  expect(html).not.toContain('Running · 0')
})

test('omits empty sections entirely', () => {
  const done = task({ id: 1, title: 'Shipped', attention: 'done' })
  const html = render(overview([taskItem(done, { section: 'finished', attention: 'done' })]))
  expect(html).toContain('Finished · 1')
  expect(html).not.toContain('Needs you')
  expect(html).not.toContain('Running')
  expect(html).not.toContain('Active epics')
  expect(html).not.toContain('Failed')
})

test('an all-empty overview shows the exact empty state', () => {
  expect(render(overview())).toContain('Nothing running and nothing needs you.')
})

test('attention items take priority: a running question is not repeated under Running', () => {
  const asking = task({ id: 1, title: 'Asks while running', status: 'running', attention: 'question' })
  const html = render(overview([
    taskItem(asking, { section: 'needs', attention: 'question', detail: 'Which color?' })
  ]))
  expect(html).toContain('Needs you · 1')
  expect(html).not.toContain('Running ·')
  expect(html.match(/Asks while running/g)).toHaveLength(1)
})

test('an epic with attention is not repeated under Active epics', () => {
  const asking = epic({ id: 1, title: 'Epic question', attention: 'question' })
  const live = epic({ id: 2, title: 'Live epic' })
  const html = render(overview([
    epicItem(asking, { section: 'needs', attention: 'question', detail: 'Which scope?', done: 1, total: 3 }),
    epicItem(live, { done: 2, total: 4, live: true })
  ]))
  expect(html).toContain('Needs you · 1')
  expect(html).toContain('Active epics · 1')
  expect(html.match(/Epic question/g)).toHaveLength(1)
  expect(html.match(/Live epic/g)).toHaveLength(1)
})

test('running rows show title, board, column and a Running or Queued pill, with Open, Stop and Steer', () => {
  const running = task({ id: 1, title: 'Running card', status: 'running' })
  const queued = task({ id: 2, title: 'Queued card', status: 'queued' })
  const html = render(overview([
    taskItem(running, { board: board(1, 'alpha'), column: column({ id: 1, name: 'Build' }) }),
    taskItem(queued, { board: board(2, 'beta'), column: column({ id: 2, name: 'Review' }), status: 'queued', live: false })
  ]))
  expect(html).toContain('Running card')
  expect(html).toContain('Queued card')
  expect(html).toContain('alpha · Build')
  expect(html).toContain('beta · Review')
  expect(html.match(/>Running</g)).toHaveLength(1)
  expect(html.match(/>Queued</g)).toHaveLength(1)
  expect(html.match(/>Open</g)).toHaveLength(2)
  expect(html.match(/>Stop</g)).toHaveLength(2)
  expect(html.match(/>Steer</g)).toHaveLength(2)
})

test('active epics show title, board and done/total, with Session running only when live', () => {
  const live = epic({ id: 1, title: 'Live epic' })
  const quiet = epic({ id: 2, title: 'Quiet epic' })
  const html = render(overview([
    epicItem(live, { board: board(1, 'alpha'), done: 3, total: 5, live: true }),
    epicItem(quiet, { board: board(2, 'beta'), done: 1, total: 2, live: false })
  ]))
  expect(html).toContain('Live epic')
  expect(html).toContain('Quiet epic')
  expect(html).toContain('alpha · 3/5')
  expect(html).toContain('beta · 1/2')
  expect(html.match(/>Session running</g)).toHaveLength(1)
  expect(html.match(/>Open</g)).toHaveLength(2)
  expect(html.match(/>Stop</g)).toHaveLength(1) // only the live session can be stopped
})

test('a non-live active epic has Open but no Stop', () => {
  const html = render(overview([epicItem(epic({ id: 1, title: 'Quiet epic' }))]))
  expect(html.match(/>Open</g)).toHaveLength(1)
  expect(html).not.toContain('>Stop</button>')
  expect(html).not.toContain('Session running')
})

test('card and epic questions get Answer when a question is known, and always Open', () => {
  const card = task({ id: 1, title: 'Card question', attention: 'question' })
  const epicWithDetail = epic({ id: 2, title: 'Epic question', attention: 'question' })
  const epicWithoutDetail = epic({ id: 3, title: 'Lost question', attention: 'question' })
  const html = render(overview([
    taskItem(card, { section: 'needs', attention: 'question', detail: 'Which color?' }),
    epicItem(epicWithDetail, { section: 'needs', attention: 'question', detail: 'Which scope?' }),
    epicItem(epicWithoutDetail, { section: 'needs', attention: 'question' })
  ]))
  expect(html).toContain('Which color?')
  expect(html).toContain('Which scope?')
  expect(html.match(/>Answer</g)).toHaveLength(2) // the lost epic question is Open only
  expect(html.match(/>Open</g)).toHaveLength(3)
  expect(html).not.toContain('>Dismiss</button>') // questions are answered, not dismissed
  expect(html).toContain('>Epic<')
})

test('a task detail falls back to the pending run question', () => {
  const card = task({ id: 1, title: 'Card question', attention: 'question' })
  const html = render(overview([
    taskItem(card, {
      section: 'needs',
      attention: 'question',
      runs: [run({ id: 10, task_id: 1, question: 'From the run?' })]
    })
  ]))
  expect(html).toContain('From the run?')
})

test('failed cards offer Run again, Open and Dismiss; failed epics offer Open and Dismiss', () => {
  const card = task({ id: 1, title: 'Failed card', attention: 'failed' })
  const epicFail = epic({ id: 2, title: 'Failed epic', attention: 'failed' })
  const html = render(overview([
    taskItem(card, { section: 'failed', attention: 'failed', detail: 'tests failed' }),
    epicItem(epicFail, { section: 'failed', attention: 'failed' })
  ]))
  expect(html).toContain('tests failed')
  expect(html.match(/>Run again</g)).toHaveLength(1)
  expect(html.match(/>Open</g)).toHaveLength(2)
  expect(html.match(/>Dismiss</g)).toHaveLength(2)
})

test('finished items offer Open and Dismiss', () => {
  const card = task({ id: 1, title: 'Finished card', attention: 'done' })
  const epicDone = epic({ id: 2, title: 'Finished epic', attention: 'done' })
  const html = render(overview([
    taskItem(card, { section: 'finished', attention: 'done' }),
    epicItem(epicDone, { section: 'finished', attention: 'done' })
  ]))
  expect(html.match(/>Open</g)).toHaveLength(2)
  expect(html.match(/>Dismiss</g)).toHaveLength(2)
  expect(html).not.toContain('>Run again</button>')
})

test('a Markdown detail is previewed as plain text', () => {
  const html = render(overview([
    taskItem(task({ id: 1, attention: 'failed' }), {
      section: 'failed',
      attention: 'failed',
      detail: '## Review: PR #794\n\n**Blocking:** tests'
    })
  ]))
  expect(html).toContain('Review: PR #794\nBlocking: tests')
})

test('running rows feed the inline Composer the task and its session history', () => {
  const running = task({ id: 1, title: 'Running card', status: 'running' })
  const html = render(overview([
    taskItem(running, {
      column: column({ trigger: { harness: 'fake', model: '', prompt: 'go', permission: 'read', onSuccess: null, onFailure: null } }),
      runs: [run({ id: 10, task_id: 1, session_id: 'sess-1' })]
    })
  ]))
  // The Composer is expanded by the Steer action, not rendered with the row.
  expect(html).toContain('>Steer</button>')
  expect(html).not.toContain('aria-label="Message"')
})
