import { expect, test } from 'vitest'
import { createApi, type Api } from './api'
import { createDb } from './db'
import { deriveEpicStatus } from '../shared/epicStatus'
import { ARGS } from './ipc-args'
import { fake } from '../../test/fake-harness'

/** API with real DB and stubbed side effects: enough to test input validation. */
function setup(o: Partial<Parameters<typeof createApi>[0]> = {}) {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const api = createApi({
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

test('updateColumn rejects malformed triggers and unknown permissions (renderer input is untrusted)', () => {
  const { api, col } = setup()
  const t = { harness: 'fake', model: '', prompt: 'go', permission: 'read', onSuccess: null, onFailure: null }
  expect(() => api.updateColumn(col.id, { trigger: { ...t, permission: 'yolo' } as never })).toThrow(/Invalid permission/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, harness: 'nope' } as never })).toThrow(/Unknown harness/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, onSuccess: 'x' } as never })).toThrow(/Invalid trigger/)
  expect(() => api.updateColumn(col.id, { trigger: { ...t, prompt: 42 } as never })).toThrow(/Invalid trigger/)
  expect(() => api.updateColumn(col.id, { trigger: t as never })).not.toThrow()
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

test('createTask refuses a column from another board', () => {
  const { api, db, col } = setup()
  const other = db.createBoard('o', '/other', 'main', 'fake')
  expect(() => api.createTask(other, col.id, 't')).toThrow(/not on this board/)
  expect(db.getBoard(other).tasks).toEqual([])
})

