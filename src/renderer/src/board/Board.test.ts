import { triggerSummary } from './trigger-summary'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, test, vi } from 'vitest'
import { createDb } from '../../../main/app/db'
import type { BoardData, BoardWorktree, Task } from '../../../shared/board/types'
import type { Epic } from '../../../shared/epics/types'
import type { TaskVerification, VerificationCheck } from '../../../shared/verification/types'
import { Board, loadCollapsed, MOUSE_SENSOR_OPTIONS, TOUCH_SENSOR_OPTIONS } from './Board'
import { BoardHeader } from './BoardHeader'
import { BoardSettings } from './BoardSettings'
import { CardView } from './CardView'
import { columnDisplayOrder, moveLocal, visibleTasks, type Meta } from './board-view'
import { WorktreeRows } from './BoardWorktrees'
import {
  addVerificationCheck, moveVerificationCheck, newVerificationCheck, removeVerificationCheck, updateVerificationCheck,
  verificationConfigError, verificationDraft, verificationSavePayload
} from '../verification/script-config'
import { VerificationColumnIndicator } from '../verification/VerificationColumnIndicator'
import { ColumnDialog, columnDialogPatch, triggerFromRunners } from './ColumnDialog'
import { EpicDialog } from '../epics/EpicDialog'
import { TaskDialog } from './TaskDialog'

test('moveLocal reorders exactly like the main process (no flicker when the refetch lands)', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const [a, b] = db.getBoard(board).columns
  for (const t of ['1', '2', '3']) db.createTask(board, a.id, t)
  for (const t of ['4', '5']) db.createTask(board, b.id, t)
  const ids = db.getBoard(board).tasks.map((t) => t.id)
  const pos = (tasks: { id: number; column_id: number; position: number }[]) =>
    tasks.map(({ id, column_id, position }) => ({ id, column_id, position })).sort((x, y) => x.id - y.id)

  // [task, column, index]: down and up within a column, to another column (middle, end), back to the top
  for (const [i, col, index] of [[0, a.id, 2], [2, a.id, 0], [1, b.id, 1], [4, a.id, 9], [3, a.id, 0]] as const) {
    const local = moveLocal(db.getBoard(board).tasks, ids[i], col, index)
    db.moveTask(ids[i], col, index)
    expect(pos(local)).toEqual(pos(db.getBoard(board).tasks))
  }
})

test('moveLocal skips archived cards like the main process does', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const done = cols.find((c) => c.is_done)!
  for (const t of ['old1', 'old2']) db.createTask(board, done.id, t)
  db.archiveDone(done.id)
  for (const t of ['x', 'y', 'z']) db.createTask(board, cols[0].id, t)
  const ids = db.getBoard(board).tasks.filter((t) => !t.archived_at).map((t) => t.id)
  const pos = (tasks: { id: number; column_id: number; position: number; archived_at: string | null }[]) =>
    tasks.map(({ id, column_id, position, archived_at }) => ({ id, column_id, position, archived: !!archived_at })).sort((p, q) => p.id - q.id)
  for (const [i, index] of [[0, 0], [1, 0], [2, 1]] as const) {
    const local = moveLocal(db.getBoard(board).tasks, ids[i], done.id, index)
    db.moveTask(ids[i], done.id, index)
    expect(pos(local)).toEqual(pos(db.getBoard(board).tasks))
  }
})

test('the header only summarizes the board settings; finishing has no mode to pick', () => {
  const data: BoardData = {
    board: { id: 1, name: 'Test Board', repo_path: '/repo/path', base_branch: 'main', verification_required: 0, verification_checks: [] },
    columns: [], tasks: [], epics: [], workflows: []
  }
  const act = vi.fn().mockResolvedValue([])
  const html = renderToStaticMarkup(createElement(BoardSettings, { data, act, onClose: () => {} }))
  expect(html).toContain('title="Branch tasks start from"')
  expect(html).not.toContain('When a card is finished')
  expect(html).toContain('Delete board')

  const header = renderToStaticMarkup(createElement(BoardHeader, { data, act }))
  expect(header).toContain('<code>main</code>')
  expect(header).not.toContain('<select')
  expect(header).not.toContain('Delete board')
})

test('the board settings has a Worktrees view next to the board settings', () => {
  const data: BoardData = {
    board: {
      id: 1,
      name: 'Test Board',
      repo_path: '/repo/path',
      base_branch: 'main',
      verification_required: 0,
      verification_checks: []
    },
    columns: [], tasks: [], epics: [], workflows: []
  }
  const html = renderToStaticMarkup(createElement(BoardSettings, { data, act: vi.fn().mockResolvedValue([]), onClose: () => {} }))
  expect(html).toContain('>Board</button>')
  expect(html).toContain('>Worktrees</button>')
})

