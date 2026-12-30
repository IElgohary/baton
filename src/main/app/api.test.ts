import type { VerificationCheck } from '../../shared/verification/types'
const verificationCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: { CI: '1' },
  required: true, preflight: false, timeoutSeconds: 60, ...patch
})

import { createPrs } from '../review/prs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { createApi, type Api } from './api'
import { createAttachments } from '../attachments/attachments'
import { createDb } from './db'
import { buildEpicSessionAttribution, buildPrReviewAttribution, buildTicketChatAttribution } from '../../shared/usage/observations'
import { deriveEpicStatus } from '../../shared/epics/epicStatus'
import { ARGS } from './ipc-args'
import { fake } from '../../../test/fake-harness'
import type { Harness } from '../harnesses/types'

/** The limits service is not what these validation tests exercise. */
const limitsStub = {
  snapshot: () => ({ harnesses: [], limits: [] }),
  refresh: async () => { throw new Error('not used') },
  refreshAll: async () => ({ harnesses: [], limits: [] })
} as never

/** API with real DB and stubbed side effects: enough to test input validation. */
function setup(o: Partial<Parameters<typeof createApi>[0]> = {}) {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never, prs: {} as never,
    git: { assertBranch: async (_r: string, n: string) => { if (n !== 'main') throw new Error('bad') } } as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {},
    ...o
  })
  return { db, api, col: db.getBoard(boardId).columns[1], boardId }
}

/** API with a real DB and the real PR service, but a fake gh runner. */
function setupWithPrs(db: ReturnType<typeof createDb>, prs: ReturnType<typeof createPrs>) {
  return createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: {} as never, breakdowns: {} as never, finisher: {} as never, prs, git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
}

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

test('updateBaseBranch refuses names that are not real branches', async () => {
  const { api, db, boardId } = setup()
  await expect(api.updateBaseBranch(boardId, '--output=/tmp/x')).rejects.toThrow()
  await api.updateBaseBranch(boardId, ' main ')
  expect(db.getBoard(boardId).board.base_branch).toBe('main')
})

test('updateColumn and updateTask persist temperature, keeping 0, and reject invalid values without changing anything', async () => {
  const { api, db, col, boardId } = setup()
  const t = { harness: 'fake', model: '', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null }
  api.updateColumn(col.id, { trigger: { ...t, temperature: 0 } })
  expect(db.getColumn(col.id)?.trigger?.temperature).toBe(0)
  const id = db.createTask(boardId, col.id, 't')
  await api.updateTask(id, { temperature: 0 })
  expect(db.getTask(id).temperature).toBe(0)
  await api.updateTask(id, { temperature: 0.7 })
  expect(db.getTask(id).temperature).toBe(0.7)
  await api.updateTask(id, { temperature: null })
  expect(db.getTask(id).temperature).toBeNull()

  expect(() => api.updateColumn(col.id, { trigger: { ...t, temperature: 3 } as never })).toThrow(/Invalid temperature/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, runners: [{ harness: 'fake', model: '', prompt: 'x', temperature: -0.1 }] } as never })).toThrow(/Invalid temperature/)
  expect(db.getColumn(col.id)?.trigger?.temperature).toBe(0)
  await expect(api.updateTask(id, { temperature: 2.5 as never })).rejects.toThrow(/Invalid temperature/)
  await expect(api.updateTask(id, { temperature: '0.1' as never })).rejects.toThrow(/Invalid temperature/)
  expect(db.getTask(id).temperature).toBeNull()
})

