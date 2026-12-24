import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createApi, type Api } from './api'
import { createAttachments } from '../attachments/attachments'
import { createDb } from './db'
import { buildEpicSessionAttribution, buildPrReviewAttribution, buildTicketChatAttribution } from '../../shared/usage/observations'
import { deriveEpicStatus } from '../../shared/epics/epicStatus'
import { ARGS } from './ipc-args'
import { fake } from '../../../test/fake-harness'
import { limitsStub, setup, verificationCheck } from '../../../test/api-setup'

test('updateColumn rejects malformed triggers and unknown permissions (renderer input is untrusted)', () => {
  const { api, col } = setup()
  const t = { harness: 'fake', model: '', prompt: 'go', permission: 'read', onSuccess: null, onFailure: null }
  expect(() => api.updateColumn(col.id, { trigger: { ...t, permission: 'yolo' } as never })).toThrow(/Invalid permission/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, harness: 'nope' } as never })).toThrow(/Unknown harness/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, onSuccess: 'x' } as never })).toThrow(/Invalid trigger/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, prompt: 42 } as never })).toThrow(/Invalid trigger/)
  expect(() => api.updateColumn(col.id, { trigger: t as never })).not.toThrow()
})

test('read-only columns may fan out; full-auto, malformed groups and too-wide groups are rejected', () => {
  const { api, db, col } = setup()
  const runners = [
    { harness: 'fake', model: 'logic', prompt: 'review the logic' },
    { harness: 'fake', model: 'security', prompt: 'review security' }
  ]
  const t = { harness: 'fake', model: 'logic', prompt: 'review the logic', permission: 'read' as const, onSuccess: null, onFailure: null, runners }
  api.updateColumn(col.id, { trigger: t })
  expect(db.getColumn(col.id)!.trigger).toMatchObject({ permission: 'read', runners })
  expect(db.getColumn(col.id)!.trigger!.runners).toHaveLength(2)

  expect(() => api.updateColumn(col.id, { trigger: { ...t, permission: 'full' } as never })).toThrow(/full-auto.*one agent/i)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, runners: [...runners, { harness: 'nope', model: '', prompt: 'x' }] } as never })).toThrow(/Unknown harness/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, runners: [] } as never })).toThrow(/Invalid trigger/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, runners: [{ harness: 'fake', model: '', prompt: '   ' }] } as never })).toThrow(/prompt is empty/)

  db.saveSettings({ maxConcurrency: 1, idleTimeoutMin: 1, maxTurns: 1, maxFailureBounces: 1, binPaths: {} })
  expect(() => api.updateColumn(col.id, { trigger: t })).toThrow(/needs 2 parallel sessions/)
})

test('setFinishMode accepts all four finish modes and rejects unknown ones', () => {
  const { api, db, boardId } = setup()
  expect(db.getBoard(boardId).board.finish_mode).toBe('merge') // a board without a remote default
  for (const mode of ['merge', 'pr', 'publish', 'notify'] as const) {
    api.setFinishMode(boardId, mode)
    expect(db.getBoard(boardId).board.finish_mode).toBe(mode)
  }
  expect(() => api.setFinishMode(boardId, 'yolo' as never)).toThrow(/Unknown finish mode "yolo"/)
  expect(db.getBoard(boardId).board.finish_mode).toBe('notify')
})

test('updateBaseBranch refuses names that are not real branches', async () => {
  const { api, db, boardId } = setup()
  await expect(api.updateBaseBranch(boardId, '--output=/tmp/x')).rejects.toThrow()
  await api.updateBaseBranch(boardId, ' main ')
  expect(db.getBoard(boardId).board.base_branch).toBe('main')
})

test('updateTask accepts a valid free branch only while the card has none', async () => {
  const taken = new Set(['main', 'taken'])
  const git = {
    isValidBranchName: async (_repo: string, name: string) => name !== 'a..b',
    branchTaken: async (_repo: string, name: string) => taken.has(name)
  } as never
  const { api, db, col, boardId } = setup({ git })
  const id = db.createTask(boardId, col.id, 't')

  await expect(api.updateTask(id, { branch: '   ' })).rejects.toThrow(/cannot be empty/)
  await expect(api.updateTask(id, { branch: '--output=/tmp/x' })).rejects.toThrow(/cannot start with "-"/)
  await expect(api.updateTask(id, { branch: 'a..b' })).rejects.toThrow(/not a valid branch/)
  await expect(api.updateTask(id, { branch: 'taken' })).rejects.toThrow(/already exists/)

  await api.updateTask(id, { branch: ' feat/login ' })
  expect(db.getTask(id).branch).toBe('feat/login')
  await expect(api.updateTask(id, { branch: 'free-branch' })).rejects.toThrow(/already has a branch/)
  expect(db.getTask(id).branch).toBe('feat/login')
})

test('createTask refuses a column from another board', () => {
  const { api, db, col } = setup()
  const other = db.createBoard('o', '/other', 'main', 'fake')
  expect(() => api.createTask(other, col.id, 't')).toThrow(/not on this board/)
  expect(db.getBoard(other).tasks).toEqual([])
})

test('deleteBoard stops the breakdown sessions of its epics and the review guides of its cards', async () => {
  const { db, boardId, col } = setup()
  const epic = db.createEpic(boardId, 'e', 'd', '#000000')
  const card = db.createTask(boardId, col.id, 'PR #1')
  const stopped: number[] = []
  const guides: number[] = []
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: { forget: () => {}, pause: () => {}, resume: () => {}, waitForIdle: async () => true, pump: () => {} } as never,
    breakdowns: { stop: (id: number) => stopped.push(id) } as never,
    reviewGuides: { forget: (id: number) => guides.push(id) } as never,
    finisher: { cleanup: async () => {}, removeEpicWorktree: async () => {} } as never, prs: {} as never,
    git: {} as never, exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  await api.deleteBoard(boardId)
  expect(stopped).toEqual([epic])
  expect(guides).toEqual([card])
})

