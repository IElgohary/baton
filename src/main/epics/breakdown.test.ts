import { vi } from 'vitest'
import { recordingFake } from '../../../test/fake-harness'
import { pi } from '../harnesses/pi'
import { codex } from '../harnesses/codex'
import { claude } from '../harnesses/claude'
import { browserHarness } from '../../../test/fake-browser'
import { breakdownPrompt } from './breakdown'
import { type Spawn } from '../platform/proc'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { NotifyKind } from '../../shared/settings/types'
import type { PushEvent } from '../../shared/app/types'
import { createAttachments } from '../attachments/attachments'
import { brainstormPrompt, compactDraft, createBreakdowns, parseDraft } from './breakdown'
import { createDb } from '../app/db'
import { fake } from '../../../test/fake-harness'
import type { HarnessAttachment } from '../harnesses/types'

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

test('epic chat can update the spec, append tasks with blockers, and continue with an explanation', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const backlog = db.getBoard(boardId).columns.find((column) => column.shared_role === 'backlog')!
  const epicId = db.createEpic(boardId, 'Search', 'Find records', '#000')
  const existing = db.createTask(boardId, backlog.id, 'Index records')
  db.updateTask(existing, { epic_id: epicId })
  db.setEpicDraft(epicId, [{ title: 'Keep this proposal', description: '', blockedBy: [] }])
  const chat = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  chat.chat(epicId, 'fake', 'epic-chat', 'Include archives and propose follow-up tasks')
  await waitFor(() => !chat.get(epicId).running)
  expect(chat.get(epicId)).toMatchObject({ error: null, mode: 'chat' })
  const epic = db.getEpic(epicId)!
  expect(epic.description).toBe('Include archived results')
  expect(epic.draft).toMatchObject([
    { title: 'Keep this proposal' }, { title: 'Archive API', blockedByCards: [1] }, { title: 'Archive QA', blockedBy: [1] }
  ])
  expect(db.getBoard(boardId).tasks).toHaveLength(1)
  const [, archive, qa] = db.createTasksFromDraft(epicId, epic.draft!)
  expect(db.getTask(archive).blocked_by).toEqual([existing])
  expect(db.getTask(qa).blocked_by).toEqual([archive])

  chat.chat(epicId, 'fake', 'epic-chat', 'Where is the indexing task?')
  await waitFor(() => !chat.get(epicId).running)
  const session = chat.get(epicId)
  expect(session.error).toBeNull()
  expect(session.events.filter((e) => e.kind === 'user').map((e) => e.text))
    .toEqual(['Include archives and propose follow-up tasks', 'Where is the indexing task?'])
  expect(session.events.some((e) => e.kind === 'text' && e.text.includes('The original indexing task is in Backlog'))).toBe(true)
  expect(db.getEpic(epicId)?.draft).toBeNull()
})

test('parseDraft keeps a workflow choice, even an unusable one for the user to fix, and drops empty ones', () => {
  const t = (workflow: unknown) => ({ title: 'x', workflow })
  expect(parseDraft(JSON.stringify([t(2), t('QA'), t(null), t(''), t({})]))?.map((d) => d.workflow)).toEqual([2, 'QA', undefined, undefined, undefined])
})

test('the breakdown prompt offers workflows only when the board has several', () => {
  const one = [{ id: 1, name: 'Default', entry: 'Plan' }]
  expect(breakdownPrompt('E', 'd', one)).not.toMatch(/workflow/i)
  expect(breakdownPrompt('E', 'd')).toContain('an agent that sees only that card can do the work')
  const both = breakdownPrompt('E', 'd', [...one, { id: 2, name: 'QA', entry: 'Write tests' }])
  expect(both).toContain('- ID 1: Default (starts at Plan)\n- ID 2: QA (starts at Write tests)')
})

test('a breakdown session is given only its own board\'s workflows', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const qa = db.createWorkflow(boardId, 'QA', 'Write tests')
  db.createWorkflow(db.createBoard('other', process.cwd(), 'main', 'fake'), 'Secret', 'Secret stage')
  const epic = db.createEpic(boardId, 'E', 'Build auth', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  await waitFor(() => !bd.get(epic).running)
  const prompt = JSON.stringify(bd.get(epic).events.find((e) => e.kind === 'user'))
  expect(prompt).toContain(`ID ${qa.id}: QA (starts at Write tests)`)
  expect(prompt).not.toContain('Secret')
})