test('updateColumn and updateTask persist effort and reject invalid values without changing anything', async () => {
  const { api, db, col, boardId } = setup()
  const t = { harness: 'fake', model: '', prompt: 'go', permission: 'read' as const, onSuccess: null, onFailure: null }
  api.updateColumn(col.id, { trigger: { ...t, effort: 'high' } })
  expect(db.getColumn(col.id)?.trigger?.effort).toBe('high')
  const id = db.createTask(boardId, col.id, 't')
  await api.updateTask(id, { effort: 'low' })
  expect(db.getTask(id).effort).toBe('low')
  await api.updateTask(id, { effort: '' })
  expect(db.getTask(id).effort).toBeNull()

  expect(() => api.updateColumn(col.id, { trigger: { ...t, effort: '--foo' } as never })).toThrow(/Invalid effort/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, runners: [{ harness: 'fake', model: '', prompt: 'x', effort: 'a b' }] } as never })).toThrow(/Invalid effort/)
  expect(db.getColumn(col.id)?.trigger?.effort).toBe('high')
  await expect(api.updateTask(id, { effort: '--foo' })).rejects.toThrow(/Invalid effort/)
  await expect(api.updateTask(id, { effort: 42 as never })).rejects.toThrow(/Invalid effort/)
  expect(db.getTask(id).effort).toBeNull()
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
  api.startBrainstorm(epic, 'fake', 'model-x', 'high')
  expect(started).toEqual([[epic, 'fake', 'model-x', undefined], [epic, 'fake', 'model-x', 'high']])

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
  expect(db.getSettings()).toEqual({ ...ok, billingModes: {}, browserEnabled: true })
  api.saveSettings({ ...ok, maxFailureBounces: 0 })
  expect(db.getSettings().maxFailureBounces).toBe(0)
})

test('saveSettings accepts the browser toggle and preserves it for legacy callers', () => {
  const { api } = setup()
  const { browserEnabled, ...legacy } = api.getSettings()
  expect(browserEnabled).toBe(true) // setup saves a legacy row without the field
  api.saveSettings({ ...legacy, browserEnabled: false })
  expect(api.getSettings().browserEnabled).toBe(false)
  api.saveSettings(legacy)
  expect(api.getSettings().browserEnabled).toBe(false)
  expect(() => api.saveSettings({ ...legacy, browserEnabled: 'false' } as never)).toThrow(/Invalid settings/)
  api.saveSettings({ ...legacy, browserEnabled: true })
  expect(api.getSettings().browserEnabled).toBe(true)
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
    const attachments = createAttachments({ db: createDb(':memory:'), rootDir: join(dir, 'attachments') })
    const { db, api } = setup({ attachments, openPath: async (p: string) => { opened.push(p) } })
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

    mkdirSync(attachments.dirForTask(task), { recursive: true })
    const report = join(attachments.dirForTask(task), 'index.html')
    writeFileSync(report, '<p>QA run</p>')
    await api.openTaskFile(task, report) // the card's own files folder

    const other = db.createTask(boardId, db.getBoard(boardId).columns[1].id, 'no worktree')
    await expect(api.openTaskFile(other, join(worktree, 'clip.webm'))).rejects.toThrow(/inside this board/)
    await expect(api.openTaskFile(other, report)).rejects.toThrow(/inside this board/)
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

  const first = await api.openPrSession(boardId, 7, 'fake', 'custom-model', 'high')
  expect(first.reused).toBe(false)
  expect(first.task.harness).toBe('fake')
  expect(first.task.model).toBe('custom-model')
  expect(first.task.effort).toBe('high')
  expect(startAdhocCalls).toEqual([first.task.id])

  // A reused card keeps what it was opened with: the effort passed now is not applied.
  const second = await api.openPrSession(boardId, 7, 'fake', 'other-model', 'low')
  expect(second.reused).toBe(true)
  expect(second.task.id).toBe(first.task.id)
  expect(second.task.effort).toBe('high')
  expect(startAdhocCalls).toHaveLength(1)
})

test('openPrSession without an effort saves none on the new card', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'fake')
  const colId = db.getBoard(boardId).columns[0].id
  const api = createApi({
    limits: limitsStub,
    db,
    harnesses: [fake],
    runner: { onEnter: () => {}, retry: () => {}, answer: () => {}, stop: () => {}, forget: () => {}, pump: () => {}, startAdhoc: () => {} } as never,
    breakdowns: {} as never,
    finisher: {} as never,
    prs: {
      list: async () => [],
      getPrContext: async (_bId: number, num: number) => {
        const task = db.getTask(db.createTask(boardId, colId, `PR #${num}`, 'Seed prompt'))
        return { task, seedPrompt: 'Seed prompt', reused: false }
      }
    } as never,
    git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {},
    openTerminal: async () => {},
    openExternal: async () => {}
  })
  const { task } = await api.openPrSession(boardId, 9, 'fake', 'custom-model')
  expect(db.getTask(task.id)).toMatchObject({ harness: 'fake', model: 'custom-model', effort: null })
})