test('every worktree is listed with its card or epic, and can be removed', () => {
  const list: BoardWorktree[] = [
    { path: '/wt/12', taskId: 12, title: 'Ship it' },
    { path: '/wt/epic-3', epicId: 3, title: 'An epic' },
    { path: '/wt/orphan' },
    { path: '/wt/session', session: true }
  ]
  const html = renderToStaticMarkup(createElement(WorktreeRows, { list, onRemove: () => {} }))
  expect(html).toContain('#12 Ship it')
  expect(html).toContain('Epic: An epic')
  expect(html).toContain('Not used by any card')
  expect(html).toContain('Session in progress')
  expect(html).toContain('/wt/epic-3')
  // A session's checkout is in use: it cannot be removed.
  expect(html.match(/>Remove</g)).toHaveLength(3)
})

test('CardView renders finish status badges appropriately', () => {
  const baseTask: Task = {
    id: 1,
    board_id: 1,
    number: 12,
    epic_id: null,
    column_id: 1,
    position: 0,
    title: 'Task title',
    description: '',
    branch: 'feat/test',
    worktree_path: null,
    status: 'idle',
    artifacts: 0,
    blocked_by: [],
    blocked: false,
    resolved: false,
    auto_start: 0,
    merge_base: null,
    pr_url: null,
    pr_number: null,
    finished_at: null,
    finish_error: null,
    archived_at: null,
    attention: null,
    failure_bounces: 0,
    blocker: null,
    harness: null,
    model: null,
    pr_comment_drafts: null
  }
  const meta: Meta = new Map()

  // No badges rendered initially; the card number is its own neutral pill in the status line
  const noBadgesHtml = renderToStaticMarkup(createElement(CardView, { task: baseTask, meta }))
  for (const label of ['PR', 'Finished']) expect(noBadgesHtml).not.toContain(label)
  expect(noBadgesHtml).toContain('#12')
  expect(noBadgesHtml).toContain('Task title')
  const named = renderToStaticMarkup(createElement(CardView, { task: baseTask, meta: new Map([[1, { boardName: 'alpha' }]]) }))
  expect(named).toContain('#12')
  expect(named).toContain('title="alpha #12"')

  // Each badge rendered when field is set
  const prHtml = renderToStaticMarkup(createElement(CardView, { task: { ...baseTask, pr_url: 'https://github.com/pr/1' }, meta }))
  expect(prHtml).toContain('PR')

  const finishedHtml = renderToStaticMarkup(createElement(CardView, { task: { ...baseTask, finished_at: '2026-01-01' }, meta }))
  expect(finishedHtml).toContain('Finished')

  // A card is its title and one status line: the epic is a colored edge, not a pill; no description preview
  const epic = { id: 5, board_id: 1, title: 'Search', description: '', color: '#ff0000', draft: null, attention: null } as unknown as Epic
  const card = renderToStaticMarkup(createElement(CardView, { task: { ...baseTask, description: 'long text', status: 'running' }, meta: new Map([[1, { epic }]]) }))
  expect(card).toContain('border-left-color:#ff0000')
  expect(card).toContain('title="Epic: Search"')
  expect(card).not.toContain('long text')
  expect(card).toContain('Running')

  // "Done" next to "Finished" says nothing new: a finished card shows only where its work went
  const finishedDone = renderToStaticMarkup(createElement(CardView, { task: { ...baseTask, status: 'succeeded', finished_at: 't' }, meta }))
  expect(finishedDone).toContain('Finished')
  expect(finishedDone).not.toContain('>Done<')
})

test('loadCollapsed tolerates missing or malformed storage', () => {
  const store = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
  expect(loadCollapsed()).toEqual([])
  store.set('collapsedColumns', '[3,"x",4]')
  expect(loadCollapsed()).toEqual([3, 4])
  store.set('collapsedColumns', 'not json')
  expect(loadCollapsed()).toEqual([])
  vi.unstubAllGlobals()
})

test('visibleTasks filters by derived epic status under All tasks, keeps unassigned tasks, and keeps selected epic stable', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const todo = cols[0]
  const done = cols.find((c) => c.is_done)!

  const eCreated = db.createEpic(board, 'Created Epic', 'desc', '#6366f1')
  const eReady = db.createEpic(board, 'Ready Epic', 'desc', '#6366f1')
  const eInProg = db.createEpic(board, 'InProg Epic', 'desc', '#6366f1')
  const eDone = db.createEpic(board, 'Done Epic', 'desc', '#6366f1')

  const tUnassigned = db.createTask(board, todo.id, 'Unassigned')
  const tReady = db.createTask(board, todo.id, 'Ready task', '')
  db.updateTask(tReady, { epic_id: eReady })
  const tInProg = db.createTask(board, cols[1].id, 'InProg task', '')
  db.updateTask(tInProg, { epic_id: eInProg })
  const tDoneActive = db.createTask(board, done.id, 'Done active', '')
  db.updateTask(tDoneActive, { epic_id: eDone })
  const tDoneArchived = db.createTask(board, done.id, 'Done archived', '')
  db.updateTask(tDoneArchived, { epic_id: eDone })
  db.archiveDone(done.id)
  // Restore tDoneActive so it's active in done column while tDoneArchived stays archived
  db.moveTask(tDoneActive, done.id, 0)

  const data = db.getBoard(board)

  // With only 'ready' enabled under All tasks: unassigned + ready epic task are visible; in_progress and done (active & archived) are hidden
  const onlyReady = visibleTasks(data, null, ['ready']).map((t) => t.id)
  expect(onlyReady).toContain(tUnassigned)
  expect(onlyReady).toContain(tReady)
  expect(onlyReady).not.toContain(tInProg)
  expect(onlyReady).not.toContain(tDoneActive)
  expect(onlyReady).not.toContain(tDoneArchived)

  // With 'done' enabled: both active and archived done epic tasks are visible
  const onlyDone = visibleTasks(data, null, ['done']).map((t) => t.id)
  expect(onlyDone).toContain(tUnassigned)
  expect(onlyDone).toContain(tDoneActive)
  expect(onlyDone).toContain(tDoneArchived)
  expect(onlyDone).not.toContain(tReady)

  // With all statuses disabled: unassigned tasks still remain visible
  expect(visibleTasks(data, null, []).map((t) => t.id)).toEqual([tUnassigned])

  // Selected-epic stability: when eDone is selected, all its tasks (active & archived) stay visible even if 'done' is disabled
  const selectedDone = visibleTasks(data, eDone, []).map((t) => t.id)
  expect(selectedDone).toEqual(expect.arrayContaining([tDoneActive, tDoneArchived]))
  expect(selectedDone).toHaveLength(2)

  // Unused created epic has no tasks
  expect(eCreated).toBeGreaterThan(0)
})