test('a breakdown session stores the tasks.json artifact as the epic draft and notifies', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const epic = db.createEpic(boardId, 'E', 'Build auth', '#000')
  const events: PushEvent[] = []
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const spawnChild = vi.fn<Spawn>(spawn)
  const harness = { ...browserHarness, env: { BATON_BROWSER_TOKEN: 'stale', BATON_BROWSER_URL: 'stale' } }
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [harness], resolveBin: () => process.execPath, spawn: spawnChild,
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
  expect(spawnChild.mock.calls[0][2].env).not.toHaveProperty('BATON_BROWSER_TOKEN')
  expect(spawnChild.mock.calls[0][2].env).not.toHaveProperty('BATON_BROWSER_URL')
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
  expect(db.listEpicSessions(epic)[0]).toMatchObject({ status: 'failed', ended_at: expect.any(String) })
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
  expect(pushes.some((e) => e.type === 'changed')).toBe(true) // starting a live session refreshes the board

  await waitFor(() => bd.get(epic).question !== null || !bd.get(epic).running)
  const sessionId = db.listEpicSessions(epic)[0].id
  expect(db.getEpicSession(sessionId)).toMatchObject({ status: 'question', ended_at: null })
  expect(bd.get(epic)).toMatchObject({ running: false, question: 'Which login providers?', error: null, mode: 'brainstorm' })
  expect(db.getEpic(epic)?.attention).toBe('question')
  expect(notices).toEqual([{ kind: 'question', title: 'Question: Auth', body: 'Which login providers?' }])
  expect(pushes.some((e) => e.type === 'breakdown' && e.event.kind === 'question')).toBe(true)
  expect(() => bd.answer(epic, '   ')).toThrow(/answer/)

  const beforeAnswer = pushes.length
  bd.answer(epic, 'GitHub and Google')
  expect(db.getEpicSession(sessionId)).toMatchObject({ status: 'running', ended_at: null })
  expect(pushes.slice(beforeAnswer).some((e) => e.type === 'changed')).toBe(true) // resuming refreshes the board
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
  expect(db.getEpicSession(sessionId)).toMatchObject({ status: 'done', ended_at: expect.any(String) })
  expect(db.epicSessionEvents(sessionId)).toEqual(bd.get(epic).events)
  const transcript = db.epicSessionEvents(sessionId)
  const questionIndex = transcript.findIndex((e) => e.kind === 'question')
  expect(questionIndex).toBeGreaterThanOrEqual(0)
  expect(transcript[questionIndex + 1]).toEqual({ kind: 'user', text: 'GitHub and Google' })
  expect(transcript.filter((e) => e.kind === 'user')).toHaveLength(2) // initial prompt and answer
  expect(() => bd.answer(epic, 'late')).toThrow(/not waiting/)
})

test('persists an accepted answer when resuming throws synchronously', async () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', '', '#000')
  let calls = 0
  const failingSpawn: typeof spawn = ((...args: Parameters<typeof spawn>) => {
    if (++calls === 2) throw new Error('resume failed')
    return spawn(...args)
  }) as typeof spawn
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn: failingSpawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'brainstorm')
  await waitFor(() => bd.get(epic).question !== null)
  expect(bd.get(epic).question).not.toBeNull()
  const sessionId = db.listEpicSessions(epic)[0].id
  bd.answer(epic, 'GitHub')
  expect(db.getEpicSession(sessionId)).toMatchObject({ status: 'failed', ended_at: expect.any(String) })
  expect(db.epicSessionEvents(sessionId).filter((e) => e.kind === 'user' && e.text === 'GitHub')).toHaveLength(1)
})

test('stopping a brainstorm while it waits on a question clears the question and attention without failure notice', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', '', '#000')
  const notices: Array<{ kind: NotifyKind; title: string; body: string }> = []
  const pushes: PushEvent[] = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: (e) => pushes.push(e),
    notify: (kind, title, body) => notices.push({ kind, title, body })
  })
  bd.startBrainstorm(epic, 'fake', 'brainstorm')
  await waitFor(() => bd.get(epic).question !== null)
  expect(db.getEpic(epic)?.attention).toBe('question')
  notices.length = 0
  pushes.length = 0
  bd.stop(epic)
  expect(bd.get(epic).question).toBeNull()
  expect(db.listEpicSessions(epic)[0]).toMatchObject({ status: 'stopped', ended_at: expect.any(String) })
  expect(db.getEpic(epic)?.attention).toBeNull()
  expect(pushes).toEqual([{ type: 'changed' }]) // the paused-session indicator and Stop action disappear
  expect(notices).toEqual([])
  expect(() => bd.answer(epic, 'GitHub')).toThrow(/not waiting/)
})

