import { expect, test } from 'vitest'
import { createApi } from './api'
import { createDb } from './db'
import type { VerificationCheck } from '../shared/types'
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

test('listInbox adds the question of a waiting epic session, which lives in memory', () => {
  const { db, api, boardId } = setup({ breakdowns: { get: () => ({ running: false, events: [], error: null, question: 'Which scope?' }) } as never })
  const epic = db.createEpic(boardId, 'E', '', '#000000')
  db.setEpicState(epic, { attention: 'question' })
  expect(api.listInbox()).toMatchObject([{ kind: 'epic', id: epic, attention: 'question', detail: 'Which scope?' }])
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

const verificationCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: { CI: '1' },
  required: true, timeoutSeconds: 60, ...patch
})
const verificationConfig = (checks: unknown[], required: unknown = 1) =>
  ({ verification_required: required, verification_checks: checks })

test('updateBoardVerification round-trips a valid trusted config and is the only verification mutation API', () => {
  const { api, db, boardId } = setup()
  const config = verificationConfig([
    verificationCheck(),
    verificationCheck({ id: 'types', name: 'Type check', cmd: 'npm', args: ['run', 'typecheck'], cwd: '', env: {}, required: false, timeoutSeconds: 30 })
  ])
  const saved = api.updateBoardVerification(boardId, config as never)
  expect(saved).toEqual(config)
  expect(db.getVerificationConfig(boardId)).toEqual(config)
  expect(db.getBoard(boardId).board).toMatchObject(config)

  expect(Object.keys(api).filter((name) => /verification/i.test(name))).toEqual(['updateBoardVerification'])
})

test('updateBoardVerification rejects malformed configs without changing the stored config', () => {
  const { api, db, boardId } = setup()
  const valid = verificationConfig([verificationCheck()])
  api.updateBoardVerification(boardId, valid as never)

  const noField = (field: keyof VerificationCheck) => {
    const check = verificationCheck()
    delete (check as Partial<VerificationCheck>)[field]
    return verificationConfig([check])
  }
  const bad: [string, unknown][] = [
    ['null config', null],
    ['not an object', 'nope'],
    ['missing required flag', { verification_checks: [] }],
    ['boolean required flag', verificationConfig([], true)],
    ['checks not an array', { verification_required: 1, verification_checks: {} }],
    ['unknown top-level field', { ...valid, extra: true }],
    ['empty id', verificationConfig([verificationCheck({ id: '  ' })])],
    ['empty name', verificationConfig([verificationCheck({ name: '  ' })])],
    ['empty command', verificationConfig([verificationCheck({ cmd: '  ' })])],
    ['shell command line in cmd', verificationConfig([verificationCheck({ cmd: 'npm test' })])],
    ['duplicate ids', verificationConfig([verificationCheck(), verificationCheck({ name: 'Again' })])],
    ['args as a string', verificationConfig([verificationCheck({ args: 'test --run' as never })])],
    ['non-string args', verificationConfig([verificationCheck({ args: ['test', 2] as never })])],
    ['absolute cwd', verificationConfig([verificationCheck({ cwd: '/tmp' })])],
    ['windows absolute cwd', verificationConfig([verificationCheck({ cwd: 'C:\\tmp' })])],
    ['parent cwd', verificationConfig([verificationCheck({ cwd: '../outside' })])],
    ['parent cwd segment', verificationConfig([verificationCheck({ cwd: 'src/../../outside' })])],
    ['null byte cwd', verificationConfig([verificationCheck({ cwd: 'src\u0000x' })])],
    ['invalid env name', verificationConfig([verificationCheck({ env: { 'BAD-NAME': '1' } })])],
    ['non-string env value', verificationConfig([verificationCheck({ env: { CI: 1 } as never })])],
    ['GIT_DIR', verificationConfig([verificationCheck({ env: { GIT_DIR: '/tmp/git' } })])],
    ['GIT_WORK_TREE', verificationConfig([verificationCheck({ env: { GIT_WORK_TREE: '/tmp/wt' } })])],
    ['GIT_COMMON_DIR', verificationConfig([verificationCheck({ env: { GIT_COMMON_DIR: '/tmp/common' } })])],
    ['GIT_INDEX_FILE', verificationConfig([verificationCheck({ env: { GIT_INDEX_FILE: '/tmp/index' } })])],
    ['git env lowercase', verificationConfig([verificationCheck({ env: { git_dir: '/tmp/git' } })])],
    ['non-boolean required', verificationConfig([verificationCheck({ required: 'yes' as never })])],
    ['missing timeout', noField('timeoutSeconds')],
    ['fractional timeout', verificationConfig([verificationCheck({ timeoutSeconds: 1.5 })])],
    ['zero timeout', verificationConfig([verificationCheck({ timeoutSeconds: 0 })])],
    ['negative timeout', verificationConfig([verificationCheck({ timeoutSeconds: -1 })])],
    ['unbounded timeout', verificationConfig([verificationCheck({ timeoutSeconds: 3601 })])],
    ['string timeout', verificationConfig([verificationCheck({ timeoutSeconds: '60' as never })])],
    ['unknown check field', verificationConfig([{ ...verificationCheck(), extra: true }])],
    ['missing check field', noField('name')],
    ['unknown board', valid]
  ]
  for (const [label, config] of bad) {
    if (label === 'unknown board') {
      expect(() => api.updateBoardVerification(9999, config as never), label).toThrow(/Board 9999 not found/)
    } else {
      expect(() => api.updateBoardVerification(boardId, config as never), label).toThrow()
    }
    expect(db.getVerificationConfig(boardId), label).toEqual(valid)
  }
})