test('TaskDialog remains unfiltered and lists all epics and tasks on the board', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const todo = db.getBoard(board).columns[0]
  const done = db.getBoard(board).columns.find((c) => c.is_done)!

  const eReady = db.createEpic(board, 'Ready Epic', '', '#6366f1')
  const eDone = db.createEpic(board, 'Done Epic', '', '#6366f1')
  const t1 = db.createTask(board, todo.id, 'Task One', '')
  db.updateTask(t1, { epic_id: eReady })
  const t2 = db.createTask(board, done.id, 'Task Two', '')
  db.updateTask(t2, { epic_id: eDone })

  const data = db.getBoard(board)
  const task = data.tasks.find((t) => t.id === t1)!
  const html = renderToStaticMarkup(
    createElement(TaskDialog, {
      task,
      board: data.board,
      epics: data.epics,
      tasks: data.tasks,
      columns: data.columns,
      act: vi.fn().mockResolvedValue([]),
      onClose: () => {}
    })
  )

  expect(html).toContain('Ready Epic')
  expect(html).toContain('Done Epic')
  expect(html).toContain('Task Two')
})

test('moveLocal matches db.moveTask without position collisions when some epic cards in the column are hidden', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const todo = db.getBoard(board).columns[0]
  const eHidden = db.createEpic(board, 'Hidden Epic', '', '#6366f1')
  const eVisible = db.createEpic(board, 'Visible Epic', '', '#6366f1')

  const tHidden1 = db.createTask(board, todo.id, 'Hidden 1', '')
  db.updateTask(tHidden1, { epic_id: eHidden })
  const tVis1 = db.createTask(board, todo.id, 'Visible 1', '')
  db.updateTask(tVis1, { epic_id: eVisible })
  const tHidden2 = db.createTask(board, todo.id, 'Hidden 2', '')
  db.updateTask(tHidden2, { epic_id: eHidden })
  const tVis2 = db.createTask(board, todo.id, 'Visible 2', '')
  db.updateTask(tVis2, { epic_id: eVisible })

  // Move tVis2 to the full-column index of tVis1 (index 1)
  const before = db.getBoard(board).tasks
  const local = moveLocal(before, tVis2, todo.id, 1)
  db.moveTask(tVis2, todo.id, 1)

  const pos = (tasks: Task[]) =>
    tasks.map(({ id, column_id, position }) => ({ id, column_id, position })).sort((a, b) => a.id - b.id)

  expect(pos(local)).toEqual(pos(db.getBoard(board).tasks))
  // All positions in the column are unique 0..3
  const positions = db.getBoard(board).tasks.map((t) => t.position).sort((a, b) => a - b)
  expect(positions).toEqual([0, 1, 2, 3])
  expect(tHidden1).toBeGreaterThan(0)
  expect(tHidden2).toBeGreaterThan(0)
})

test('cards are marked, so pressing one switches the side panel instead of closing it', () => {
  const task = { id: 1, title: 't', status: 'idle', attention: null } as unknown as Task
  expect(renderToStaticMarkup(createElement(CardView, { task, meta: new Map() }))).toContain('data-card="true"')
})

const verificationBoard = (patch: Partial<BoardData['board']> = {}): BoardData => ({
  board: {
    id: 1,
    name: 'Test Board',
    repo_path: '/repo/path',
    base_branch: 'main',
    verification_required: 0,
    verification_checks: [],
    ...patch
  },
  columns: [],
  tasks: [],
  epics: [],
  workflows: []
})

const rendererCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: { CI: '1' },
  required: true, preflight: false, timeoutSeconds: 60, ...patch
})