test('stopping a running session publishes changed immediately, then again when it has stopped', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'Build auth', '#000')
  const pushes: PushEvent[] = []
  const bd = createBreakdowns({ ...checkouts(),
    db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: (e) => pushes.push(e)
  })

  bd.start(epic, 'fake', 'hang') // never finishes on its own, so it stays live until stopped
  expect(pushes.some((e) => e.type === 'changed')).toBe(true) // starting shows the running pill and Stop action
  expect(bd.get(epic).running).toBe(true)
  // Wait for the launched turn (kill is only available once the checkout and spawn are done).
  await waitFor(() => pushes.some((e) => e.type === 'breakdown' && e.event.kind === 'user'))
  pushes.length = 0

  bd.stop(epic)
  const stopped = db.listEpicSessions(epic)[0]
  expect(stopped).toMatchObject({ status: 'stopped', ended_at: expect.any(String) })
  // The stop request is visible at once, but the session stays running until its process is gone.
  expect(pushes).toEqual([{ type: 'changed' }])
  expect(bd.get(epic).running).toBe(true)

  await waitFor(() => !bd.get(epic).running)
  // The next query no longer reports a live session: the running pill, Stop action and running count drop it.
  expect(bd.get(epic)).toMatchObject({ running: false, question: null })
  expect(pushes).toContainEqual({ type: 'changed' }) // the transition to stopped refreshed the board too
  expect(bd.runningCount()).toBe(0)
  expect(db.getEpicSession(stopped.id)).toMatchObject({ status: 'stopped', ended_at: stopped.ended_at })
})

test('stopping during checkout closes the persisted session before launch', async () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  const [session] = db.listEpicSessions(epic)
  expect(session).toMatchObject({ status: 'running', started_at: expect.any(String), ended_at: null })
  bd.stop(epic)
  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic).running).toBe(false)
  expect(db.getEpicSession(session.id)).toMatchObject({ status: 'stopped', ended_at: expect.any(String) })
  expect(db.epicSessionEvents(session.id)).toEqual([])
})

test.each(['stop', 'quit', 'force quit'] as const)('%s terminates the agent when the stopped status cannot be written', async (action) => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'description', '#000')
  const children: ChildProcess[] = []
  const trackedSpawn = ((...args: Parameters<typeof spawn>) => {
    const child = spawn(...args)
    children.push(child)
    return child
  }) as typeof spawn
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn: trackedSpawn, push: () => {} })
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  try {
    bd.start(epic, 'fake', 'hang')
    await waitFor(() => children.length > 0)
    const status = vi.spyOn(db, 'setEpicSessionStatus').mockImplementation(() => { throw new Error('write unavailable') })
    if (action === 'stop') bd.stop(epic)
    else bd.killAll({ force: action === 'force quit' })
    await waitFor(() => !bd.get(epic).running)
    expect(children[0]?.signalCode).toBe(action === 'force quit' ? 'SIGKILL' : 'SIGTERM')
    expect(bd.runningCount()).toBe(0)
    expect(status).toHaveBeenCalledTimes(2)
  } finally {
    log.mockRestore()
    for (const child of children) child.kill('SIGKILL')
    db.close()
  }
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
  expect(db.listEpicSessions(epic)).toMatchObject([{ status: 'question', ended_at: null }])
})

test('brainstormPrompt asks for questions and the epic.md artifact', () => {
  const p = brainstormPrompt('Auth', '')
  expect(p).toMatch(/\[QUESTION\]/)
  expect(p).toMatch(/epic\.md/)
  expect(p).toMatch(/acceptance criteria/i)
})

test('compactDraft keeps dependencies on the same tasks when blank rows are dropped', () => {
  const t = (title: string, blockedBy: number[] = []) => ({ title, description: '', blockedBy })
  expect(compactDraft([t('A'), t(''), t('C'), t('D'), t('E', [2, 3, 1])]).map((x) => [x.title, x.blockedBy]))
    .toEqual([['A', []], ['C', []], ['D', []], ['E', [1, 2]]])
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
  expect(db.listEpicSessions(epic)[0]).toMatchObject({ status: 'failed', ended_at: expect.any(String) })
  expect(db.getEpic(epic)?.attention).toBe('failed')
  bd.start(epic, 'fake', 'draft') // retry is allowed
  await waitFor(() => !bd.get(epic).running)
  expect(c.calls.filter((x) => x.startsWith('checkout'))).toHaveLength(2)
})