test('an epic context card can stage follow-up tasks for approval', () => {
  const { api, db, boardId } = setup({ breakdowns: { get: () => ({ running: false, question: null }) } as never })
  const epicId = db.createEpic(boardId, 'Search', 'Find archived cards', '#000')
  const backlog = db.getBoard(boardId).columns.find((c) => c.shared_role === 'backlog')!
  const cardId = db.createTask(boardId, backlog.id, 'Epic context: Search', '', undefined, epicId)
  expect(() => api.reviewEpicTasksFromCard(cardId)).toThrow(/no usable/)

  const proposal = [{ title: 'Test archived search', description: 'Find a hidden card by title', blockedBy: [] }]
  const runId = db.createRun({ task_id: cardId, column_id: backlog.id, harness: 'fake', model: '' })
  db.saveArtifact({ task_id: cardId, run_id: runId, column_id: backlog.id, name: 'tasks.json', content: JSON.stringify(proposal) })
  expect(api.reviewEpicTasksFromCard(cardId)).toBe(epicId)
  expect(db.getEpic(epicId)?.draft).toEqual(proposal)
  expect(db.getBoard(boardId).tasks).toHaveLength(1)
  expect(() => api.reviewEpicTasksFromCard(cardId)).toThrow(/existing epic draft/)
  const [followUp] = api.approveDraft(epicId, db.getEpic(epicId)!.draft!)
  expect(db.getTask(followUp)).toMatchObject({ epic_id: epicId, column_id: backlog.id, title: proposal[0].title })
})