test('BoardSettings explains inactive verification and keeps existing-board behavior unchanged', () => {
  const data = verificationBoard()
  const html = renderToStaticMarkup(createElement(BoardSettings, { data, act: vi.fn().mockResolvedValue([]), onClose: () => {} }))
  expect(html).toContain('Require verification for this board')
  expect(html).toContain('Existing boards keep their current behavior until verification is configured')
  expect(html).toContain('agents, artifacts, and transcripts can never add or change trusted verification commands')
  expect(html).toContain('Trusted verification commands')
  expect(html).toContain('No trusted verification commands configured yet')
  expect(html).toContain('+ Add check')
  expect(html).toContain('Save verification')

  const header = renderToStaticMarkup(createElement(BoardHeader, { data, act: vi.fn().mockResolvedValue([]) }))
  expect(header).not.toContain('data-verification-gate')
  expect(header).not.toContain('Verification required')
})

test('BoardSettings renders every trusted-check field and BoardHeader shows the active gate', () => {
  const data = verificationBoard({ verification_required: 1, verification_checks: [rendererCheck()] })
  const html = renderToStaticMarkup(createElement(BoardSettings, { data, act: vi.fn().mockResolvedValue([]), onClose: () => {} }))
  expect(html).toContain('data-verification-check="unit"')
  expect(html).toContain('Check 1: Unit tests')
  expect(html).toContain('>Name</span>')
  expect(html).toContain('>Command</span>')
  expect(html).toContain('Arguments (one per line)')
  expect(html).toContain('Working directory')
  expect(html).toContain('Environment overrides')
  expect(html).toContain('>Required</')
  expect(html).toContain('>Move up</button>')
  expect(html).toContain('>Move down</button>')
  expect(html).toContain('>Remove check</button>')
  expect(html).toContain('+ Add env override')
  expect(html).toContain('value="Unit tests"')
  expect(html).toContain('value="npm"')
  expect(html).toContain('value="src"')
  expect(html).toContain('value="60"')

  const header = renderToStaticMarkup(createElement(BoardHeader, { data, act: vi.fn().mockResolvedValue([]) }))
  expect(header).toContain('data-verification-gate="true"')
  expect(header).toContain('Verification required: 1 trusted check')
  expect(header).toContain('<code>main</code>')
  expect(header).not.toContain('<select')
})

test('BoardSettings exposes a preflight option distinct from required and preserves it in the save payload', () => {
  const preflight = rendererCheck({ id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], preflight: true, required: true })
  const data = verificationBoard({ verification_required: 1, verification_checks: [preflight] })
  const html = renderToStaticMarkup(createElement(BoardSettings, { data, act: vi.fn().mockResolvedValue([]), onClose: () => {} }))
  expect(html).toContain('Preflight')
  expect(html).toContain('Environment gate')
  expect(html).toContain('data-verification-check="docker"')
  expect(html).not.toContain('>Required</') // preflight is an environment gate, not a correctness assertion

  const payload = verificationSavePayload(verificationDraft(data.board))
  expect(payload.config?.verification_checks[0]).toMatchObject({
    id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], preflight: true, required: true
  })
  expect(newVerificationCheck([])).toMatchObject({ preflight: false })
})

test('verification editor helpers add, edit, reorder and remove checks without changing ids', () => {
  let checks = addVerificationCheck([])
  expect(checks).toHaveLength(1)
  const id = checks[0].id
  expect(checks[0]).toMatchObject({ id: 'check-1', name: '', cmd: '', args: [], cwd: '', env: {}, required: true, timeoutSeconds: 60 })

  checks = updateVerificationCheck(checks, id, { name: 'Build', cmd: 'npm', args: ['run', 'build'], cwd: 'app', env: { CI: '1' } })
  expect(checks[0]).toMatchObject({ id, name: 'Build', cmd: 'npm', args: ['run', 'build'], cwd: 'app', env: { CI: '1' } })

  checks = addVerificationCheck(checks)
  const second = checks[1]
  checks = updateVerificationCheck(checks, second.id, { name: 'Types' })
  expect(checks.map((c) => c.id)).toEqual([id, second.id])
  checks = moveVerificationCheck(checks, second.id, -1)
  expect(checks.map((c) => c.name)).toEqual(['Types', 'Build'])
  checks = moveVerificationCheck(checks, second.id, 1)
  expect(checks.map((c) => c.name)).toEqual(['Build', 'Types'])
  checks = removeVerificationCheck(checks, id)
  expect(checks.map((c) => c.name)).toEqual(['Types'])
})

