import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { NotifyKind, PushEvent } from '../shared/types'
import { createAttachments } from './attachments'
import { brainstormPrompt, compactDraft, createBreakdowns, parseDraft } from './breakdown'
import { createDb } from './db'
import { fake, recordingFake } from '../../test/fake-harness'
import type { HarnessAttachment } from './harnesses/types'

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
  expect(pushes.some((e) => e.type === 'changed')).toBe(true) // starting a live session refreshes the board

  await waitFor(() => bd.get(epic).question !== null || !bd.get(epic).running)
  expect(bd.get(epic)).toMatchObject({ running: false, question: 'Which login providers?', error: null, mode: 'brainstorm' })
  expect(db.getEpic(epic)?.attention).toBe('question')
  expect(notices).toEqual([{ kind: 'question', title: 'Question: Auth', body: 'Which login providers?' }])
  expect(pushes.some((e) => e.type === 'breakdown' && e.event.kind === 'question')).toBe(true)
  expect(() => bd.answer(epic, '   ')).toThrow(/answer/)

  const beforeAnswer = pushes.length
  bd.answer(epic, 'GitHub and Google')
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
  expect(() => bd.answer(epic, 'late')).toThrow(/not waiting/)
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
  // The stop request is visible at once, but the session stays running until its process is gone.
  expect(pushes).toEqual([{ type: 'changed' }])
  expect(bd.get(epic).running).toBe(true)

  await waitFor(() => !bd.get(epic).running)
  // The next query no longer reports a live session: the running pill, Stop action and running count drop it.
  expect(bd.get(epic)).toMatchObject({ running: false, question: null })
  expect(pushes).toContainEqual({ type: 'changed' }) // the transition to stopped refreshed the board too
  expect(bd.runningCount()).toBe(0)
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
  expect(db.getEpic(epic)?.attention).toBe('failed')
  bd.start(epic, 'fake', 'draft') // retry is allowed
  await waitFor(() => !bd.get(epic).running)
  expect(c.calls.filter((x) => x.startsWith('checkout'))).toHaveLength(2)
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

test('brainstorm & answer pass epic and message attachments to the harness', async () => {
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
  expect(encoded[1].attachments?.map((a) => a.id)).toEqual([ansDoc.id])
  expect(encoded[1].text).toContain('providers.txt')
  const userEvents = bd.get(epicId).events.filter((e) => e.kind === 'user')
  expect(userEvents[0].kind === 'user' && userEvents[0].attachments?.map((a) => a.name)).toEqual(['flow.png'])
  expect(userEvents[1].kind === 'user' && userEvents[1].attachments?.map((a) => a.name)).toEqual(['providers.txt'])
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