test('approving several cards also creates the card that combines them; later cards join it until it is finished', async () => {
  const entered: number[] = []
  const { api, db, boardId } = setup({ runner: { pump: () => {}, onEnter: (id: number) => { entered.push(id) } } as never })
  const draft = (...titles: string[]) => titles.map((title) => ({ title, description: '', blockedBy: [] as number[] }))
  const epic = db.createEpic(boardId, 'Search', '', '#000')
  const combined = () => db.getBoard(boardId).tasks.filter((t) => t.uses_epic_context).sort((a, b) => a.id - b.id)

  const [one] = api.approveDraft(epic, draft('one'), true)
  expect(combined()).toEqual([]) // a single card needs no combining
  const [two] = api.approveDraft(epic, draft('two'), true)
  expect(combined()).toMatchObject([{ title: 'Combined: Search', blocked_by: [one, two] }])
  const first = combined()[0].id

  // It already combined; a card added by any route makes it combine again.
  db.setTaskState(first, { merge_base: 'sha' })
  entered.length = 0
  const [three] = api.approveDraft(epic, draft('three'), true)
  expect(entered).toEqual([three, first])
  const four = api.createTask(boardId, db.getBoard(boardId).columns[0].id, 'four', '', epic)
  const five = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'five')
  await api.updateTask(five, { epic_id: epic })
  expect(combined()).toMatchObject([{ blocked_by: [one, two, three, four, five], merge_base: null, auto_start: 0 }])

  // A follow-up that builds on the combined card can't feed it: a new card combines everything.
  const number = db.getTask(first).number
  const [six] = api.approveDraft(epic, [{ title: 'six', description: '', blockedBy: [], blockedByCards: [number] }], true)
  expect(combined()).toHaveLength(2)
  expect(combined()[0].blocked_by).not.toContain(six)
  expect(combined()[1].blocked_by).toEqual([one, two, first, three, four, five, six].sort((a, b) => a - b))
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

test('approveDraft parks every task in Backlog, or starts them in the chosen or default workflow', () => {
  const { api, db, boardId } = setup()
  const backlog = db.getBoard(boardId).columns.find((c) => c.shared_role === 'backlog')!
  const fallback = db.getDefaultWorkflow(boardId)!
  const quick = api.createWorkflow(boardId, 'Quick fix', { name: 'Quick Build' })
  const draft = [{ title: 'one', description: '', blockedBy: [] }, { title: 'two', description: '', blockedBy: [0], workflow: quick.id }]
  const placed = (start?: boolean, workflowId?: number) => api.approveDraft(db.createEpic(boardId, 'Epic', '', '#000000'), draft, start, workflowId)
    .map((id) => db.getTask(id)).map((t) => [t.column_id, t.workflow_id])
  expect(placed()).toEqual([[backlog.id, fallback.id], [backlog.id, quick.id]])
  expect(placed(true)).toEqual([[fallback.entry_column_id, fallback.id], [quick.entry_column_id, quick.id]])
  expect(placed(true, quick.id)).toEqual([[quick.entry_column_id, quick.id], [quick.entry_column_id, quick.id]])
  const foreign = api.createWorkflow(db.createBoard('o', '/other', 'main', 'fake'), 'Other', { name: 'Other entry' })
  expect(() => placed(true, foreign.id)).toThrow(/another board/)
})

test('approveDraft: a task with its own workflow starts there; the others follow the approval choice', () => {
  const { api, db, boardId } = setup()
  const fallback = db.getDefaultWorkflow(boardId)!
  const qa = api.createWorkflow(boardId, 'QA', { name: 'Write tests' })
  const epic = db.createEpic(boardId, 'Epic', '', '#000000')
  const ids = api.approveDraft(epic, [
    { title: 'code', description: '', blockedBy: [] },
    { title: '', description: 'blank rows are dropped', blockedBy: [], workflow: 999 },
    { title: 'tests', description: '', blockedBy: [0], workflow: qa.id }
  ], true)
  expect(ids.map((id) => db.getTask(id))).toMatchObject([
    { column_id: fallback.entry_column_id, workflow_id: fallback.id, blocked_by: [] },
    { column_id: qa.entry_column_id, workflow_id: qa.id, blocked_by: [ids[0]] }
  ])
  const [plain, own] = api.approveDraft(epic, [
    { title: 'follows', description: '', blockedBy: [] }, { title: 'own', description: '', blockedBy: [], workflow: fallback.id }
  ], true, qa.id)
  expect(db.getTask(plain)).toMatchObject({ column_id: qa.entry_column_id, workflow_id: qa.id })
  expect(db.getTask(own)).toMatchObject({ column_id: fallback.entry_column_id, workflow_id: fallback.id })
})

test('approveDraft names every task with an unknown workflow and creates nothing', () => {
  const { api, db, boardId } = setup()
  const foreign = api.createWorkflow(db.createBoard('o', '/other', 'main', 'fake'), 'Other', { name: 'Other entry' })
  const epic = db.createEpic(boardId, 'Epic', '', '#000000')
  const draft = [
    { title: 'fine', description: '', blockedBy: [] },
    { title: 'deleted', description: '', blockedBy: [], workflow: 999 },
    { title: 'other board', description: '', blockedBy: [], workflow: foreign.id },
    { title: 'a name', description: '', blockedBy: [], workflow: 'QA' }
  ]
  db.setEpicDraft(epic, draft)
  db.setEpicState(epic, { attention: 'done' })
  expect(() => api.approveDraft(epic, draft, true)).toThrow(/"deleted", "other board", "a name"/)
  expect(db.getBoard(boardId).tasks).toEqual([])
  expect(db.getEpic(epic)).toMatchObject({ draft, attention: 'done' })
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







/* ---------------------------------------------------------------------------------------------------------
 * listHarnesses: effort levels for installed and uninstalled harnesses
 * ------------------------------------------------------------------------------------------------------ */

/** A harness with static effort levels and a probe that reports a version, sign-in and one model. */
function effortHarness(o: Partial<Harness> = {}): Harness {
  return {
    id: 'eff', name: 'Eff', bin: 'eff', loginArgs: [],
    efforts: ['low', 'medium'],
    probe: async () => ({ version: '1.0', loggedIn: true, detail: 'ok', models: ['m1'] }),
    sessionArgs: () => [],
    parser: () => ({ line: () => [] }),
    ...o
  }
}
const OK = { code: 0, stdout: '', stderr: '' }

test('listHarnesses: an uninstalled harness still reports the adapter’s levels, or its note', async () => {
  const { api } = setup({
    harnesses: [effortHarness(), effortHarness({ id: 'noeff', efforts: undefined, effortNote: 'It has no effort setting.' })],
    resolveBin: () => null
  })
  const [levels, none] = await api.listHarnesses()
  expect(levels).toMatchObject({ id: 'eff', path: null, authDetail: 'Not installed', efforts: ['low', 'medium'] })
  expect(levels.modelEfforts).toBeUndefined()
  expect(none.efforts).toBeUndefined()
  expect(none.effortNote).toBe('It has no effort setting.')
})

test('listHarnesses: an installed CLI’s own levels win, per-model levels pass through', async () => {
  const h = effortHarness({
    probe: async () => ({ version: '1', loggedIn: true, detail: '', models: ['m1', 'm2'], efforts: ['low', 'xhigh', 'ultra'], modelEfforts: { m1: ['low', 'xhigh'], m2: [] } })
  })
  const { api } = setup({ harnesses: [h], resolveBin: () => '/bin/eff', exec: async () => OK })
  const [info] = await api.listHarnesses()
  expect(info).toMatchObject({ path: '/bin/eff', efforts: ['low', 'xhigh', 'ultra'], modelEfforts: { m1: ['low', 'xhigh'], m2: [] } })
})

test('listHarnesses: an installed CLI that reports no levels falls back to the adapter’s list', async () => {
  const { api } = setup({ harnesses: [effortHarness()], resolveBin: () => '/bin/eff', exec: async () => OK })
  const [info] = await api.listHarnesses()
  expect(info.efforts).toEqual(['low', 'medium'])
  expect(info.modelEfforts).toBeUndefined()
  const empty = setup({ harnesses: [effortHarness({ probe: async () => ({ version: null, loggedIn: true, detail: '', models: [], efforts: [] }) })], resolveBin: () => '/bin/eff' })
  expect((await empty.api.listHarnesses())[0].efforts).toEqual(['low', 'medium'])
})

test('listHarnesses: the probe gets an RPC runner bound to the installed binary, or the injected one', async () => {
  const calls: unknown[] = []
  const h = effortHarness({
    probe: async (_run, rpc) => {
      await rpc!(['--mode', 'rpc'], ['{}'], { timeoutMs: 5 })
      return { version: null, loggedIn: true, detail: '', models: [] }
    }
  })
  const { api } = setup({
    harnesses: [h], resolveBin: () => '/bin/eff',
    runRpc: async (bin, args, lines, opts) => (calls.push({ bin, args, lines, opts }), OK)
  })
  await api.listHarnesses()
  expect(calls).toEqual([{ bin: '/bin/eff', args: ['--mode', 'rpc'], lines: ['{}'], opts: { timeoutMs: 5 } }])
})

test('openPrSession and createWorkflowFromTemplate refuse an effort that is not a plain word', async () => {
  const { db, api, boardId } = setup()
  await expect(api.openPrSession(boardId, 7, 'fake', 'm', '--foo')).rejects.toThrow(/Invalid effort/)
  const before = db.getBoard(boardId).columns.length
  expect(() => api.createWorkflowFromTemplate(boardId, 'qa', 'Bad', { harness: 'fake', model: '', effort: 'a b' })).toThrow(/Invalid effort/)
  expect(db.getBoard(boardId).columns.length).toBe(before)
})

test('createWorkflowFromTemplate saves the effort on the AGENTS.md card only, and the stages get none', () => {
  const { db, api, boardId } = setup()
  const { workflow, agentsMdTask } = api.createWorkflowFromTemplate(boardId, 'qa', 'QA effort', { harness: 'fake', model: 'big', effort: 'high' })
  expect(db.getTask(agentsMdTask!).effort).toBe('high')
  const stages = db.getBoard(boardId).columns.filter((c) => c.workflow_id === workflow.id && c.trigger)
  expect(stages.length).toBeGreaterThan(0)
  for (const c of stages) {
    expect(c.trigger!.effort || '').toBe('')
    for (const r of c.trigger!.runners ?? []) expect(r.effort || '').toBe('')
  }

  const plain = api.createWorkflowFromTemplate(boardId, 'default', 'No effort', { harness: 'fake', model: '' })
  expect(db.getTask(plain.agentsMdTask!).effort).toBeNull()
})

test('addHarness, renameHarness, and removeHarness manage added Claude harnesses with name and in-use rules', async () => {
  const { harnesses: liveHarnesses, unregisterAdded } = await import('../harnesses/index')
  const { existsSync } = await import('node:fs')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const dir = mkdtempSync(join(tmpdir(), 'baton-api-harness-'))
  const userData = join(dir, 'userData')
  const db = createDb(join(dir, 'b.db'))
  const removedLimits: string[] = []
  const api = createApi({
    db,
    harnesses: liveHarnesses,
    userData,
    limits: {
      refresh: async () => { throw new Error('unused') },
      refreshAll: async () => ({ harnesses: [], shared: [], limits: [] }),
      snapshot: () => ({ harnesses: [], shared: [], limits: [] }),
      remove: (id: string) => { removedLimits.push(id) }
    },
    runner: { pump: () => {}, onEnter: () => {}, forget: () => {} } as never,
    breakdowns: { stop: () => {} } as never,
    finisher: { cleanup: async () => {} } as never,
    prs: {} as never,
    git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    resolveBin: () => null,
    pickDirectory: async () => null,
    openPath: async () => {},
    openExternal: async () => {},
    openTerminal: async () => {}
  })

  const createdIds: string[] = []
  try {
    const workId = await api.addHarness('claude', '  Work  ')
    const personalId = await api.addHarness('claude', 'Personal')
    createdIds.push(workId, personalId)

    expect(workId).toMatch(/^claude-[0-9a-f]{8}$/)
    expect(personalId).toMatch(/^claude-[0-9a-f]{8}$/)
    expect(workId).not.toBe(personalId)
    expect(existsSync(join(userData, 'harnesses', workId))).toBe(true)

    const list = await api.listHarnesses()
    const builtIns = list.slice(0, 4)
    const added = list.slice(4)
    expect(builtIns.every((h) => h.added === false)).toBe(true)
    expect(added.map((h) => ({ id: h.id, name: h.name, added: h.added }))).toEqual([
      { id: workId, name: 'Work', added: true },
      { id: personalId, name: 'Personal', added: true }
    ])

    // Name & type validation
    await expect(api.addHarness('claude', '')).rejects.toThrow('Name cannot be empty')
    await expect(api.addHarness('claude', '   ')).rejects.toThrow('Name cannot be empty')
    await expect(api.addHarness('claude', 'a'.repeat(41))).rejects.toThrow('Name must be 40 characters or fewer')
    await expect(api.addHarness('claude', 'claude code')).rejects.toThrow('A harness named "Claude Code" already exists')
    await expect(api.addHarness('claude', 'work')).rejects.toThrow('A harness named "Work" already exists')
    await expect(api.addHarness('codex', 'X')).rejects.toThrow('Unknown harness type')

    const maxNameId = await api.addHarness('claude', 'a'.repeat(40))
    createdIds.push(maxNameId)
    expect((await api.listHarnesses()).find((h) => h.id === maxNameId)?.name).toBe('a'.repeat(40))

    // Built-ins and unknown IDs cannot be renamed or removed
    await expect(api.renameHarness('claude', 'Other')).rejects.toThrow('Built-in harnesses cannot be renamed')
    await expect(api.removeHarness('claude')).rejects.toThrow('Built-in harnesses cannot be removed')
    await expect(api.renameHarness('claude-00000000', 'Other')).rejects.toThrow(/not found/)
    await expect(api.removeHarness('claude-00000000')).rejects.toThrow(/not found/)

    // Case-only rename is allowed, and regular rename preserves id + trigger validity
    await api.renameHarness(workId, 'work')
    expect((await api.listHarnesses()).find((h) => h.id === workId)?.name).toBe('work')
    await api.renameHarness(workId, 'Company')
    expect((await api.listHarnesses()).find((h) => h.id === workId)?.name).toBe('Company')

    // In-use checks: column trigger, runner group, card override, deduplicated board names
    const alphaId = db.createBoard('Alpha', '/tmp/alpha', 'main', 'claude')
    const betaId = db.createBoard('Beta', '/tmp/beta', 'main', 'claude')
    const alphaCols = db.getBoard(alphaId).columns
    const betaCols = db.getBoard(betaId).columns
    const alphaBuild = alphaCols.find((c) => c.trigger)!
    const betaBuild = betaCols.find((c) => c.trigger)!
    const alphaBacklog = alphaCols.find((c) => c.shared_role === 'backlog')!

    // Validating a column trigger with the renamed harness id succeeds
    api.updateColumn(alphaBuild.id, {
      trigger: { ...alphaBuild.trigger!, harness: workId }
    })
    // Runner group on Beta
    api.updateColumn(betaBuild.id, {
      trigger: {
        ...betaBuild.trigger!,
        runners: [{ harness: workId, model: '', prompt: 'Review' }]
      }
    })
    // Card override also on Alpha (should still list Alpha only once)
    const cardId = db.createTask(alphaId, alphaBacklog.id, 'Task')
    db.updateTask(cardId, { harness: workId })

    await expect(api.removeHarness(workId)).rejects.toThrow(
      '"Company" is used by boards: Alpha, Beta. Change those columns and cards first.'
    )

    // Clear uses and remove
    api.updateColumn(alphaBuild.id, { trigger: { ...alphaBuild.trigger!, harness: 'claude' } })
    api.updateColumn(betaBuild.id, { trigger: { ...betaBuild.trigger!, harness: 'claude', runners: undefined } })
    db.updateTask(cardId, { harness: null })

    await api.removeHarness(workId)
    expect(removedLimits).toContain(workId)
    expect(existsSync(join(userData, 'harnesses', workId))).toBe(false)
    expect((await api.listHarnesses()).some((h) => h.id === workId)).toBe(false)
  } finally {
    for (const id of createdIds) unregisterAdded(id)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('listEpicSessions and getEpicSession return sessions newest first with ordered events and artifacts', () => {
  const { db, api, boardId } = setup()
  const epicId = db.createEpic(boardId, 'History epic', 'desc', '#6366f1')
  expect(api.listEpicSessions(epicId)).toEqual([])
  expect(api.getEpicSession(999999)).toBeUndefined()

  const firstId = db.createEpicSession(epicId, 'brainstorm', 'fake', 'm1')
  db.addEpicSessionEvent(firstId, { kind: 'text', text: 'First question?' })
  db.addEpicSessionEvent(firstId, { kind: 'user', text: 'User answer' })
  db.addEpicSessionArtifact(firstId, 'epic.md', '# Draft 1')
  db.addEpicSessionArtifact(firstId, 'epic.md', '# Draft 2')
  db.setEpicSessionStatus(firstId, 'done')

  const secondId = db.createEpicSession(epicId, 'breakdown', 'fake', 'm2')
  db.addEpicSessionEvent(secondId, { kind: 'text', text: 'Breaking down' })
  db.addEpicSessionArtifact(secondId, 'tasks.json', '[{"title":"Task 1"}]')
  db.setEpicSessionStatus(secondId, 'done')

  const list = api.listEpicSessions(epicId)
  expect(list.map((s) => [s.id, s.mode, s.status, s.event_count])).toEqual([
    [secondId, 'breakdown', 'done', 1],
    [firstId, 'brainstorm', 'done', 2],
  ])

  const firstDetail = api.getEpicSession(firstId)!
  expect(firstDetail.events).toEqual([
    { kind: 'text', text: 'First question?' },
    { kind: 'user', text: 'User answer' },
  ])
  expect(firstDetail.artifacts.map((a) => [a.name, a.content])).toEqual([
    ['epic.md', '# Draft 1'],
    ['epic.md', '# Draft 2'],
  ])
})

test('saveEpicDesign forces user author, stores change note, and lists/fetches versions', () => {
  const { db, api, boardId } = setup()
  const epicId = db.createEpic(boardId, 'Design epic', '', '#6366f1')

  expect(api.listEpicDesignVersions(epicId)).toEqual([])
  expect(api.getEpicDesignVersion(epicId, 1)).toBeNull()
  expect(() => api.saveEpicDesign(epicId, '   ')).toThrow(/empty/i)

  const v1 = api.saveEpicDesign(epicId, '## Context and problem\n\nFirst draft', 'initial')
  const v2 = api.saveEpicDesign(epicId, '## Context and problem\n\nSecond draft')

  expect(v1).toMatchObject({ epic_id: epicId, version: 1, author: 'user', change_note: 'initial', session_id: null })
  expect(v2).toMatchObject({ epic_id: epicId, version: 2, author: 'user', change_note: '', session_id: null })
  expect(api.listEpicDesignVersions(epicId).map((v) => v.version)).toEqual([2, 1])
  expect(api.getEpicDesignVersion(epicId, 1)?.content).toBe('## Context and problem\n\nFirst draft')
  expect(api.getEpicDesignVersion(epicId, 2)?.content).toBe('## Context and problem\n\nSecond draft')
})

const browserActions = () => ({
  getState: vi.fn(() => ({ tabs: [] })),
  newTab: vi.fn(() => 1),
  closeTab: vi.fn(),
  selectTab: vi.fn(),
  navigate: vi.fn(async () => {}),
  back: vi.fn(),
  forward: vi.fn(),
  reload: vi.fn(),
  view: vi.fn<NonNullable<Parameters<typeof createApi>[0]['browsers']>['view']>()
})

test('desktop browser API delegates card state and tab operations', async () => {
  const browsers = { ...browserActions(), destroy: vi.fn(async () => {}) }
  const { db, api, boardId, col } = setup({ browsers })
  try {
    const id = db.createTask(boardId, col.id, 'Browse')
    expect(api.getBrowserState(id)).toEqual({ tabs: [] })
    expect(browsers.getState).toHaveBeenCalledWith(id)
    expect(api.browserNewTab(id)).toBe(1)
    await api.browserNavigate(1, 'https://example.com')
    expect(browsers.navigate).toHaveBeenCalledWith(1, 'https://example.com')
    api.browserSelectTab(1)
    expect(browsers.selectTab).toHaveBeenCalledWith(1)
    api.browserCloseTab(1)
    expect(browsers.closeTab).toHaveBeenCalledWith(1)
  } finally {
    db.close()
  }
})

test('browser teardown follows archive and deletion, while finish and worktree removal preserve browsers', async () => {
  const destroyed: number[] = []
  const { db, api, boardId, col } = setup({
    runner: {
      forget: () => {}, waitForIdle: async () => {}, pause: () => {}, resume: () => {}, pump: () => {}
    } as never,
    finisher: { finish: async () => {}, cleanup: async () => {}, removeDone: async () => {} } as never,
    browsers: {
      ...browserActions(),
      async destroy(id) {
        expect(db.getTask(id).id).toBe(id) // SQLite cascades only after the browser is torn down.
        destroyed.push(id)
        db.deleteBrowserTabs(id)
      }
    }
  })
  try {
    const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
    const archive = db.createTask(boardId, done.id, 'archive')
    const waiting = db.createTask(boardId, done.id, 'waiting')
    db.setStatus(waiting, 'queued')
    const remove = db.createTask(boardId, col.id, 'delete')
    const keep = db.createTask(boardId, col.id, 'keep')
    for (const id of [archive, waiting, remove, keep]) db.insertBrowserTab(id, 0)

    await api.finishTask(keep)
    await api.removeWorktree(keep)
    await api.purgeWorktrees(boardId)
    expect(destroyed).toEqual([])
    expect(db.listBrowserTabs(keep)).toHaveLength(1)

    expect(await api.archiveDone(done.id)).toBe(1)
    expect(destroyed.splice(0)).toEqual([archive])
    expect(db.listBrowserTabs(archive)).toEqual([])
    expect(db.listBrowserTabs(waiting)).toHaveLength(1)

    await api.deleteTask(remove)
    expect(destroyed.splice(0)).toEqual([remove])
    expect(db.listBrowserTabs(remove)).toEqual([])

    await api.deleteBoard(boardId)
    expect(new Set(destroyed)).toEqual(new Set([archive, waiting, keep]))
    expect(db.browserTaskIds()).toEqual([])
  } finally {
    db.close()
  }
})

test('listHarnesses: reports the adapter’s temperature range, installed or not', async () => {
  const harnesses = [effortHarness({ temperature: { min: 0, max: 2 } }), effortHarness({ id: 'notemp' })]

  const missing = setup({ harnesses, resolveBin: () => null })
  const [withRange, without] = await missing.api.listHarnesses()
  expect(withRange.temperature).toEqual({ min: 0, max: 2 })
  expect(without.temperature).toBeUndefined()

  const installed = setup({ harnesses, resolveBin: () => '/bin/eff', exec: async () => OK })
  const [withRangeInstalled, withoutInstalled] = await installed.api.listHarnesses()
  expect(withRangeInstalled.temperature).toEqual({ min: 0, max: 2 })
  expect(withoutInstalled.temperature).toBeUndefined()
})