test('verification payload preserves argument arrays, relative cwd, env and bounded timeouts; invalid drafts are not saved', () => {
  const checks = [
    rendererCheck({ id: 'unit', name: ' Unit tests ', args: ['test', '--run'], env: { CI: '1', NODE_ENV: 'test' } }),
    rendererCheck({ id: 'types', name: 'Types', cmd: 'npm', args: ['run', 'typecheck'], cwd: '', env: {}, required: false, timeoutSeconds: 3600 })
  ]
  const payload = verificationSavePayload(verificationDraft(verificationBoard({ verification_required: 1, verification_checks: checks }).board))
  expect(payload.error).toBeUndefined()
  expect(payload.config).toEqual({ verification_required: 1, verification_checks: checks })

  expect(verificationConfigError({ verification_required: 1, verification_checks: [rendererCheck({ name: '' })] })).toMatch(/needs a name/)
  expect(verificationConfigError({ verification_required: 1, verification_checks: [rendererCheck({ cwd: '../outside' })] })).toMatch(/relative path/)
  expect(verificationConfigError({ verification_required: 1, verification_checks: [rendererCheck({ cwd: '/tmp' })] })).toMatch(/relative path/)
  expect(verificationConfigError({ verification_required: 1, verification_checks: [rendererCheck({ env: { GIT_DIR: '/tmp/git' } })] })).toMatch(/may not override GIT_DIR/)
  expect(verificationConfigError({ verification_required: 1, verification_checks: [rendererCheck({ timeoutSeconds: 0 })] })).toMatch(/timeout/)
  expect(verificationConfigError({ verification_required: 1, verification_checks: [rendererCheck(), rendererCheck()] })).toMatch(/Duplicate/)
  const invalid = verificationSavePayload({ verification_required: 1, verification_checks: [rendererCheck({ timeoutSeconds: 0 })] })
  expect(invalid.config).toBeUndefined()
  expect(invalid.error).toMatch(/timeout/)
})


test('verification columns get a distinct header indicator, including in the collapsed strip', () => {
  const full = renderToStaticMarkup(createElement(VerificationColumnIndicator))
  const compact = renderToStaticMarkup(createElement(VerificationColumnIndicator, { compact: true }))
  for (const html of [full, compact]) {
    expect(html).toContain('data-verification-column="true"')
    expect(html).toContain('✓')
    expect(html).not.toContain('⚡')
  }
  expect(full).toContain('verify')
})

test('ColumnDialog exposes verification mode and its save patch keeps agent and verification mutually exclusive', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const done = cols.find((c) => c.is_done)!
  const verifyColumn = { ...cols[2], name: 'Verify', trigger: null, verify: { onSuccess: done.id, onFailure: null } }
  const html = renderToStaticMarkup(createElement(ColumnDialog, {
    column: verifyColumn, columns: cols, harnesses: [], act: vi.fn(), onClose: () => {}
  }))
  expect(html).toContain('Run verification checks')
  expect(html).toContain('data-verification-column-config')

  const trigger = { harness: 'h', model: '', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null }
  const base = { name: 'Verify', isDone: false, finish: true, trigger, verify: { onSuccess: done.id, onFailure: null } }
  // Verification wins even if both flags accidentally arrive: one execution mode, never a trigger plus verify.
  expect(columnDialogPatch({ ...base, agentEnabled: true, verifyEnabled: true })).toEqual({
    name: 'Verify', is_done: 0, finish_on_enter: 0, trigger: null, verify: { onSuccess: done.id, onFailure: null }
  })
  expect(columnDialogPatch({ ...base, agentEnabled: true, verifyEnabled: false })).toEqual({
    name: 'Verify', is_done: 0, finish_on_enter: 0, trigger, verify: null
  })
  expect(columnDialogPatch({ ...base, agentEnabled: false, verifyEnabled: false })).toEqual({
    name: 'Verify', is_done: 0, finish_on_enter: 1, trigger: null, verify: null
  })
})

test('ColumnDialog opens a canonical script column and selects only non-preflight board scripts', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const scripts = [
    rendererCheck({ id: 'lint', name: 'Lint', args: ['run', 'lint'] }),
    rendererCheck({ id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], preflight: true })
  ]
  db.setScriptConfig(board, { scripts_required: 1, scripts })
  const cols = db.getBoard(board).columns
  const done = cols.find((c) => c.is_done)!
  const column = { ...cols[2], trigger: null, script: { scriptIds: ['lint'], onSuccess: done.id, onFailure: null }, verify: null }
  const html = renderToStaticMarkup(createElement(ColumnDialog, {
    column, columns: cols, harnesses: [], scripts: db.getBoard(board).board.scripts, act: vi.fn(), onClose: () => {}
  }))
  expect(html).toContain('data-script-column-config')
  expect(html).toContain('data-script-option="lint"')
  expect(html).not.toContain('data-script-option="docker"') // preflights are environment gates, not column work
  expect(html).toContain('Running 1 selected script.')
  expect(html).toContain('On success')
  expect(html).toContain('On failure')
})

test('ColumnDialog edits an ordered read-only runner list and canonicalizes one runner to the old shape', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const base = { harness: 'h', model: '', prompt: 'first', permission: 'read' as const, onSuccess: null, onFailure: null }
  const runners = [
    { harness: 'h', model: 'logic', prompt: 'review logic' },
    { harness: 'h', model: 'security', prompt: 'review security' }
  ]
  const html = renderToStaticMarkup(createElement(ColumnDialog, {
    column: { ...cols[1], trigger: { ...base, runners } }, columns: cols, harnesses: [], act: vi.fn(), onClose: () => {}
  }))
  expect(html).toContain('data-runner-list')
  expect(html.match(/data-runner-index=/g)).toHaveLength(2)
  expect(html).toContain('Runner 1')
  expect(html).toContain('Runner 2')
  expect(html).toContain('+ Add runner')
  expect(html).toContain('Remove')

  expect(triggerFromRunners(base, [runners[0]])).toEqual({ ...base, harness: 'h', model: 'logic', prompt: 'review logic' })
  expect(triggerFromRunners(base, [runners[0]])).not.toHaveProperty('runners')
  expect(triggerFromRunners(base, runners)).toMatchObject({ harness: 'h', model: 'logic', prompt: 'review logic', runners })
})

