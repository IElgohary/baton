import { expect, test } from 'vitest'
import { createApi } from './api'
import { createDb } from './db'
import { buildEpicSessionAttribution, buildPrReviewAttribution, buildTicketChatAttribution } from '../shared/analytics'
import { fake } from '../../test/fake-harness'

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
    db, harnesses: [fake], limits: limitsStub,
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
    db, harnesses: [fake], limits: limitsStub,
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
    db, harnesses: [fake], limits: limitsStub,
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
  expect(db.getSettings()).toEqual({ ...ok, billingModes: {} })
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
    db, harnesses: [fake], limits: limitsStub,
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
    harnesses: [fake], limits: limitsStub,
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
    db, harnesses: [fake], limits: limitsStub,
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
    db, harnesses: [fake], limits: limitsStub,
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
    db, harnesses: [fake], limits: limitsStub,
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