test('a setup error after checkout closes the persisted session', async () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const c = checkouts()
  const harness = { ...fake, promptNote: () => { throw new Error('Could not prepare the prompt') } }
  const bd = createBreakdowns({ ...c, db, harnesses: [harness], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic)).toMatchObject({ running: false, error: 'Could not prepare the prompt' })
  const [session] = db.listEpicSessions(epic)
  expect(session).toMatchObject({ status: 'failed', ended_at: expect.any(String) })
  expect(db.epicSessionEvents(session.id)).toEqual(bd.get(epic).events)
  expect(c.calls.map((call) => call.split(' ')[0])).toEqual(['checkout', 'remove'])
})

const epicUsageTokens = (input: number, output: number) =>
  ({ input, output, cache_read: 0, cache_write: 0, reasoning: null })

test('breakdown usage is attributed to the epic session with no run row and the requested model', async () => {
  const db = createDb(':memory:')
  db.startUsageCollection()
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const epic = db.createEpic(boardId, 'E', 'Build auth', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  await waitFor(() => !bd.get(epic).running)

  const [observation] = db.usageObservationsForEpic(epic)
  expect(observation).toMatchObject({
    attribution: { kind: 'epic_session', boardId, epicId: epic, mode: 'breakdown' },
    identity: { runId: null, attempt: 1 },
    model: { requestedModel: 'draft', resolvedModel: 'fake-model' },
    tokens: epicUsageTokens(100, 50),
    countedTokens: epicUsageTokens(100, 50),
    semantics: 'cumulative'
  })
  expect(observation.identity.sessionId).toMatch(/^sess-/)
})

test('brainstorm usage keeps the mode, resumes the same session and counts only the new cumulative total', async () => {
  const db = createDb(':memory:')
  db.startUsageCollection()
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const epic = db.createEpic(boardId, 'Auth', '', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'brainstorm')
  await waitFor(() => bd.get(epic).question !== null)
  expect(db.usageObservationsForEpic(epic)).toMatchObject([{
    attribution: { kind: 'epic_session', boardId, epicId: epic, mode: 'brainstorm' },
    identity: { attempt: 1 },
    countedTokens: epicUsageTokens(100, 50)
  }])

  bd.answer(epic, 'GitHub and Google')
  await waitFor(() => !bd.get(epic).running)
  const observations = db.usageObservationsForEpic(epic)
  expect(observations.map((o) => o.identity.attempt)).toEqual([1, 2])
  expect(observations[1].identity.sessionId).toBe(observations[0].identity.sessionId)
  expect(observations[1].attribution).toMatchObject({ mode: 'brainstorm' })
  expect(observations[1].countedTokens).toEqual(epicUsageTokens(60, 20))
})

test('breakdown usage survives a failed session and a stopped session', async () => {
  const db = createDb(':memory:')
  db.startUsageCollection()
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')
  const failedEpic = db.createEpic(boardId, 'fails', 'desc', '#000')
  const stoppedEpic = db.createEpic(boardId, 'stops', '', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })

  bd.start(failedEpic, 'fake', 'usagefail')
  await waitFor(() => !bd.get(failedEpic).running)
  expect(bd.get(failedEpic).error).toMatch(/cannot/)
  expect(db.usageObservationsForEpic(failedEpic)).toMatchObject([{ tokens: epicUsageTokens(7, 3) }])

  bd.startBrainstorm(stoppedEpic, 'fake', 'usagehang')
  await waitFor(() => db.usageObservationsForEpic(stoppedEpic).length === 1)
  bd.stop(stoppedEpic)
  await waitFor(() => !bd.get(stoppedEpic).running)
  expect(db.usageObservationsForEpic(stoppedEpic)).toMatchObject([{ tokens: epicUsageTokens(9, 4) }])
})

