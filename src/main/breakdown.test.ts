import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { NotifyKind, PushEvent } from '../shared/types'
import { brainstormPrompt, compactDraft, createBreakdowns, parseDraft } from './breakdown'
import { createDb } from './db'
import { checkArgs } from './ipc-args'
import { fake } from '../../test/fake-harness'

/** Fake git for planning checkouts: records calls and creates the folder the session runs in. */
function checkouts(opts: { fail?: string } = {}) {
  const calls: string[] = []
  return {
    calls,
    worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-epic-')),
    git: {
      checkoutBase: async (repo: string, base: string, dir: string) => {
        calls.push(`checkout ${base} ${dir}`)
        if (opts.fail) throw new Error(opts.fail)
        mkdirSync(dir, { recursive: true })
      },
      removeWorktree: async (_repo: string, dir: string) => { calls.push(`remove ${dir}`) }
    }
  }
}

const waitFor = async (done: () => boolean) => {
  const end = Date.now() + 5000
  while (!done() && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
}

test('parseDraft: sanitizes titles and keeps only earlier blockers; accepts fenced JSON', () => {
  expect(parseDraft('[{"title":" A "},{"title":"B","description":"d","blockedBy":[0,1,3,"x"]},{"title":""},{"nope":1}]'))
    .toEqual([{ title: 'A', description: '', blockedBy: [] }, { title: 'B', description: 'd', blockedBy: [0] }])
  expect(parseDraft('Here:\n```json\n[{"title":"A"}]\n```')).toEqual([{ title: 'A', description: '', blockedBy: [] }])
  expect(parseDraft('[]')).toBeNull()
  expect(parseDraft('{"title":"A"}')).toBeNull()
  expect(parseDraft('not json')).toBeNull()
})

test('workflow choices, including unresolved suggestions, survive parsing and epic draft persistence', () => {
  const draft = parseDraft('[{"title":"A","workflow":12},{"title":"B","workflow":"Research lane"},{"title":"C"}]')!
  expect(draft).toEqual([
    { title: 'A', description: '', blockedBy: [], workflow: 12 },
    { title: 'B', description: '', blockedBy: [], workflow: 'Research lane' },
    { title: 'C', description: '', blockedBy: [] }
  ])
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', '', '#000')
  db.setEpicDraft(epic, draft)
  expect(db.getEpic(epic)?.draft).toEqual(draft)
})

test('malformed explicit workflow values survive parsing so approval cannot treat them as an omitted choice', () => {
  const malformed = [{ title: 'A', description: '', blockedBy: [], workflow: null }]
  expect(parseDraft(JSON.stringify(malformed))).toEqual(malformed)
})

test('a persisted legacy draft loads and remains valid for approval IPC', () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', '', '#000')
  const legacy = [{ title: 'Old draft task', description: '', blockedBy: [] }]
  db.setEpicDraft(epic, legacy)
  const loaded = db.getEpic(epic)!.draft!
  expect(loaded).toEqual(legacy)
  expect(() => checkArgs('approveDraft', [epic, loaded])).not.toThrow()
})

test('a breakdown session stores the tasks.json artifact as the epic draft and notifies', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const epic = db.createEpic(boardId, 'E', 'Build auth', '#000')
  const events: PushEvent[] = []
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn,
    push: (e) => events.push(e),
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })
  expect(() => bd.start(db.createEpic(boardId, 'empty', '', '#000'), 'fake', 'draft')).toThrow(/description/)
  bd.start(epic, 'fake', 'draft') // model = fake scenario
  expect(bd.get(epic).running).toBe(true)
  const end = Date.now() + 5000
  while (bd.get(epic).running && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  expect(bd.get(epic).error).toBeNull()
  expect(db.getEpic(epic)?.draft).toEqual([
    { title: 'Schema', description: 'db', blockedBy: [] }, { title: 'API', description: '', blockedBy: [0] }])
  expect(db.getEpic(epic)?.attention).toBe('done')
  expect(notices).toEqual([{ kind: 'epic', title: 'Breakdown ready: E', body: '2 proposed tasks' }])
  expect(events.some((e) => e.type === 'breakdown' && e.event.kind === 'artifact')).toBe(true)
})