test('triggerFromRunners carries the first runner\'s effort and clears a stale top-level one', () => {
  const base = { harness: 'h', model: '', prompt: 'p', permission: 'read' as const, onSuccess: null, onFailure: null, effort: 'max' }
  const first = { harness: 'h', model: 'logic', prompt: 'review logic', effort: 'low' }
  const second = { harness: 'h', model: 'x', prompt: 'review x' }
  expect(triggerFromRunners(base, [first])).toMatchObject({ harness: 'h', effort: 'low' })
  expect(triggerFromRunners(base, [first, second])).toMatchObject({ harness: 'h', effort: 'low', runners: [first, second] })
  const stale = triggerFromRunners(base, [second, first])
  expect(stale).not.toHaveProperty('effort')
  expect(stale.runners?.[1]).toEqual(first)
  expect(triggerFromRunners(base, [second])).not.toHaveProperty('effort')
})

test('triggerFromRunners carries the first runner\'s temperature and clears a stale top-level one', () => {
  const base = { harness: 'h', model: '', prompt: 'p', permission: 'read' as const, onSuccess: null, onFailure: null, temperature: 0 }
  const a = { harness: 'h', model: 'a', prompt: 'a', temperature: 0 }
  const b = { harness: 'h', model: 'b', prompt: 'b', temperature: 0.7 }
  const c = { harness: 'h', model: 'c', prompt: 'c' }
  expect(triggerFromRunners(base, [b])).toHaveProperty('temperature', 0.7)
  expect(triggerFromRunners(base, [c])).not.toHaveProperty('temperature')
  expect(triggerFromRunners({ ...base, temperature: 0.7 }, [a])).toHaveProperty('temperature', 0)
})

test('ColumnDialog blocks adding runners in a full-auto column', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const trigger = {
    harness: 'h', model: '', prompt: 'go', permission: 'full' as const, onSuccess: null, onFailure: null,
    runners: [{ harness: 'h', model: '', prompt: 'one' }, { harness: 'h', model: '', prompt: 'two' }]
  }
  const html = renderToStaticMarkup(createElement(ColumnDialog, {
    column: { ...cols[2], trigger }, columns: cols, harnesses: [], act: vi.fn(), onClose: () => {}
  }))
  expect(html).toContain('Full-auto columns run one agent.')
  expect(html).toContain('Full-auto columns can only run one agent.') // an invalid persisted draft is shown immediately
  expect(html).toMatch(/disabled=""[^>]*>\+ Add runner/)
})

const cardTask: Task = {
  id: 7, board_id: 1, number: 7, epic_id: null, column_id: 1, position: 0, title: 'Verification card', description: '',
  branch: 'baton/7-verification', worktree_path: null, status: 'idle', artifacts: 0, blocked_by: [],
  blocked: false, resolved: false, auto_start: 0, merge_base: null, pr_url: null, pr_number: null,
  finished_at: null, finish_error: null, archived_at: null, attention: null,
  harness: null, model: null, failure_bounces: 0, blocker: null, pr_comment_drafts: null, attachment_count: 0
}

const cardCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '', env: {}, required: true, timeoutSeconds: 60, ...patch
})

const cardSnapshot = (patch: Partial<TaskVerification> = {}): TaskVerification => ({
  taskId: 7, boardId: 1, currentSha: 'sha-a', isDirty: false,
  checks: [{
    check: cardCheck(), run: {
      id: 1, board_id: 1, task_id: 10, check_id: 'unit', commit_sha: 'sha-a', cmd: 'npm', args: ['test'], cwd: '/wt/7',
      worktree_dirty: 0, outcome: 'passed', exit_code: 0, started_at: 't', ended_at: 't', output_ref: 'verify-1'
    },
    outcome: 'passed', stale: false, override: null, override_applies: false
  }],
  override: null, override_applies: false, ...patch
})