test.each(['resume', 'fallback'])('brainstorm preserves user messages and passes attachments on %s', async (continuation) => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'spy')
  const epicId = db.createEpic(boardId, 'Auth', 'Spec', '#000')
  const c = checkouts()
  const attachments = createAttachments({ db, rootDir: join(c.worktreeRoot, 'att') })
  const encoded: { text: string; attachments?: HarnessAttachment[] }[] = []
  const spy = {
    ...fake,
    id: 'spy',
    parser: (...args: Parameters<typeof fake.parser>) => {
      const parser = fake.parser(...args)
      return continuation === 'resume' ? parser : {
        ...parser,
        line: (line: string) => parser.line(line).filter((event) => event.kind !== 'session')
      }
    },
    encodeTurn: (text: string, atts?: HarnessAttachment[]) => {
      encoded.push({ text, attachments: atts })
      return fake.encodeTurn!(text, atts)
    }
  }
  const bd = createBreakdowns({ ...c, db, harnesses: [spy], attachments, resolveBin: () => process.execPath, spawn, push: () => {} })

  const epicDoc = attachments.saveFromBase64({ kind: 'epic', id: epicId }, 'epic', {
    name: 'flow.png', mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
  })
  bd.startBrainstorm(epicId, 'spy', 'brainstorm')
  await waitFor(() => bd.get(epicId).question !== null)
  expect(encoded[0].attachments?.map((a) => a.id)).toEqual([epicDoc.id])
  expect(encoded[0].text).toContain('flow.png')

  const ansDoc = attachments.saveFromBase64({ kind: 'epic', id: epicId }, 'staged', {
    name: 'providers.txt', mimeType: 'text/plain', dataBase64: Buffer.from('GitHub').toString('base64')
  })
  bd.answer(epicId, '', [ansDoc.id])
  await waitFor(() => !bd.get(epicId).running)
  expect(encoded[1].attachments?.map((a) => a.id)).toEqual(
    continuation === 'resume' ? [ansDoc.id] : [epicDoc.id, ansDoc.id])
  expect(encoded[1].text).toContain('providers.txt')
  if (continuation === 'fallback') {
    expect(encoded[1].text).toContain('Q1: Which login providers?')
    bd.stop(epicId) // The fake asks its question again without a harness session ID.
  }
  const userEvents = bd.get(epicId).events.filter((e) => e.kind === 'user')
  expect(userEvents).toHaveLength(2)
  expect(userEvents[0].kind === 'user' && userEvents[0].attachments?.map((a) => a.name)).toEqual(['flow.png'])
  expect(userEvents[1].kind === 'user' && userEvents[1].attachments?.map((a) => a.name)).toEqual(['providers.txt'])
  expect(userEvents[1]).toMatchObject({ text: '' })
  const [session] = db.listEpicSessions(epicId)
  expect(db.epicSessionEvents(session.id)).toEqual(bd.get(epicId).events)
})

test('starting another epic session retains the first transcript', async () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'description', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft')
  await waitFor(() => !bd.get(epic).running)
  const first = db.listEpicSessions(epic)[0]
  const firstEvents = [...bd.get(epic).events]
  expect(first.status).toBe('done')
  expect(firstEvents.map((e) => e.kind)).toContain('artifact')
  bd.start(epic, 'fake', 'multidraft')
  await waitFor(() => !bd.get(epic).running)
  const secondEvents = bd.get(epic).events
  const sessions = db.listEpicSessions(epic)
  expect(sessions).toMatchObject([
    { model: 'multidraft', status: 'done', event_count: secondEvents.length },
    { id: first.id, model: 'draft', status: 'done', event_count: firstEvents.length }
  ])
  expect(sessions.map((s) => db.epicSessionEvents(s.id))).toEqual([secondEvents, firstEvents])
})

test('persists every artifact save in one turn in order', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-artifacts-')), 'db.sqlite')
  let db = createDb(file)
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'x', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'multidraft')
  await waitFor(() => !bd.get(epic).running)
  const first = db.listEpicSessions(epic)[0].id
  const firstEvents = [...bd.get(epic).events]
  bd.startBrainstorm(epic, 'fake', 'brainstorm')
  await waitFor(() => bd.get(epic).question !== null)
  bd.answer(epic, 'GitHub')
  await waitFor(() => !bd.get(epic).running)
  const second = db.listEpicSessions(epic)[0].id
  const secondEvents = [...bd.get(epic).events]
  db.close()

  db = createDb(file)
  expect(db.listEpicSessions(epic)).toMatchObject([
    { id: second, status: 'done', started_at: expect.any(String), event_count: secondEvents.length },
    { id: first, status: 'done', started_at: expect.any(String), event_count: firstEvents.length }
  ])
  expect(db.epicSessionEvents(second)).toEqual(secondEvents)
  expect(db.epicSessionEvents(first)).toEqual(firstEvents)
  const raw = new DatabaseSync(file)
  expect(raw.prepare('SELECT session_id, name, content FROM epic_session_artifacts ORDER BY id').all()).toEqual([
    { session_id: first, name: 'tasks.json', content: 'first' },
    { session_id: first, name: 'tasks.json', content: '[{"title":"Final"}]' },
    { session_id: second, name: 'epic.md', content: db.getEpic(epic)?.description }
  ])
  raw.close()
  db.close()
})