test('deleteEpic removes the epic combined worktree before deleting', async () => {
  const { db, boardId } = setup()
  const epic = db.createEpic(boardId, 'e', 'd', '#000000')
  const removed: number[] = []
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: { stop: () => {} } as never,
    finisher: { removeEpicWorktree: async (id: number) => { removed.push(id) } } as never, prs: {} as never,
    git: {} as never, exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  await api.deleteEpic(epic)
  expect(removed).toEqual([epic])
  expect(db.getEpic(epic)).toBeUndefined()
})

test('startBrainstorm and answerBreakdown delegate to the breakdown session', () => {
  const { db, boardId } = setup()
  const epic = db.createEpic(boardId, 'e', 'd', '#000000')
  const started: unknown[][] = []
  const answers: unknown[][] = []
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {
      startBrainstorm: (...a: unknown[]) => started.push(a),
      answer: (...a: unknown[]) => answers.push(a)
    } as never,
    finisher: {} as never, prs: {} as never, git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  api.startBrainstorm(epic, 'fake', 'model-x')
  expect(started).toEqual([[epic, 'fake', 'model-x']])

  expect(() => api.answerBreakdown(epic, '')).toThrow(/Answer is empty/)
  expect(() => api.answerBreakdown(epic, '   ')).toThrow(/Answer is empty/)
  expect(answers).toEqual([])

  api.answerBreakdown(epic, '  use sqlite  ')
  expect(answers).toEqual([[epic, 'use sqlite', []]])
})

test('saveSettings rejects out-of-range or malformed values and drops unknown keys', () => {
  const { api, db } = setup()
  const notifications = { question: true, done: false, failed: true, finished: false, epic: true, blocked: true }
  const ok = { maxConcurrency: 2, idleTimeoutMin: 5, maxTurns: 4, maxFailureBounces: 3, binPaths: { fake: '/bin/x' }, notifications, remoteAccess: false }
  for (const bad of [{ ...ok, maxConcurrency: NaN }, { ...ok, maxConcurrency: 0 }, { ...ok, maxTurns: 1.5 },
    { ...ok, maxFailureBounces: -1 }, { ...ok, maxFailureBounces: 1.5 }, { ...ok, maxFailureBounces: 51 },
    { ...ok, maxFailureBounces: NaN }, { ...ok, maxFailureBounces: '3' }, { ...ok, binPaths: { fake: 1 } },
    { ...ok, notifications: null }, { ...ok, notifications: { ...notifications, done: 'no' } },
    { ...ok, notifications: { ...notifications, epic: 'yes' } }, { ...ok, notifications: { question: true } }, { ...ok, remoteAccess: 'yes' }, null]) {
    expect(() => api.saveSettings(bad as never)).toThrow(/Invalid settings/)
  }
  api.saveSettings({ ...ok, extra: 'x', notifications: { ...notifications, extra: true } } as never)
  expect(db.getSettings()).toEqual({ ...ok, billingModes: {} })
  api.saveSettings({ ...ok, maxFailureBounces: 0 })
  expect(db.getSettings().maxFailureBounces).toBe(0)
})

test('opening a card marks only a finished one seen; a question, a failure or a block keeps asking', () => {
  const { db, api, col, boardId } = setup()
  const id = db.createTask(boardId, col.id, 't')

  // A failure stays in the Overview when the card is opened: it leaves only by being run again or dismissed.
  db.setTaskState(id, { attention: 'failed' })
  api.seenTask(id)
  expect(db.getTask(id).attention).toBe('failed')

  // A question waits for an answer, and a blocked card waits for the environment: opening must not clear them.
  db.setTaskState(id, { attention: 'question' })
  api.seenTask(id)
  expect(db.getTask(id).attention).toBe('question')
  db.setTaskState(id, { attention: 'blocked' })
  api.seenTask(id)
  expect(db.getTask(id).attention).toBe('blocked')

  // A finished card has nothing left to ask: opening it is enough.
  db.setTaskState(id, { attention: 'done' })
  api.seenTask(id)
  expect(db.getTask(id).attention).toBeNull()
})

test('dismissing a card or an epic clears its attention mark, whatever it asks for', () => {
  const { db, api, col, boardId } = setup()
  const id = db.createTask(boardId, col.id, 't')
  for (const attention of ['question', 'failed', 'blocked', 'done'] as const) {
    db.setTaskState(id, { attention })
    api.dismissTask(id)
    expect(db.getTask(id).attention).toBeNull()
  }

  const epic = db.createEpic(boardId, 'Auth', '', '#000000')
  for (const attention of ['question', 'failed', 'done'] as const) {
    db.setEpicState(epic, { attention })
    api.dismissEpic(epic)
    expect(db.getEpic(epic)?.attention).toBeNull()
  }
  expect(() => api.dismissEpic(9999)).not.toThrow()
})

test('seenEpic marks only a finished epic seen; discardDraft clears epic attention', () => {
  const { db, api, boardId } = setup()
  const epic = db.createEpic(boardId, 'Auth', '', '#000000')
  db.setEpicState(epic, { attention: 'question' })
  api.seenEpic(epic)
  expect(db.getEpic(epic)?.attention).toBe('question')
  db.setEpicState(epic, { attention: 'done' })
  api.seenEpic(epic)
  expect(db.getEpic(epic)?.attention).toBeNull()
  expect(() => api.seenEpic(9999)).not.toThrow()

  db.setEpicDraft(epic, [{ title: 'A', description: '', blockedBy: [] }])
  db.setEpicState(epic, { attention: 'done' })
  api.discardDraft(epic)
  expect(db.getEpic(epic)).toMatchObject({ draft: null, attention: null })
})