test('an invalid tasks.json is sent back to the agent with the JSON error, in the same session', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'baddraft')
  const end = Date.now() + 5000
  while (bd.get(epic).running && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  expect(bd.get(epic).error).toBeNull()
  expect(db.getEpic(epic)?.draft).toEqual([{ title: 'Fixed', description: 'show a "hint"', blockedBy: [] }])
  const asked = bd.get(epic).events.filter((e) => e.kind === 'user')
  expect(asked).toHaveLength(2)
  expect(asked[1].kind === 'user' && asked[1].text).toMatch(/not valid JSON \(.+\)/)
})

test('a breakdown that never saves a valid tasks.json says why', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 1, binPaths: {} }) // no turn left to fix it
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {},
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })
  bd.start(epic, 'fake', 'baddraft')
  const end = Date.now() + 5000
  while (bd.get(epic).running && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  expect(bd.get(epic).error).toMatch(/tasks\.json.*not valid JSON/s)
  expect(db.getEpic(epic)?.attention).toBe('failed')
  expect(notices).toEqual([
    expect.objectContaining({ kind: 'epic', title: 'Breakdown failed: E' })
  ])
})

test('a breakdown that ends without a draft reports an error', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {},
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })
  bd.start(epic, 'fake', 'fail')
  const end = Date.now() + 5000
  while (bd.get(epic).running && Date.now() < end) await new Promise((r) => setTimeout(r, 20))
  expect(bd.get(epic).error).toMatch(/cannot/)
  expect(db.getEpic(epic)?.draft).toBeNull()
  expect(db.getEpic(epic)?.attention).toBe('failed')
  expect(notices).toEqual([{ kind: 'epic', title: 'Breakdown failed: E', body: 'boom\ncannot' }])
})

test('a brainstorm session pauses on [QUESTION] and saves epic.md as the description after answer()', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', '', '#000')
  const pushes: PushEvent[] = []
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn,
    push: (e) => pushes.push(e),
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })

  bd.startBrainstorm(epic, 'fake', 'brainstorm') // allowed with no description yet
  expect(bd.get(epic)).toMatchObject({ running: true, mode: 'brainstorm', question: null })

  await waitFor(() => bd.get(epic).question !== null || !bd.get(epic).running)
  expect(bd.get(epic)).toMatchObject({ running: false, question: 'Which login providers?', error: null, mode: 'brainstorm' })
  expect(db.getEpic(epic)?.attention).toBe('question')
  expect(notices).toEqual([{ kind: 'question', title: 'Question: Auth', body: 'Which login providers?' }])
  expect(pushes.some((e) => e.type === 'breakdown' && e.event.kind === 'question')).toBe(true)
  expect(() => bd.answer(epic, '   ')).toThrow(/answer/)

  bd.answer(epic, 'GitHub and Google')
  expect(bd.get(epic)).toMatchObject({ running: true, question: null })
  expect(db.getEpic(epic)?.attention).toBeNull()

  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic).error).toBeNull()
  expect(db.getEpic(epic)?.description).toBe(
    '# Auth epic\n\nGoals: sign in with the providers.\nScope: web only.\nAcceptance: tests pass.')
  expect(db.getEpic(epic)?.attention).toBe('done')
  expect(notices).toHaveLength(2)
  expect(notices[1]).toMatchObject({ kind: 'epic', title: 'Brainstorm done: Auth' })
  expect(bd.get(epic).events.filter((e) => e.kind === 'user').map((e) => e.kind === 'user' && e.text))
    .toContain('GitHub and Google')
  expect(bd.get(epic).events.some((e) => e.kind === 'artifact' && e.name === 'epic.md')).toBe(true)
  expect(() => bd.answer(epic, 'late')).toThrow(/not waiting/)
})