test('CardView shows the required-check outcome, stale and override badges independently', () => {
  const meta: Meta = new Map()
  const passed = renderToStaticMarkup(createElement(CardView, { task: cardTask, meta, verification: cardSnapshot() }))
  expect(passed).toContain('data-card-verification="passed"')
  expect(passed).toContain('>Passed<')
  expect(passed).not.toContain('>Stale<')
  expect(passed).not.toContain('>Overridden<')

  for (const outcome of ['failed', 'environment_blocked', 'not_run'] as const) {
    const html = renderToStaticMarkup(createElement(CardView, {
      task: cardTask,
      meta,
      verification: cardSnapshot({
        checks: [{
          check: cardCheck(), outcome, stale: false, override: null, override_applies: false,
          run: outcome === 'not_run' ? null : {
            id: 1, board_id: 1, task_id: 10, check_id: 'unit', commit_sha: 'sha-a', cmd: 'npm', args: ['test'], cwd: '/wt/7',
            worktree_dirty: 0, outcome, exit_code: outcome === 'failed' ? 1 : null, started_at: 't', ended_at: 't', output_ref: 'verify-1'
          }
        }]
      })
    }))
    expect(html).toContain(`data-card-verification="${outcome}"`)
  }

  const stale = renderToStaticMarkup(createElement(CardView, {
    task: cardTask,
    meta,
    verification: cardSnapshot({
      currentSha: 'sha-b',
      checks: [{ ...cardSnapshot().checks[0], stale: true }]
    })
  }))
  expect(stale).toContain('>Passed<')
  expect(stale).toContain('>Stale<')

  const override = {
    id: 4, task_id: 7, actor: 'Islam', reason: 'reviewed', commit_sha: 'sha-a',
    created_at: 't', invalidated_at: null
  }
  const overridden = renderToStaticMarkup(createElement(CardView, {
    task: cardTask,
    meta,
    verification: cardSnapshot({
      checks: [{ ...cardSnapshot().checks[0], outcome: 'failed' }],
      override,
      override_applies: true
    })
  }))
  expect(overridden).toContain('>Failed<')
  expect(overridden).toContain('>Overridden<')
  expect(overridden).toContain('bg-violet-100')
  expect(overridden).not.toContain('>Passed<')
})

test('CardView is unchanged when the board has no verification or no snapshot is passed', () => {
  const meta: Meta = new Map()
  const without = renderToStaticMarkup(createElement(CardView, { task: cardTask, meta }))
  expect(without).not.toContain('data-card-verification')
  expect(without).not.toContain('>Passed<')

  const noChecks = renderToStaticMarkup(createElement(CardView, { task: cardTask, meta, verification: cardSnapshot({ checks: [] }) }))
  expect(noChecks).not.toContain('data-card-verification')

  // Existing badges still render alongside verification.
  const withFinish = renderToStaticMarkup(createElement(CardView, {
    task: { ...cardTask, finished_at: 't' }, meta, verification: cardSnapshot()
  }))
  expect(withFinish).toContain('Finished')
  expect(withFinish).toContain('>Passed<')
})

test('a blocked card shows the failing check, evidence, suggested action and Resume', () => {
  const blocker = {
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked' as const, commit_sha: 'abcdef1234567890',
    exit_code: 7, verification_run_id: 3, output_ref: 'verify-3', evidence: 'connection refused: service is stopped',
    suggested_action: 'Start Docker, then Resume.', detected_at: '2024-01-01T00:00:00Z', occurrence_count: 2, notified: true
  }
  const html = renderToStaticMarkup(createElement(CardView, {
    task: { ...cardTask, status: 'blocked', attention: 'blocked', blocker },
    meta: new Map(),
    act: async (p) => p
  }))
  expect(html).toContain('Environment blocked')
  expect(html).toContain('Docker')
  expect(html).toContain('environment_blocked (exit 7)')
  expect(html).toContain('abcdef123456')
  expect(html).toContain('connection refused: service is stopped')
  expect(html).toContain('Suggested: Start Docker, then Resume.')
  expect(html).toContain('>Resume<')
  expect(html).toContain('data-card-blocker="docker"')
})

test('board settings expose a display-only suggested action for preflight checks', () => {
  const data: BoardData = {
    board: {
      id: 1, name: 'B', repo_path: '/r', base_branch: 'main', verification_required: 1,
      verification_checks: [{ id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], cwd: '', env: {}, required: true, preflight: true, suggestedAction: 'Start Docker.', timeoutSeconds: 60 }]
    },
    columns: [], tasks: [], epics: []
  }
  const html = renderToStaticMarkup(createElement(BoardSettings, { data, act: vi.fn().mockResolvedValue([]), onClose: () => {} }))
  expect(html).toContain('Suggested user action')
  expect(html).toContain('Start Docker.')
  expect(html).toContain('Display-only: Baton never runs or repairs anything from this text.')
})

// --- workflows (lanes) ---

test('lane display order keeps shared Backlog and Done and hides other lanes when filtered', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const cols = db.getBoard(board).columns
  const quick = db.createWorkflow(board, 'Quick fix', 'Quick Build')
  const verify = db.addColumn(board, 'Quick Verify', quick.id)
  const data = db.getBoard(board)
  const workflows = data.workflows!
  const backlog = cols.find((c) => c.shared_role === 'backlog')!
  const done = cols.find((c) => c.shared_role === 'done')!

  const filtered = columnDisplayOrder(data.columns, workflows, quick.id).map((c) => c.name)
  expect(filtered).toEqual(['Backlog', 'Quick Build', 'Quick Verify', 'Done'])
  expect(filtered).not.toContain('Plan')
  expect(filtered).not.toContain('Review')
  const all = columnDisplayOrder(data.columns, workflows, null).map((c) => c.name)
  expect(all.slice(0, 1)).toEqual(['Backlog'])
  expect(all.slice(-1)).toEqual(['Done'])
  expect(all).toContain('Quick Build')
  expect(all).toContain('Quick Verify')
  expect(new Set(all).size).toBe(all.length)
  const single = createDb(':memory:')
  const singleBoard = single.createBoard('single', '/r', 'main', 'h')
  const singleData = single.getBoard(singleBoard)
  expect(columnDisplayOrder(singleData.columns, singleData.workflows!, null).map((c) => c.id)).toEqual(singleData.columns.map((c) => c.id))
  void verify
})