test('openExternal forwards only http(s) links (renderer input is untrusted)', async () => {
  const opened: string[] = []
  const db = createDb(':memory:')
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: {} as never, breakdowns: {} as never, finisher: {} as never, prs: {} as never, git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {},
    openExternal: async (url: string) => { opened.push(url) }, openTerminal: async () => {}
  })

  await expect(api.openExternal('http://x')).resolves.toBeUndefined()
  await expect(api.openExternal('https://x/y?z')).resolves.toBeUndefined()
  expect(opened).toEqual(['http://x', 'https://x/y?z'])

  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'HTTPS-less', '']) {
    expect(() => api.openExternal(bad), bad).toThrow(/Only http\(s\) links can be opened/)
  }
  expect(opened).toEqual(['http://x', 'https://x/y?z'])
})

test('openTaskFile opens only viewable files inside the board checkout or the task worktree', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'baton-open-'))
  try {
    const repo = join(dir, 'repo'), worktree = join(dir, 'wt'), outside = join(dir, 'outside')
    for (const d of [repo, worktree, outside, join(repo, 'runs'), join(repo, 'folder.html')]) mkdirSync(d, { recursive: true })
    writeFileSync(join(repo, 'runs', 'index.html'), '<p>run</p>')
    writeFileSync(join(worktree, 'clip.webm'), '')
    writeFileSync(join(repo, 'evil.command'), 'rm -rf ~')
    writeFileSync(join(outside, 'secret.html'), '')
    symlinkSync(join(outside, 'secret.html'), join(repo, 'link.html'))

    const opened: string[] = []
    const { db, api } = setup({ openPath: async (p: string) => { opened.push(p) } })
    const boardId = db.createBoard('real', repo, 'main', 'fake')
    const task = db.createTask(boardId, db.getBoard(boardId).columns[1].id, 't')
    db.setTaskState(task, { worktree_path: worktree })

    await api.openTaskFile(task, join(repo, 'runs', 'index.html'))
    await api.openTaskFile(task, join(worktree, 'clip.webm'))
    expect(opened).toEqual([realpathSync(join(repo, 'runs', 'index.html')), realpathSync(join(worktree, 'clip.webm'))])

    const refused = [
      [join(outside, 'secret.html'), /inside this board/],
      [join(repo, 'link.html'), /inside this board/], // a symlink can't escape
      [join(repo, 'runs', '..', '..', 'outside', 'secret.html'), /inside this board/],
      [join(repo, 'evil.command'), /can't be opened/],
      [join(repo, 'runs'), /can't be opened/],
      [join(repo, 'folder.html'), /not a file/],
      [join(repo, 'missing.html'), /doesn't exist/],
      ['runs/index.html', /absolute/]
    ] as const
    for (const [path, error] of refused) await expect(api.openTaskFile(task, path), path).rejects.toThrow(error)
    expect(opened).toHaveLength(2)

    const other = db.createTask(boardId, db.getBoard(boardId).columns[1].id, 'no worktree')
    await expect(api.openTaskFile(other, join(worktree, 'clip.webm'))).rejects.toThrow(/inside this board/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('moveTask resets failure_bounces when moving to a different column, preserves it on same-column reorder', () => {
  const { db, api, boardId } = setup()
  const [colA, colB] = db.getBoard(boardId).columns

  const id1 = db.createTask(boardId, colA.id, 't1')
  db.createTask(boardId, colA.id, 't2')
  db.setTaskState(id1, { failure_bounces: 3 })

  // Reordering within the same column preserves failure_bounces
  api.moveTask(id1, colA.id, 1)
  expect(db.getTask(id1).failure_bounces).toBe(3)

  // Moving to a different column resets failure_bounces to 0
  api.moveTask(id1, colB.id, 0)
  expect(db.getTask(id1).failure_bounces).toBe(0)
})

test('openPrSession reuses the card on second call without spawning a second seed, and passes harness/model', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'fake')
  const colId = db.getBoard(boardId).columns[0].id
  const startAdhocCalls: number[] = []
  let createdTaskId: number | null = null

  const api = createApi({
    limits: limitsStub,
    db,
    harnesses: [fake],
    runner: {
      onEnter: () => {},
      retry: () => {},
      answer: () => {},
      stop: () => {},
      forget: () => {},
      pump: () => {},
      startAdhoc: (taskId: number) => { startAdhocCalls.push(taskId) }
    } as never,
    breakdowns: {} as never,
    finisher: {} as never,
    prs: {
      list: async () => [],
      getPrContext: async (bId: number, num: number) => {
        if (createdTaskId !== null) {
          return { task: db.getTask(createdTaskId), reused: true }
        }
        createdTaskId = db.createTask(bId, colId, `PR #${num}`, 'Seed prompt')
        db.setTaskState(createdTaskId, { pr_number: num, worktree_path: '/tmp/wt/pr-7' })
        return { task: db.getTask(createdTaskId), seedPrompt: 'Seed prompt', reused: false }
      }
    } as never,
    git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {},
    openTerminal: async () => {},
    openExternal: async () => {}
  })

  const first = await api.openPrSession(boardId, 7, 'fake', 'custom-model')
  expect(first.reused).toBe(false)
  expect(first.task.harness).toBe('fake')
  expect(first.task.model).toBe('custom-model')
  expect(startAdhocCalls).toEqual([first.task.id])

  const second = await api.openPrSession(boardId, 7, 'fake', 'other-model')
  expect(second.reused).toBe(true)
  expect(second.task.id).toBe(first.task.id)
  expect(startAdhocCalls).toHaveLength(1)
})

test('addVerifyTask: a "Verify:" card blocked by every epic task, waiting in the Ad-hoc ⚡ column', () => {
  const { api, db, boardId } = setup()
  const adhoc = db.getBoard(boardId).columns.find((c) => c.name === 'Ad-hoc')!.id // every new board has one
  const epic = db.createEpic(boardId, 'Search', '', '#000')
  expect(() => api.addVerifyTask(epic)).toThrow(/no tasks/)
  const ids = api.approveDraft(epic, [{ title: 'one', description: '', blockedBy: [] }, { title: 'two', description: '', blockedBy: [0] }], true)
  expect(ids).toHaveLength(3)
  const v = db.getTask(ids[2])
  expect(v).toMatchObject({ title: 'Verify: Search', epic_id: epic, column_id: adhoc })
  expect(v.blocked_by.sort()).toEqual([ids[0], ids[1]].sort())
  expect(v.description).toMatch(/test/i)
  expect(api.approveDraft(epic, [{ title: 'three', description: '', blockedBy: [] }])).toHaveLength(1) // verify off by default
})

type TestBreakdown = { running: boolean; events: unknown[]; error: string | null; question: string | null; mode?: 'brainstorm' | 'breakdown' }

/** API with a real DB and an in-memory breakdown map, like Breakdowns.get in production. */
function overviewSetup(initial: Record<number, TestBreakdown> = {}) {
  const breakdowns = new Map<number, TestBreakdown>(Object.entries(initial).map(([id, b]) => [Number(id), b]))
  const env = setup({
    breakdowns: { get: (epicId: number) => breakdowns.get(epicId) ?? { running: false, events: [], error: null, question: null } } as never
  })
  return { ...env, breakdowns }
}

test('listOverview puts attention rows in needs, failed and finished, exactly once each', () => {
  const { db, api, boardId, col } = overviewSetup()
  const question = db.createTask(boardId, col.id, 'asking')
  db.enqueue(question, false)
  db.setStatus(question, 'running')
  const questionRun = db.createRun({ task_id: question, column_id: col.id, harness: 'fake', model: '' })
  db.setRunSession(questionRun, 'sess-q')
  db.setRunQuestion(questionRun, 'Which color?')
  db.setTaskState(question, { attention: 'question' })

  const failed = db.createTask(boardId, col.id, 'failed')
  const failedRun = db.createRun({ task_id: failed, column_id: col.id, harness: 'fake', model: '' })
  db.finishRun(failedRun, false, 'tests failed')
  db.setTaskState(failed, { attention: 'failed' })

  const done = db.createTask(boardId, col.id, 'done')
  db.setTaskState(done, { attention: 'done' })

  const items = api.listOverview().items
  expect(items.map((i) => [i.id, i.section])).toEqual([[question, 'needs'], [failed, 'failed'], [done, 'finished']])
  expect(items[0]).toMatchObject({ kind: 'task', attention: 'question', detail: 'Which color?', live: true })
  expect(items[1]).toMatchObject({ kind: 'task', attention: 'failed', detail: 'tests failed' })
  expect(items[2]).toMatchObject({ kind: 'task', attention: 'done', detail: null })
  // The running card asking a question is not repeated in the running section.
  expect(items.filter((i) => i.kind === 'task' && i.id === question)).toHaveLength(1)
})

test('listOverview keeps running and queued cards in running with Composer-ready session metadata', () => {
  const { db, api, boardId, col } = overviewSetup()
  const running = db.createTask(boardId, col.id, 'running')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  const run = db.createRun({ task_id: running, column_id: col.id, harness: 'fake', model: 'm' })
  db.setRunSession(run, 'sess-1')
  const queued = db.createTask(boardId, col.id, 'queued')
  db.enqueue(queued, false)

  const items = api.listOverview().items
  expect(items.map((i) => [i.kind, i.id, i.section])).toEqual([
    ['task', running, 'running'],
    ['task', queued, 'running']
  ])
  const first = items[0]
  if (first.kind !== 'task') throw new Error('expected a task item')
  expect(first).toMatchObject({ live: true, column: { id: col.id }, status: 'running' })
  // session_id, question and ended_at are what the Composer needs to answer, continue or start a new session.
  expect(first.runs).toMatchObject([{ session_id: 'sess-1', question: null, ended_at: null }])
  const second = items[1]
  if (second.kind !== 'task') throw new Error('expected a task item')
  expect(second).toMatchObject({ live: false, status: 'queued' })
  expect(second.runs).toEqual([])
})

test('listOverview includes in_progress and live-session epics as active, excludes idle ones, and merges session detail', () => {
  const { db, api, boardId, breakdowns } = overviewSetup()
  const cols = db.getBoard(boardId).columns
  const epic = (title: string) => db.createEpic(boardId, title, '', '#000000')

  const inProgress = epic('In progress')
  const building = db.createTask(boardId, cols[2].id, 'building')
  const finished = db.createTask(boardId, cols.find((c) => c.is_done === 1)!.id, 'finished')
  db.updateTask(building, { epic_id: inProgress })
  db.updateTask(finished, { epic_id: inProgress })

  const ready = epic('Ready')
  db.updateTask(db.createTask(boardId, cols[0].id, 'todo'), { epic_id: ready })
  const created = epic('Created')
  const done = epic('Done')
  db.updateTask(db.createTask(boardId, cols.find((c) => c.is_done === 1)!.id, 'done task'), { epic_id: done })

  const live = epic('Live brainstorm')
  breakdowns.set(live, { running: true, events: [], error: null, question: null, mode: 'breakdown' })

  const asking = epic('Asking')
  db.updateTask(db.createTask(boardId, cols[2].id, 'ask task'), { epic_id: asking })
  db.setEpicState(asking, { attention: 'question' })
  breakdowns.set(asking, { running: false, events: [], error: null, question: 'Which scope?', mode: 'brainstorm' })

  const failing = epic('Failing')
  db.setEpicState(failing, { attention: 'failed' })
  breakdowns.set(failing, { running: false, events: [], error: 'harness crashed', question: null })

  const res = api.listOverview()
  const item = (epicId: number) => {
    const found = res.items.find((i) => i.kind === 'epic' && i.id === epicId)
    if (!found || found.kind !== 'epic') throw new Error('expected an epic item')
    return found
  }

  expect(item(inProgress)).toMatchObject({ section: 'active', status: 'in_progress', done: 1, total: 2, live: false })
  expect(item(live)).toMatchObject({ section: 'active', live: true, breakdown: { running: true, mode: 'breakdown' } })
  expect(item(asking)).toMatchObject({
    section: 'needs', attention: 'question', detail: 'Which scope?', breakdown: { question: 'Which scope?', mode: 'brainstorm' }
  })
  expect(item(failing)).toMatchObject({ section: 'failed', attention: 'failed', detail: 'harness crashed' })
  for (const excluded of [ready, created, done]) expect(res.items.some((i) => i.id === excluded), String(excluded)).toBe(false)
  expect(res.items.filter((i) => i.id === asking)).toHaveLength(1) // a live, asking epic is only in needs

  // Status and progress come from the same board columns/tasks as the Board view.
  const data = res.boards.find((b) => b.board.id === boardId)!
  expect(item(inProgress).status).toBe(deriveEpicStatus(inProgress, data.columns, data.tasks))
  const epicTasks = data.tasks.filter((t) => t.epic_id === inProgress)
  const doneColumns = new Set(data.columns.filter((c) => c.is_done === 1).map((c) => c.id))
  expect(item(inProgress).done).toBe(epicTasks.filter((t) => doneColumns.has(t.column_id)).length)
  expect(item(inProgress).total).toBe(epicTasks.length)
})

test('without a Verify or Ad-hoc ⚡ column, verify cards are refused (nothing created) until addAdhocColumn adds one', () => {
  const { api, db, boardId } = setup()
  const old = db.getBoard(boardId).columns.find((c) => c.name === 'Ad-hoc')!
  db.deleteColumn(old.id)
  const epic = db.createEpic(boardId, 'Search', '', '#000')
  const draft = [{ title: 'one', description: '', blockedBy: [] }]
  expect(() => api.approveDraft(epic, draft, true)).toThrow(/Ad-hoc/)
  expect(db.getBoard(boardId).tasks).toHaveLength(0) // checked before creating any task
  api.approveDraft(epic, draft)
  expect(() => api.addVerifyTask(epic)).toThrow(/Ad-hoc/)

  const col = api.addAdhocColumn(boardId)
  const created = db.getBoard(boardId).columns.find((c) => c.id === col)!
  expect(created).toMatchObject({ name: 'Ad-hoc', trigger: { harness: 'fake', permission: 'full' } }) // the agent the board's ⚡ columns use
  expect(db.getTask(api.addVerifyTask(epic)).column_id).toBe(col)
  expect(api.addAdhocColumn(boardId)).toBe(col) // already there: no second one
})

test('analytics API delegates to the shared query path and validates at the API boundary', () => {
  const { db, api, boardId, col } = setup()
  const task = db.createTask(boardId, col.id, 'ticket')
  const epic = db.createEpic(boardId, 'epic', '', '#000000')
  db.startUsageCollection('2026-01-01T00:00:00.000Z')
  const at = (hour: number) => ({
    observedAt: `2026-01-01T0${hour}:00:00.000Z`,
    sessionStartedAt: '2026-01-01T00:00:00.000Z',
    collectedAt: `2026-01-01T0${hour}:00:01.000Z`,
    durationMs: null
  })
  const tokens = (input: number) => ({
    input, output: 0, cache_read: 0, cache_write: 0, reasoning: 0
  })
  const base = {
    schemaVersion: 1 as const,
    event: 'usage_observation' as const,
    semantics: 'incremental' as const,
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    charge: null,
    billingBasis: 'subscription' as const,
    collection: { status: 'active' as const, coverage: 'collected' as const },
    harness: { id: 'fake', version: '1.0.0' }
  }
  db.recordUsageObservation({
    ...base,
    identity: { eventId: 'chat', sessionId: 'chat-session', runId: null, attempt: 1 },
    attribution: buildTicketChatAttribution({ boardId, taskId: task, trigger: 'column_trigger' }),
    tokens: tokens(10),
    timestamps: at(1)
  })
  db.recordUsageObservation({
    ...base,
    identity: { eventId: 'epic', sessionId: null, runId: null, attempt: 1 },
    attribution: buildEpicSessionAttribution({ boardId, epicId: epic, mode: 'brainstorm' }),
    tokens: tokens(20),
    timestamps: at(2)
  })
  db.recordUsageObservation({
    ...base,
    identity: { eventId: 'review', sessionId: 'review-session', runId: null, attempt: 1 },
    attribution: buildPrReviewAttribution({ boardId, taskId: task, prNumber: 9, prUrl: null }),
    tokens: tokens(30),
    timestamps: at(3)
  })

  const global = api.getGlobalAnalytics()
  expect(global.scope).toEqual({ kind: 'global', id: null })
  expect(global.totals.tokens.input).toBe(60)
  expect(global.activity.map((a) => a.kind)).toEqual(['ticket_chat', 'epic_session', 'pr_review'])

  expect(api.getBoardAnalytics(boardId).scope).toEqual({ kind: 'board', id: boardId })
  expect(api.getBoardAnalytics(boardId).totals.tokens.input).toBe(60)
  expect(api.getTicketAnalytics(task).scope).toEqual({ kind: 'ticket', id: task })
  expect(api.getTicketAnalytics(task).totals.tokens.input).toBe(40)
  expect(api.getChatAnalytics(task).scope).toEqual({ kind: 'chat', id: task })
  expect(api.getChatAnalytics(task).totals.tokens.input).toBe(10)
  expect(api.getChatAnalytics(task).activity.find((a) => a.kind === 'pr_review')?.observations).toBe(0)

  const grouped = api.getGlobalAnalytics({ startDate: '2026-01-01', groupBy: ['day', 'resolved_model'] })
  expect(grouped.query.dates.startInclusive).toBe('2026-01-01T00:00:00.000Z')
  expect(grouped.query.dates.endExclusive).toBeNull()
  expect(grouped.groups.map((g) => [g.groupBy, g.key])).toEqual([
    ['day', '2026-01-01'],
    ['resolved_model', 'claude-opus-4-5']
  ])
  expect(grouped.groups.every((g) => g.totals.tokens.input === 60)).toBe(true)
  expect(api.getGlobalAnalytics({ startDate: '2026-01-02' }).totals.observations).toBe(0)

  expect(() => api.getBoardAnalytics(0)).toThrow(/positive integer id/)
  expect(() => api.getTicketAnalytics(-1 as never)).toThrow(/positive integer id/)
  expect(() => api.getGlobalAnalytics({ startDate: '2026-02-30' })).toThrow(/valid UTC calendar date/)
  expect(() => api.getGlobalAnalytics({ startDate: '2026-01-02', endDate: '2026-01-01' }))
    .toThrow(/startDate must not be after endDate/)
  expect(() => api.getGlobalAnalytics({ unknown: true } as never)).toThrow(/unknown field/)
  expect(() => api.getGlobalAnalytics({ groupBy: 'bogus' as never })).toThrow(/unknown grouping/)
  expect(() => api.getGlobalAnalytics('nope' as never)).toThrow(/must be an object/)
  expect(() => api.getGlobalAnalytics(null as never)).toThrow(/must be an object/)
})

test('one listOverview response drives both sidebar badges, and the per-board counts agree with it', () => {
  const { db, api, boardId, col, breakdowns } = overviewSetup()
  const second = db.createBoard('second', '/repo2', 'main', 'fake')
  const secondCols = db.getBoard(second).columns

  // Board 1: a running card waiting on a question, a running card, a queued card, a failure and a finished card.
  const asking = db.createTask(boardId, col.id, 'asking')
  db.enqueue(asking, false)
  db.setStatus(asking, 'running')
  db.setTaskState(asking, { attention: 'question' })
  const running = db.createTask(boardId, col.id, 'running')
  db.enqueue(running, false)
  db.setStatus(running, 'running')
  const queued = db.createTask(boardId, col.id, 'queued')
  db.enqueue(queued, false)
  const failed = db.createTask(boardId, col.id, 'failed')
  db.setTaskState(failed, { attention: 'failed' })
  const done = db.createTask(boardId, col.id, 'done')
  db.setTaskState(done, { attention: 'done' })
  // Board 2: a paused epic (its question lives in memory) and an in-progress epic.
  const paused = db.createEpic(second, 'Paused epic', '', '#000000')
  db.setEpicState(paused, { attention: 'question' })
  db.updateTask(db.createTask(second, secondCols[2].id, 'building'), { epic_id: paused })
  breakdowns.set(paused, { running: false, events: [], error: null, question: 'Which scope?', mode: 'brainstorm' })
  const inProgress = db.createEpic(second, 'In progress', '', '#000000')
  db.updateTask(db.createTask(second, secondCols[2].id, 'working'), { epic_id: inProgress })

  const res = api.listOverview()
  const items = res.items
  const attention = items.filter((i) => i.attention !== null).length
  const questions = items.filter((i) => i.attention === 'question').length
  const moving = items.filter((i) => i.kind === 'task' ? i.status === 'running' || i.status === 'queued' : i.live).length

  // Both sidebar badges read these same items: attention (questions being the urgent subset) and moving work.
  expect(attention).toBe(4) // asking, failed, done, paused epic
  expect(questions).toBe(2)
  expect(moving).toBe(4) // asking (running), running, queued, live/paused epic
  expect(items.filter((i) => i.kind === 'epic' && i.id === inProgress)).toHaveLength(1) // noted, not moving

  // The per-board counts the sidebar shows add up to the unified totals: one source of truth.
  const boards = api.listBoards()
  expect(boards.reduce((n, b) => n + b.attention, 0)).toBe(attention)
  expect(boards.reduce((n, b) => n + b.questions, 0)).toBe(questions)
  expect(boards.find((b) => b.id === boardId)).toMatchObject({ attention: 3, questions: 1 })
  expect(boards.find((b) => b.id === second)).toMatchObject({ attention: 1, questions: 1 })
  // Every board's rows in the response are the rows its badge was counted from.
  for (const { board } of res.boards) {
    const own = items.filter((i) => i.board.id === board.id)
    expect(own.filter((i) => i.attention !== null).length).toBe(boards.find((b) => b.id === board.id)!.attention)
  }
})

test('a paused epic is listed once, in needs, with its live session question merged from memory', () => {
  const { db, api, boardId, breakdowns } = overviewSetup()
  const paused = db.createEpic(boardId, 'Paused', '', '#000000')
  db.updateTask(db.createTask(boardId, db.getBoard(boardId).columns[2].id, 'building'), { epic_id: paused })
  db.setEpicState(paused, { attention: 'question' })
  breakdowns.set(paused, { running: false, events: [], error: null, question: 'Which scope?', mode: 'breakdown' })

  const items = api.listOverview().items
  expect(items.filter((i) => i.id === paused && i.kind === 'epic')).toHaveLength(1)
  expect(items.find((i) => i.id === paused)).toMatchObject({
    kind: 'epic', section: 'needs', attention: 'question', detail: 'Which scope?', live: true
  })
  expect(items.filter((i) => i.section === 'active')).toHaveLength(0)
})

test('every Overview action targets an existing, argument-checked API call', () => {
  const { api } = overviewSetup()
  const calls: Record<string, unknown[]> = {
    stopTask: [1],
    stopBreakdown: [1],
    retryTask: [1],
    resumeBlockedTask: [1],
    seenTask: [1],
    seenEpic: [1],
    dismissTask: [1],
    dismissEpic: [1],
    removeWorktree: [1],
    purgeWorktrees: [1],
    answerQuestion: [1, 'Because blue', []],
    answerBreakdown: [1, 'Ship it', []],
    followUpTask: [1, 'Steer it', []],
    newTaskSession: [1, 'Try another angle', []],
    openTaskFile: [1, '/repo/runs/index.html'],
    createWorkflowFromTemplate: [1, 'qa', 'QA', { harness: 'fake', model: '' }]
  }
  for (const [name, values] of Object.entries(calls)) {
    expect(typeof (api as Record<string, unknown>)[name], name).toBe('function')
    const checks = ARGS[name as keyof Api]
    expect(checks, name).toBeDefined()
    expect(checks.length, name).toBe(values.length)
    expect(checks.every((check, i) => check(values[i])), name).toBe(true)
  }
})

test('updateColumn accepts verification routes and rejects trigger/verify/finish combinations and bad shapes', () => {
  const { api, db, col, boardId } = setup()
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  expect(() => api.updateColumn(col.id, { verify: { onSuccess: done.id, onFailure: null, extra: true } as never })).toThrow(/Invalid verification routes/)
  expect(() => api.updateColumn(col.id, { verify: { onSuccess: 'x', onFailure: null } as never })).toThrow(/Invalid verification routes/)
  api.updateColumn(col.id, { trigger: null, verify: { onSuccess: done.id, onFailure: null } })
  expect(db.getColumn(col.id)).toMatchObject({ trigger: null, verify: { onSuccess: done.id, onFailure: null } })
  expect(() => api.updateColumn(col.id, { verify: { onSuccess: 999, onFailure: null } })).toThrow(/not a column/)
  expect(() => api.updateColumn(col.id, { trigger: col.trigger })).toThrow(/both run an agent/)
  expect(() => api.updateColumn(col.id, { finish_on_enter: 1 })).toThrow(/finish cards/)
  api.updateColumn(col.id, { trigger: col.trigger, verify: null })
  expect(db.getColumn(col.id)!.verify).toBeNull()
})

test('attachments API manages task, epic, and staged photos/docs and allows attachment-only answers/steering', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[0]
  const taskId = db.createTask(boardId, col.id, 'Task')
  const epicId = db.createEpic(boardId, 'Epic', 'd', '#000000')
  const attachments = createAttachments({ db, rootDir: mkdtempSync(join(tmpdir(), 'baton-api-att-')) })

  const srcDir = mkdtempSync(join(tmpdir(), 'baton-api-src-'))
  const docPath = join(srcDir, 'spec.md')
  writeFileSync(docPath, '# Spec')

  const calls: unknown[][] = []
  const opened: string[] = []
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake], attachments,
    pickAttachments: async () => [docPath],
    runner: {
      pump: () => {}, onEnter: () => {}, forget: () => {},
      answer: (...a: unknown[]) => calls.push(['answer', ...a]),
      followUp: (...a: unknown[]) => calls.push(['followUp', ...a]),
      newSession: (...a: unknown[]) => calls.push(['newSession', ...a])
    } as never,
    breakdowns: {
      stop: () => {},
      answer: (...a: unknown[]) => calls.push(['breakdownAnswer', ...a])
    } as never,
    finisher: { cleanup: async () => {} } as never, prs: {} as never, git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async (p) => { opened.push(p) }, openExternal: async () => {}, openTerminal: async () => {}
  })

  const picked = await api.pickTaskAttachments(taskId)
  expect(picked).toHaveLength(1)
  expect(api.listTaskAttachments(taskId)).toHaveLength(1)

  const epicPhoto = api.addEpicAttachment(epicId, {
    name: 'wireframe.png',
    mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
  })
  expect(api.listEpicAttachments(epicId)).toHaveLength(1)
  expect(api.getAttachmentPreview(epicPhoto.id)).toMatch(/^data:image\/png;base64,/)
  await api.openAttachment(picked[0].id)
  expect(opened).toHaveLength(1)

  const stagedTask = api.stageAttachment('task', taskId, { name: 'err.txt', mimeType: 'text/plain', dataBase64: Buffer.from('err').toString('base64') })
  const stagedEpic = api.stageAttachment('epic', epicId, { name: 'note.txt', mimeType: 'text/plain', dataBase64: Buffer.from('note').toString('base64') })
  expect(api.listTaskAttachments(taskId)).toHaveLength(1) // staged is separate

  api.answerQuestion(taskId, '  ', [stagedTask.id])
  api.followUpTask(taskId, 'see attached', [stagedTask.id])
  api.newTaskSession(taskId, '', [stagedTask.id])
  api.answerBreakdown(epicId, '', [stagedEpic.id])
  expect(calls).toEqual([
    ['answer', taskId, '', [stagedTask.id]],
    ['followUp', taskId, 'see attached', [stagedTask.id]],
    ['newSession', taskId, '', [stagedTask.id]],
    ['breakdownAnswer', epicId, '', [stagedEpic.id]]
  ])

  expect(() => api.answerQuestion(taskId, '   ')).toThrow(/empty/)
  expect(() => api.followUpTask(taskId, '   ')).toThrow(/empty/)

  api.deleteAttachment(epicPhoto.id)
  expect(api.listEpicAttachments(epicId)).toEqual([])
})