test('stopping a brainstorm while it waits on a question clears the question and attention without failure notice', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', '', '#000')
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {},
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })
  bd.startBrainstorm(epic, 'fake', 'brainstorm')
  await waitFor(() => bd.get(epic).question !== null)
  expect(db.getEpic(epic)?.attention).toBe('question')
  notices.length = 0
  bd.stop(epic)
  expect(bd.get(epic).question).toBeNull()
  expect(db.getEpic(epic)?.attention).toBeNull()
  expect(notices).toEqual([])
  expect(() => bd.answer(epic, 'GitHub')).toThrow(/not waiting/)
})

test('a brainstorm that ends without epic.md keeps the description', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', 'Original', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'chatty') // ends every turn with "All set!" and [DONE], never saving epic.md
  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic).events.filter((e) => e.kind === 'user' && e.text.includes('still missing'))).toHaveLength(2) // asked again
  expect(bd.get(epic).error).toMatch(/epic\.md/)
  expect(db.getEpic(epic)?.description).toBe('Original')
})

test('a pending question blocks a new session, and a failed answer keeps it', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', 'd', '#000')
  let bin: string | null = process.execPath
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => bin, spawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'brainstorm')
  await waitFor(() => bd.get(epic).question !== null)
  expect(() => bd.start(epic, 'fake', 'draft')).toThrow(/waiting for an answer/)
  expect(() => bd.startBrainstorm(epic, 'fake', 'brainstorm')).toThrow(/waiting for an answer/)
  bin = null
  expect(() => bd.answer(epic, 'GitHub')).toThrow(/not found/)
  expect(bd.get(epic).question).toBe('Which login providers?')
})

test('brainstormPrompt asks for questions and the epic.md artifact', () => {
  const p = brainstormPrompt('Auth', '')
  expect(p).toMatch(/\[QUESTION\]/)
  expect(p).toMatch(/epic\.md/)
  expect(p).toMatch(/acceptance criteria/i)
})

test('compactDraft keeps dependencies on the same tasks when blank rows are dropped', () => {
  const t = (title: string, blockedBy: number[] = [], workflow?: number | string) => ({ title, description: '', blockedBy, ...(workflow !== undefined ? { workflow } : {}) })
  expect(compactDraft([t('A', [], 7), t('', [], 'drop me'), t('C', [], 'New lane'), t('D', [], 9), t('E', [2, 3, 1], 'unknown lane')]))
    .toEqual([
      { title: 'A', description: '', blockedBy: [], workflow: 7 },
      { title: 'C', description: '', blockedBy: [], workflow: 'New lane' },
      { title: 'D', description: '', blockedBy: [], workflow: 9 },
      { title: 'E', description: '', blockedBy: [1, 2], workflow: 'unknown lane' }
    ])
  expect(parseDraft('[{"title":"A"},{"title":""},{"title":"C","blockedBy":[0]},{"title":"D","blockedBy":[2]}]')!.map((x) => x.blockedBy))
    .toEqual([[], [0], [1]])
})

test('planning runs in a fresh checkout of the board base branch, removed when the session ends', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'develop', 'fake')
  const epic = db.createEpic(boardId, 'E', 'Build auth', '#000')
  const c = checkouts()
  const bd = createBreakdowns({ ...c, db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  await waitFor(() => c.calls.length === 2)
  const dir = join(c.worktreeRoot, String(boardId), `epic-${epic}`)
  expect(c.calls).toEqual([`checkout develop ${dir}`, `remove ${dir}`])
  expect(bd.get(epic).events[0]).toMatchObject({ kind: 'info', text: expect.stringContaining(`develop · ${dir}`) })
  expect(db.getEpic(epic)?.draft).toHaveLength(2)
})