test('the board header shows lane filters only once a second workflow exists', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  db.createWorkflow(board, 'Quick fix', 'Quick Build')
  const data = db.getBoard(board)
  const html = renderToStaticMarkup(createElement(BoardHeader, { data, act: vi.fn().mockResolvedValue([]) }))
  expect(html).toContain('data-workflow-filters')
  expect(html).toContain('All lanes')
  expect(html).toContain('Default')
  expect(html).toContain('Quick fix')
  expect(html).toContain('+ Add workflow')

  const single = createDb(':memory:')
  const one = single.createBoard('b', '/r', 'main', 'h')
  const singleHtml = renderToStaticMarkup(createElement(BoardHeader, { data: single.getBoard(one), act: vi.fn().mockResolvedValue([]) }))
  expect(singleHtml).not.toContain('data-workflow-filters')
})

test('cards show a workflow badge only when the board passes a workflow name', () => {
  const task = { id: 1, title: 't', status: 'idle', attention: null } as unknown as Task
  expect(renderToStaticMarkup(createElement(CardView, { task, meta: new Map() }))).not.toContain('data-card-workflow')
  const html = renderToStaticMarkup(createElement(CardView, { task, meta: new Map(), workflowName: 'Quick fix' }))
  expect(html).toContain('data-card-workflow="Quick fix"')
  expect(html).toContain('Quick fix')
})

test('EpicDialog offers a workflow selector for multi-workflow boards and defaults to the default lane', () => {
  const db = createDb(':memory:')
  const board = db.createBoard('b', '/r', 'main', 'h')
  const quick = db.createWorkflow(board, 'Quick fix', 'Quick Build')
  const epic = { id: db.createEpic(board, 'Epic', 'd', '#000000'), board_id: board, title: 'Epic', description: 'd', color: '#000000', draft: [{ title: 'one', description: '', blockedBy: [] }], attention: null } as unknown as Epic
  const data = db.getBoard(board)
  const html = renderToStaticMarkup(createElement(EpicDialog, {
    epic, columns: data.columns, workflows: data.workflows, harnesses: [], act: vi.fn().mockResolvedValue([1]), onClose: () => {}
  }))
  expect(html).toContain('aria-label="Workflow"')
  expect(html).toContain(`<option value="${data.workflows![0].id}" selected="">Default</option>`)
  expect(html).toContain(`<option value="${quick.id}">Quick fix</option>`)
})

test('touch drag starts on movement (not a hold) and draggable surfaces keep vertical scrolling', () => {
  // A press-and-hold is unusable on a phone: the app is laid out at desktop width and scaled down, so the first
  // bit of finger drift exceeds any sane hold tolerance and cancels the drag. Movement is zoom-independent.
  expect(MOUSE_SENSOR_OPTIONS.activationConstraint).toEqual({ distance: 5 })
  expect(TOUCH_SENSOR_OPTIONS.activationConstraint).toEqual({ distance: 8 })
  expect(TOUCH_SENSOR_OPTIONS.activationConstraint).not.toHaveProperty('delay')

  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/r', 'main', 'h')
  const col = db.getBoard(boardId).columns[0]
  db.createTask(boardId, col.id, 'Mobile card')
  const data = db.getBoard(boardId)

  const html = renderToStaticMarkup(
    createElement(Board, {
      data,
      setData: () => {},
      harnesses: [],
      act: vi.fn().mockResolvedValue([]),
      epicFilter: null,
      enabledStatuses: ['created', 'ready', 'in_progress', 'done']
    })
  )

  // Cards and column headers drag sideways; `touch-pan-y` leaves vertical swipes to the browser so columns still scroll.
  expect(html).toContain('touch-pan-y select-none [-webkit-touch-callout:none]')
  expect(html).toContain('group cursor-grab touch-pan-y select-none')
  expect(html).toContain('Mobile card')
})

test('a column summary shows its effort only when it is not the default', () => {
  const agent = { harness: 'claude', model: 'opus', permission: 'read' as const, prompt: 'go', onSuccess: null, onFailure: null }
  const names = [{ id: 'claude', name: 'Claude Code' }]
  expect(triggerSummary({ ...agent, effort: 'high' }, names)).toBe('Claude Code · opus · high effort · read-only')
  expect(triggerSummary({ ...agent, effort: '' }, names)).toBe('Claude Code · opus · read-only')
  expect(triggerSummary({ ...agent, model: '', permission: 'full' }, [])).toBe('claude · default model · full-auto')
})