test('moving a blocked card to another column clears its stale blocker', () => {
  const { api, db, boardId, col } = setup()
  const [colA, colB] = db.getBoard(boardId).columns
  const id = db.createTask(boardId, colA.id, 'blocked move')
  db.enqueue(id, false)
  db.setStatus(id, 'running')
  db.setStatus(id, 'blocked')
  db.setTaskState(id, {
    attention: 'blocked',
    blocker: {
      check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked', commit_sha: 'rev', exit_code: 7,
      verification_run_id: null, output_ref: null, evidence: 'refused', suggested_action: 'Resume.',
      detected_at: '2024-01-01T00:00:00Z', occurrence_count: 1, notified: true
    }
  })
  api.moveTask(id, colB.id, 0)
  expect(db.getTask(id).blocker).toBeNull()
  void col
})

test('resumeBlockedTask delegates to the runner and finishTask refuses a blocked card', () => {
  const resumed: number[] = []
  const { api, db, boardId, col } = setup({
    runner: { pump: () => {}, onEnter: () => {}, resumeBlocked: (id: number) => resumed.push(id) } as never,
    finisher: { finish: () => { throw new Error('finish should not run') } } as never
  })
  const id = db.createTask(boardId, col.id, 'blocked')
  db.enqueue(id, false)
  db.setStatus(id, 'running')
  db.setStatus(id, 'blocked')

  api.resumeBlockedTask(id)
  expect(resumed).toEqual([id])
  expect(() => api.finishTask(id)).toThrow(/environment-blocked/)
})