test.each([
  { model: 'revisedepic', revisions: ['Older spec', 'Newer spec'] },
  { model: 'revertedepic', revisions: ['Older spec', 'Newer spec', 'Older spec'] },
  { model: 'repeatedepic', revisions: ['Older spec', 'Newer spec', 'Newer spec'] },
  { model: 'repeatedepicsequence', revisions: ['A', 'B', 'A', 'B'] }
])('persists revisions in order and publishes the last save for $model', async ({ model, revisions }) => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-artifact-order-')), 'db.sqlite')
  const db = createDb(file)
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'original', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', model)
  await waitFor(() => !bd.get(epic).running)
  const [session] = db.listEpicSessions(epic)
  expect(session.status).toBe('done')
  expect(db.getEpic(epic)?.description).toBe(revisions.at(-1))
  const raw = new DatabaseSync(file)
  expect(raw.prepare('SELECT content FROM epic_session_artifacts WHERE session_id = ? ORDER BY id').all(session.id))
    .toEqual(revisions.map((content) => ({ content })))
  raw.close()
  db.close()
})

test.each([
  { adapter: codex, writeFails: false },
  { adapter: codex, writeFails: true },
  { adapter: pi, writeFails: false },
  { adapter: claude, writeFails: false },
  { adapter: claude, writeFails: false, finalOnly: true }
])('keeps identical $adapter.id saves from separate messages (write fails: $writeFails, final only: $finalOnly)', async ({ adapter, writeFails, finalOnly }) => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-message-artifacts-')), 'db.sqlite')
  const db = createDb(file)
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', adapter.id), 'E', 'original', '#000')
  const artifact = '<artifact name="epic.md">same spec</artifact>'
  const notifications = adapter.id === 'claude' ? [
    { type: 'stream_event', event: { type: 'message_start', message: { id: 'first' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: artifact } } },
    { type: 'assistant', message: { id: 'first', content: [{ type: 'text', text: artifact }] } },
    { type: 'stream_event', event: { type: 'message_stop' } },
    { type: 'assistant', message: { id: 'last', content: [{ type: 'text', text: finalOnly ? 'Saving the spec.\n' : artifact }] } },
    { type: 'assistant', message: { id: 'last', content: [{ type: 'text', text: '\n[DONE]' }] } },
    { type: 'result', subtype: 'success', result: artifact + '\n[DONE]' }
  ] : adapter.id === 'pi' ? [
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: artifact } },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: artifact }] } },
    { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: artifact + '\n[DONE]' }] } },
    { type: 'agent_settled' }
  ] : [
    { method: 'item/agentMessage/delta', params: { itemId: 'first', delta: artifact } },
    { method: 'item/completed', params: { item: { id: 'first', type: 'agentMessage', text: artifact } } },
    { method: 'item/completed', params: { item: { id: 'last', type: 'agentMessage', text: artifact + '\n[DONE]' } } },
    { method: 'turn/completed', params: { turn: { status: 'completed' } } }
  ]
  const output = notifications.map((event) => JSON.stringify(event) + '\n').join('')
  const harness = { ...adapter, sessionArgs: () => [
    '-e', `process.stdin.once('data', () => process.stdout.write(${JSON.stringify(output)}))`
  ] }
  const commit = vi.spyOn(db, 'commitEpicSessionArtifacts')
  if (writeFails) commit.mockImplementationOnce(() => { throw new Error('write unavailable') })
  const bd = createBreakdowns({
    ...checkouts(), db, harnesses: [harness], resolveBin: () => process.execPath, spawn, push: () => {}
  })
  bd.startBrainstorm(epic, adapter.id, 'model')
  await waitFor(() => !bd.get(epic).running)

  const [session] = db.listEpicSessions(epic)
  expect(session.status).toBe(writeFails ? 'failed' : 'done')
  expect(commit).toHaveBeenCalledTimes(1)
  expect(db.getEpic(epic)?.description).toBe(writeFails ? 'original' : 'same spec')
  if (writeFails) {
    expect(bd.get(epic).error).toContain('Could not persist epic session artifacts: write unavailable')
    expect(db.epicSessionEvents(session.id)).toContainEqual({
      kind: 'info', text: 'Could not persist epic session artifacts: write unavailable'
    })
  }
  db.close()

  const readArtifacts = () => {
    const raw = new DatabaseSync(file)
    const rows = raw.prepare('SELECT content FROM epic_session_artifacts WHERE session_id = ? ORDER BY id').all(session.id)
    raw.close()
    return rows
  }
  if (writeFails) expect(readArtifacts()).toEqual([])
  for (let reopen = 0; reopen < 2; reopen++) {
    const reopened = createDb(file)
    expect(reopened.getEpicSession(session.id)?.status).toBe(session.status)
    reopened.close()
    expect(readArtifacts()).toEqual([{ content: 'same spec' }, { content: 'same spec' }])
  }
})