test('deleteBoard stops the breakdown sessions of its epics', async () => {
  const { db, boardId } = setup()
  const epic = db.createEpic(boardId, 'e', 'd', '#000000')
  const stopped: number[] = []
  const api = createApi({
    db, harnesses: [fake],
    runner: { forget: () => {} } as never,
    breakdowns: { stop: (id: number) => stopped.push(id) } as never,
    finisher: { cleanup: async () => {} } as never, prs: {} as never,
    git: {} as never, exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  await api.deleteBoard(boardId)
  expect(stopped).toEqual([epic])
})

test('startBrainstorm and answerBreakdown delegate to the breakdown session', () => {
  const { db, boardId } = setup()
  const epic = db.createEpic(boardId, 'e', 'd', '#000000')
  const started: unknown[][] = []
  const answers: unknown[][] = []
  const api = createApi({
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
  expect(answers).toEqual([[epic, 'use sqlite']])
})

test('saveSettings rejects out-of-range or malformed values and drops unknown keys', () => {
  const { api, db } = setup()
  const notifications = { question: true, done: false, failed: true, finished: false, epic: true }
  const ok = { maxConcurrency: 2, idleTimeoutMin: 5, maxTurns: 4, maxFailureBounces: 3, binPaths: { fake: '/bin/x' }, notifications }
  for (const bad of [{ ...ok, maxConcurrency: NaN }, { ...ok, maxConcurrency: 0 }, { ...ok, maxTurns: 1.5 },
    { ...ok, maxFailureBounces: -1 }, { ...ok, maxFailureBounces: 1.5 }, { ...ok, maxFailureBounces: 51 },
    { ...ok, maxFailureBounces: NaN }, { ...ok, maxFailureBounces: '3' }, { ...ok, binPaths: { fake: 1 } },
    { ...ok, notifications: null }, { ...ok, notifications: { ...notifications, done: 'no' } },
    { ...ok, notifications: { ...notifications, epic: 'yes' } }, { ...ok, notifications: { question: true } }, null]) {
    expect(() => api.saveSettings(bad as never)).toThrow(/Invalid settings/)
  }
  api.saveSettings({ ...ok, extra: 'x', notifications: { ...notifications, extra: true } } as never)
  expect(db.getSettings()).toEqual(ok)
  api.saveSettings({ ...ok, maxFailureBounces: 0 })
  expect(db.getSettings().maxFailureBounces).toBe(0)
})

test('seenTask and seenEpic clear attention marks; discardDraft clears epic attention', () => {
  const { db, api, col, boardId } = setup()
  const id = db.createTask(boardId, col.id, 't')
  db.setTaskState(id, { attention: 'failed' })
  api.seenTask(id)
  expect(db.getTask(id).attention).toBeNull()

  const epic = db.createEpic(boardId, 'Auth', '', '#000000')
  db.setEpicState(epic, { attention: 'question' })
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
  const startAdhocCalls: Array<{ taskId: number; opts: { harness: string; model: string; permission: string; prompt: string } }> = []
  let createdTaskId: number | null = null

  const api = createApi({
    db,
    harnesses: [fake],
    runner: {
      onEnter: () => {},
      retry: () => {},
      answer: () => {},
      stop: () => {},
      forget: () => {},
      pump: () => {},
      startAdhoc: (taskId: number, opts: { harness: string; model: string; permission: string; prompt: string }) => {
        startAdhocCalls.push({ taskId, opts })
      }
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
  expect(startAdhocCalls).toEqual([
    {
      taskId: first.task.id,
      opts: { harness: 'fake', model: 'custom-model', permission: 'full', prompt: 'Seed prompt' }
    }
  ])

  const second = await api.openPrSession(boardId, 7, 'fake', 'other-model')
  expect(second.reused).toBe(true)
  expect(second.task.id).toBe(first.task.id)
  expect(startAdhocCalls).toHaveLength(1)
})

test('getChanges forwards ignoreWhitespace and expanded maxChars to git diff helpers', async () => {
  const calls: { fn: string; args: unknown[] }[] = []
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const tBranch = db.createTask(boardId, col.id, 'branch-task')
  db.setTaskState(tBranch, { branch: 'baton/1-branch' })
  const tMerged = db.createTask(boardId, col.id, 'merged-task')
  db.setTaskState(tMerged, { branch: 'baton/2-merged', merge_base: 'abc123' })

  const api = createApi({
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never, prs: {} as never,
    git: {
      diffBranch: async (...args: unknown[]) => { calls.push({ fn: 'diffBranch', args }); return 'branch-diff' },
      diffRange: async (...args: unknown[]) => { calls.push({ fn: 'diffRange', args }); return 'range-diff' }
    } as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  expect(await api.getChanges(tBranch)).toBe('branch-diff')
  expect(await api.getChanges(tBranch, true)).toBe('branch-diff')
  expect(await api.getChanges(tMerged, true)).toBe('range-diff')

  expect(calls).toEqual([
    { fn: 'diffBranch', args: ['/repo', 'main', 'baton/1-branch', { ignoreWhitespace: false, maxChars: 1_000_000 }] },
    { fn: 'diffBranch', args: ['/repo', 'main', 'baton/1-branch', { ignoreWhitespace: true, maxChars: 1_000_000 }] },
    { fn: 'diffRange', args: ['/repo', 'abc123', 'baton/2-merged', { ignoreWhitespace: true, maxChars: 1_000_000 }] }
  ])
})

test('getChanges diffs PR cards against the PR base ref and falls back to gh pr diff', async () => {
  const calls: { fn: string; args: unknown[] }[] = []
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const tStaging = db.createTask(boardId, col.id, 'PR #792')
  db.setTaskState(tStaging, { branch: 'feat/x', pr_number: 792 })
  const tFallback = db.createTask(boardId, col.id, 'PR #793')
  db.setTaskState(tFallback, { branch: 'feat/y', pr_number: 793 })

  const api = createApi({
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never,
    prs: {
      resolvePrBaseRef: async (_repo: string, num: number) => (num === 792 ? 'origin/staging' : null),
      getPrDiff: async (_repo: string, num: number) => `gh-diff-${num}`
    } as never,
    git: {
      diffBranch: async (...args: unknown[]) => { calls.push({ fn: 'diffBranch', args }); return 'pr-git-diff' }
    } as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  expect(await api.getChanges(tStaging)).toBe('pr-git-diff')
  expect(calls).toEqual([
    { fn: 'diffBranch', args: ['/repo', 'origin/staging', 'feat/x', { ignoreWhitespace: false, maxChars: 1_000_000 }] }
  ])
  expect(await api.getChanges(tFallback)).toBe('gh-diff-793')
})

test('addPrCommentDraft validates input and stores normalized drafts; submitPrReview delegates to prs', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const nonPr = db.createTask(boardId, col.id, 'regular')
  const prTask = db.createTask(boardId, col.id, 'PR #10')
  db.setTaskState(prTask, { pr_number: 10 })

  const submitted: unknown[][] = []
  const api = createApi({
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never,
    prs: {
      submitTaskReview: async (taskId: number, input: unknown) => {
        submitted.push([taskId, input])
        return { url: 'https://github.com/o/r/pull/10#r1', postedCount: 1 }
      }
    } as never,
    git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  expect(() => api.addPrCommentDraft(nonPr, { kind: 'general', body: 'hi' })).toThrow(/not linked to a PR/)
  expect(() => api.addPrCommentDraft(prTask, { kind: 'general', body: '   ' })).toThrow(/cannot be empty/)
  expect(() => api.addPrCommentDraft(prTask, { kind: 'inline', path: '', line: 5, body: 'hi' })).toThrow(/path and positive line/)
  expect(() => api.addPrCommentDraft(prTask, { kind: 'inline', path: 'a.ts', line: 0, body: 'hi' })).toThrow(/path and positive line/)

  const d1 = api.addPrCommentDraft(prTask, { kind: 'inline', path: './src/a.ts', line: 12, side: 'LEFT', body: '  Check edge case  ' })
  const d2 = api.addPrCommentDraft(prTask, { kind: 'general', body: 'Overall nice', status: 'draft' })

  expect(d1).toMatchObject({ kind: 'inline', path: 'src/a.ts', line: 12, side: 'LEFT', body: 'Check edge case', status: 'approved' })
  expect(d2).toMatchObject({ kind: 'general', body: 'Overall nice', status: 'draft' })
  expect(db.getTask(prTask).pr_comment_drafts).toHaveLength(2)

  const res = await api.submitPrReview(prTask, { event: 'APPROVE', body: 'LGTM' })
  expect(res).toEqual({ url: 'https://github.com/o/r/pull/10#r1', postedCount: 1 })
  expect(submitted).toEqual([[prTask, { event: 'APPROVE', body: 'LGTM' }]])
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
    seenTask: [1],
    seenEpic: [1],
    answerQuestion: [1, 'Because blue'],
    answerBreakdown: [1, 'Ship it'],
    followUpTask: [1, 'Steer it'],
    newTaskSession: [1, 'Try another angle']
  }
  for (const [name, values] of Object.entries(calls)) {
    expect(typeof (api as Record<string, unknown>)[name], name).toBe('function')
    const checks = ARGS[name as keyof Api]
    expect(checks, name).toBeDefined()
    expect(checks.length, name).toBe(values.length)
    expect(checks.every((check, i) => check(values[i])), name).toBe(true)
  }
})