// --- workflows (lanes) ---

test('createTask with no workflow starts in shared Backlog; with a workflow it starts in that entry column', () => {
  const { api, db, boardId } = setup()
  const backlog = db.getBoard(boardId).columns.find((c) => c.shared_role === 'backlog')!
  const quick = api.createWorkflow(boardId, 'Quick fix', { name: 'Quick Build' })
  const plain = api.createTask(boardId, 'plain card')
  expect(db.getTask(plain)).toMatchObject({ column_id: backlog.id, workflow_id: db.getDefaultWorkflow(boardId)!.id })
  const card = api.createTask(boardId, 'quick card', '', null, quick.id)
  expect(db.getTask(card)).toMatchObject({ column_id: quick.entry_column_id, workflow_id: quick.id })
  const other = db.createBoard('o', '/other', 'main', 'fake')
  const foreign = api.createWorkflow(other, 'Other', { name: 'Other entry' })
  expect(() => api.createTask(boardId, 'foreign', '', null, foreign.id)).toThrow(/not on this board/)
})

test('approveDraft without a workflow keeps Backlog placement; with one it creates every task in that entry column', () => {
  const { api, db, boardId } = setup()
  const backlog = db.getBoard(boardId).columns.find((c) => c.shared_role === 'backlog')!
  const quick = api.createWorkflow(boardId, 'Quick fix', { name: 'Quick Build' })
  const epic = db.createEpic(boardId, 'Epic', '', '#000000')
  const plain = api.approveDraft(epic, [{ title: 'one', description: '', blockedBy: [] }, { title: 'two', description: '', blockedBy: [0] }])
  expect(plain.map((id) => db.getTask(id).column_id)).toEqual([backlog.id, backlog.id])
  expect(plain.map((id) => db.getTask(id).workflow_id)).toEqual([db.getDefaultWorkflow(boardId)!.id, db.getDefaultWorkflow(boardId)!.id])
  const quickIds = api.approveDraft(epic, [{ title: 'three', description: '', blockedBy: [] }, { title: 'four', description: '', blockedBy: [] }], false, quick.id)
  expect(quickIds.map((id) => db.getTask(id).column_id)).toEqual([quick.entry_column_id, quick.entry_column_id])
  expect(quickIds.map((id) => db.getTask(id).workflow_id)).toEqual([quick.id, quick.id])
  const other = db.createBoard('o', '/other', 'main', 'fake')
  const foreign = api.createWorkflow(other, 'Other', { name: 'Other entry' })
  expect(() => api.approveDraft(epic, [{ title: 'x', description: '', blockedBy: [] }], false, foreign.id)).toThrow(/another board/)
})