test('a failed transcript write prevents successful completion and artifact publication', async () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'original', '#000')
  const add = db.addEpicSessionEvent
  let failedOnce = false
  vi.spyOn(db, 'addEpicSessionEvent').mockImplementation((id, event) => {
    if (!failedOnce && event.kind === 'text') {
      failedOnce = true
      throw new Error('write unavailable')
    }
    add(id, event)
  })
  const commit = vi.spyOn(db, 'commitEpicSessionArtifacts')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'repeatedepic')
  await waitFor(() => !bd.get(epic).running)

  const [session] = db.listEpicSessions(epic)
  const error = 'Could not persist epic session transcript: write unavailable'
  expect(failedOnce).toBe(true)
  expect(session).toMatchObject({ status: 'failed', ended_at: expect.any(String) })
  expect(bd.get(epic).error).toBe(error)
  expect(db.epicSessionEvents(session.id)).toContainEqual({ kind: 'info', text: error })
  expect(commit).not.toHaveBeenCalled()
  expect(db.getEpic(epic)).toMatchObject({ description: 'original', attention: 'failed' })
  db.close()
})

test('brainstorm saves design.md as version 1 attributed to agent and linked to session', async () => {
  const db = createDb(':memory:')
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', '', '#000')
  const commit = vi.spyOn(db, 'commitEpicSessionArtifacts')
  let capturedPrompt = ''
  let responseText = [
    '<artifact name="epic.md">\nShort epic summary\n</artifact>',
    '<artifact name="design.md">\nChange note: Initial architecture\n## Context and problem\n\nDetails here\n</artifact>',
    '[DONE]'
  ].join('\n')
  const customSpawn = ((_bin: string, _args: readonly string[]) => {
    const { PassThrough } = require('node:stream') as typeof import('node:stream')
    const { EventEmitter } = require('node:events') as typeof import('node:events')
    const proc = new EventEmitter() as ReturnType<typeof spawn>
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const stdin = new PassThrough()
    capturedPrompt = ''
    stdin.on('data', (c) => { capturedPrompt += c.toString() })
    Object.assign(proc, { stdout, stderr, stdin, kill: () => true, pid: 1 })
    const line = JSON.stringify({ t: 'text', v: responseText })
    const done = JSON.stringify({ t: 'done', v: responseText })
    setImmediate(() => {
      stdout.write(`${line}\n${done}\n`)
      stdout.end()
      setImmediate(() => proc.emit('close', 0, null))
    })
    return proc
  }) as unknown as typeof spawn
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn: customSpawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'm1')
  await waitFor(() => !bd.get(epic).running)

  expect(bd.get(epic).error).toBeNull()
  expect(db.getEpic(epic)?.description).toBe('Short epic summary')
  const [session] = db.listEpicSessions(epic)
  const v1 = db.getEpicDesign(epic)
  expect(v1).toMatchObject({
    version: 1,
    author: 'agent',
    change_note: 'Initial architecture',
    session_id: session.id,
    content: '## Context and problem\n\nDetails here'
  })
  expect(commit).toHaveBeenCalledWith(session.id, expect.arrayContaining([
    expect.objectContaining({ name: 'design.md' })
  ]))
  expect(capturedPrompt).toMatch(/design\.md/)
  expect(capturedPrompt).toMatch(/```mermaid/)

  // Second session: prompt includes existing design, creates version 2, keeps version 1
  responseText = [
    '<artifact name="epic.md">\nUpdated summary\n</artifact>',
    '<artifact name="design.md">\n## Context and problem\n\nRevised details\n</artifact>',
    '[DONE]'
  ].join('\n')
  bd.startBrainstorm(epic, 'fake', 'm1')
  await waitFor(() => !bd.get(epic).running)

  expect(JSON.parse(capturedPrompt).text).toContain('## Context and problem\n\nDetails here')
  expect(db.getEpicDesignVersion(epic, 1)?.content).toBe('## Context and problem\n\nDetails here')
  const v2 = db.getEpicDesign(epic)
  expect(v2).toMatchObject({
    version: 2,
    author: 'agent',
    change_note: 'Updated by epic chat',
    content: '## Context and problem\n\nRevised details'
  })

  // Third session: identical design.md content (even with different change note) creates no new version
  responseText = [
    '<artifact name="epic.md">\nUpdated summary 2\n</artifact>',
    '<artifact name="design.md">\nChange note: Cosmetic note\n## Context and problem\n\nRevised details\n</artifact>',
    '[DONE]'
  ].join('\n')
  bd.startBrainstorm(epic, 'fake', 'm1')
  await waitFor(() => !bd.get(epic).running)
  expect(db.getEpicDesign(epic)?.version).toBe(2)

  // Fourth session: epic.md only still succeeds and creates no new design version
  responseText = '<artifact name="epic.md">\nEpic only\n</artifact>\n[DONE]'
  bd.startBrainstorm(epic, 'fake', 'm1')
  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic).error).toBeNull()
  expect(db.getEpic(epic)?.description).toBe('Epic only')
  expect(db.getEpicDesign(epic)?.version).toBe(2)
  db.close()
})

test('a breakdown keeps documents other than the draft on the epic, so its cards can read them', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'Audit the UX', '#000')
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [fake], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'epicdocs')
  await waitFor(() => !bd.get(epic).running)
  expect(bd.get(epic).error).toBeNull()
  expect(db.listEpicArtifacts(epic).map((a) => [a.name, a.content.trim()])).toEqual([['ux-audit.md', '# Audit\nThe menu is too deep.']])
  expect(db.getEpic(epic)?.draft?.[0].description).toBe('Flatten the menu. See ux-audit.md.')
})

test('breakdown sends the chosen effort to the harness and shows it in the start line', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'E', 'Build auth', '#000')
  const rec = recordingFake()
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [rec.harness], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.start(epic, 'fake', 'draft', 'high')
  await waitFor(() => !bd.get(epic).running)
  expect(rec.seen[0]).toMatchObject({ effort: 'high' })
  expect(JSON.stringify(bd.get(epic).events)).toContain('draft · high effort')
})

test('brainstorm sends the effort on its first turn and again when the answer resumes the session', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', '', '#000')
  const rec = recordingFake()
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [rec.harness], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.startBrainstorm(epic, 'fake', 'brainstorm', 'low')
  await waitFor(() => bd.get(epic).question !== null || !bd.get(epic).running)
  bd.answer(epic, 'GitHub and Google')
  await waitFor(() => !bd.get(epic).running)
  expect(rec.seen).toHaveLength(2)
  expect(rec.seen.map((o) => o.effort)).toEqual(['low', 'low'])
  expect(rec.seen[1].resume).toBeTruthy()
})

test('epic chat sends its effort, and changing the level continues the same harness session', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const epic = db.createEpic(db.createBoard('b', process.cwd(), 'main', 'fake'), 'Auth', '', '#000')
  const rec = recordingFake()
  const bd = createBreakdowns({ ...checkouts(), db, harnesses: [rec.harness], resolveBin: () => process.execPath, spawn, push: () => {} })
  bd.chat(epic, 'fake', 'ok', 'First message', 'low')
  await waitFor(() => !bd.get(epic).running)
  bd.chat(epic, 'fake', 'ok', 'Second message', 'high')
  await waitFor(() => !bd.get(epic).running)
  bd.chat(epic, 'fake', 'ok', 'Third message')
  await waitFor(() => !bd.get(epic).running)
  expect(rec.seen.map((o) => o.effort)).toEqual(['low', 'high', undefined])
  expect(rec.seen[1].resume).toBeTruthy()
  const events = bd.get(epic).events
  expect(events.filter((e) => e.kind === 'user').map((e) => e.kind === 'user' && e.text)).toEqual(['First message', 'Second message', 'Third message'])
  expect(events.some((e) => e.kind === 'info' && e.text.includes('epic chat session · ok · high effort · '))).toBe(true)
})

test('without an effort, or with a harness that has no effort levels, nothing is sent and the start line has no effort', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', process.cwd(), 'main', 'fake')

  const plain = recordingFake()
  const bdPlain = createBreakdowns({ ...checkouts(), db, harnesses: [plain.harness], resolveBin: () => process.execPath, spawn, push: () => {} })
  const epicA = db.createEpic(boardId, 'A', 'Build auth', '#000')
  bdPlain.start(epicA, 'fake', 'draft')
  await waitFor(() => !bdPlain.get(epicA).running)
  expect(plain.seen[0].effort).toBeUndefined()
  expect(JSON.stringify(bdPlain.get(epicA).events)).not.toContain('effort')

  const noLevels = recordingFake({ efforts: undefined })
  const bdNoLevels = createBreakdowns({ ...checkouts(), db, harnesses: [noLevels.harness], resolveBin: () => process.execPath, spawn, push: () => {} })
  const epicB = db.createEpic(boardId, 'B', 'Build auth', '#000')
  bdNoLevels.start(epicB, 'fake', 'draft', 'high')
  await waitFor(() => !bdNoLevels.get(epicB).running)
  expect(noLevels.seen[0].effort).toBeUndefined()
  expect(JSON.stringify(bdNoLevels.get(epicB).events)).not.toContain('effort')
})