test('a failed checkout (e.g. fetch) is the epic error, and starting again retries it', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const c = checkouts({ fail: 'Could not fetch the latest main from origin' })
  const bd = createBreakdowns({ ...c, db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic).error).toMatch(/Could not fetch/)
  expect(db.getEpic(epic)?.attention).toBe('failed')
  bd.start(epic, 'fake', 'draft') // retry is allowed
  await waitFor(() => !bd.get(epic).running)
  expect(c.calls.filter((x) => x.startsWith('checkout'))).toHaveLength(2)
})

test('breakdown prompt lists only this board workflows and persists different per-task choices', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('main', process.cwd(), 'main', 'fake')
  const mainBoard = db.getBoard(boardId)
  const defaultWorkflow = mainBoard.workflows[0]
  expect(mainBoard.columns.find((c) => c.id === defaultWorkflow.entry_column_id)?.name).toBe('Plan')
  const qaEntry = db.addColumn(boardId, 'Write tests')
  const qaWorkflow = db.createWorkflow(boardId, 'QA', qaEntry, [qaEntry])
  const staleWorkflow = db.createWorkflow(boardId, 'Stale workflow', qaEntry, [qaEntry])
  db.setWorkflowColumns(staleWorkflow, [])
  const otherBoard = db.createBoard('other', process.cwd(), 'main', 'fake')
  const otherEntry = db.addColumn(otherBoard, 'Secret stage')
  const otherWorkflow = db.createWorkflow(otherBoard, 'Secret workflow', otherEntry, [otherEntry])
  const epic = db.createEpic(boardId, 'E', 'Implement an API and browser coverage', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'workflowdraft')
  await waitFor(() => !bd.get(epic).running)
  const firstPrompt = bd.get(epic).events.find((e) => e.kind === 'user')
  expect(firstPrompt?.kind === 'user' && firstPrompt.text).toContain(`ID ${defaultWorkflow.id}: Default (starts at Plan)`)
  expect(firstPrompt?.kind === 'user' && firstPrompt.text).toContain(`ID ${qaWorkflow}: QA (starts at Write tests)`)
  expect(firstPrompt?.kind === 'user' && firstPrompt.text).not.toContain(`ID ${otherWorkflow}: Secret workflow`)
  expect(firstPrompt?.kind === 'user' && firstPrompt.text).not.toContain(`ID ${staleWorkflow}: Stale workflow`)
  expect(db.getEpic(epic)?.draft).toEqual([
    { title: 'Implement workflow API', description: 'Build the backend implementation.', blockedBy: [], workflow: defaultWorkflow.id },
    { title: 'Add browser tests', description: 'Cover the UI in a browser.', blockedBy: [], workflow: qaWorkflow }
  ])
})

test('fallback after a question retains board workflow context when no resumable session ID exists', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('main', process.cwd(), 'main', 'fake')
  const qaEntry = db.addColumn(boardId, 'Write tests')
  const qaWorkflow = db.createWorkflow(boardId, 'QA', qaEntry, [qaEntry])
  const otherBoard = db.createBoard('other', process.cwd(), 'main', 'fake')
  const otherEntry = db.addColumn(otherBoard, 'Secret stage')
  const otherWorkflow = db.createWorkflow(otherBoard, 'Secret workflow', otherEntry, [otherEntry])
  const epic = db.createEpic(boardId, 'E', 'Build auth', '#000')
  const nonresumable: typeof fake = { ...fake, parser: () => {
    const parser = fake.parser()
    return { line: (line) => parser.line(line).filter((event) => event.kind !== 'session') }
  } }
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [nonresumable], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'ask')
  await waitFor(() => bd.get(epic).question !== null)
  bd.answer(epic, 'Continue')
  await waitFor(() => bd.get(epic).events.filter((e) => e.kind === 'user').length >= 2)
  const turns = bd.get(epic).events.filter((e) => e.kind === 'user').map((e) => e.kind === 'user' ? e.text : '')
  expect(turns[1]).toContain(`ID ${qaWorkflow}: QA (starts at Write tests)`)
  expect(turns[1]).not.toContain(`ID ${otherWorkflow}: Secret workflow`)
  bd.stop(epic)
})