test('moveTask from Backlog assigns the destination lane; moving to Done preserves it', () => {
  const { api, db, boardId } = setup()
  const cols = db.getBoard(boardId).columns
  const quick = api.createWorkflow(boardId, 'Quick fix', { name: 'Quick Build' })
  const task = api.createTask(boardId, 'quick card')
  api.moveTask(task, quick.entry_column_id, 0)
  expect(db.getTask(task)).toMatchObject({ column_id: quick.entry_column_id, workflow_id: quick.id })
  api.moveTask(task, cols.find((c) => c.is_done)!.id, 0)
  expect(db.getTask(task)).toMatchObject({ workflow_id: quick.id })
})

test('script columns select known non-preflight scripts and cannot silently fall back to all', () => {
  const { api, db, boardId } = setup()
  const scripts = [
    verificationCheck({ id: 'lint', name: 'Lint', args: ['run', 'lint'] }),
    verificationCheck({ id: 'unit', name: 'Unit', args: ['test'] }),
    verificationCheck({ id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], preflight: true })
  ]
  expect(api.updateBoardScripts(boardId, { scripts_required: 1, scripts })).toEqual({ scripts_required: 1, scripts })
  expect(db.getBoard(boardId).board.scripts).toEqual(scripts)

  const column = db.getBoard(boardId).columns.find((c) => c.name === 'Build')!
  api.updateColumn(column.id, { trigger: null, script: { scriptIds: ['lint'], onSuccess: null, onFailure: null } })
  expect(db.getColumn(column.id)!.script).toEqual({ scriptIds: ['lint'], onSuccess: null, onFailure: null })

  const bad = (scriptIds: string[]) =>
    expect(() => api.updateColumn(column.id, { script: { scriptIds, onSuccess: null, onFailure: null } }))
  bad(['missing']).toThrow(/not configured/)
  bad(['docker']).toThrow(/preflight/)
  bad(['lint', 'lint']).toThrow(/Duplicate/)
  // Removing a script an explicit selection still references is refused, never turned into "run all".
  expect(() => api.updateBoardScripts(boardId, { scripts_required: 1, scripts: [scripts[1], scripts[2]] }))
    .toThrow(/Column "Build" uses script "lint"/)
})

test('listSearchResults returns grouped ticket, session, artifact, and epic matches', () => {
  const { api, db, col, boardId } = setup()
  const taskId = api.createTask(boardId, col.id, 'Implement search', 'Fast trigram lookup')
  const runId = db.createRun({ task_id: taskId, column_id: col.id, harness: 'fake', model: '' })
  db.appendEvent(runId, { kind: 'turn_end', ok: true, response: 'Indexed folded conversation turns.\n[DONE]' })
  db.saveArtifact({ task_id: taskId, run_id: runId, column_id: col.id, name: 'plan.md', content: 'Trigram virtual table design' })
  const epicId = api.createEpic(boardId, 'Search UX', 'Command palette')

  expect(api.listSearchResults('conversation', { boardId })).toMatchObject([
    { kind: 'task', taskId, hits: [{ kind: 'session', runId }] }
  ])
  expect(api.listSearchResults('Command palette', { boardId })).toMatchObject([
    { kind: 'epic', epicId }
  ])
})
