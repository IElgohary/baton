import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createApi } from './api'
import { createAttachments } from './attachments'
import { createDb } from './db'
import { createPrs } from './prs'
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

/** API with a real DB and the real PR service, but a fake gh runner. */
function setupWithPrs(db: ReturnType<typeof createDb>, prs: ReturnType<typeof createPrs>) {
  return createApi({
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

test('deleteBoard stops the breakdown sessions of its epics and the review guides of its cards', async () => {
  const { db, boardId, col } = setup()
  const epic = db.createEpic(boardId, 'e', 'd', '#000000')
  const card = db.createTask(boardId, col.id, 'PR #1')
  const stopped: number[] = []
  const guides: number[] = []
  const api = createApi({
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
  const startAdhocCalls: number[] = []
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

test('getChanges diffs a worktree card from its recorded baseline, never from the moving board base', async () => {
  const worktree = mkdtempSync(join(tmpdir(), 'baton-api-worktree-'))
  try {
    const calls: { fn: string; args: unknown[] }[] = []
    const db = createDb(':memory:')
    const boardId = db.createBoard('b', '/repo', 'main', 'fake')
    const col = db.getBoard(boardId).columns[1]
    const task = db.createTask(boardId, col.id, 'worktree-task')
    db.setTaskState(task, { branch: 'baton/3-worktree', worktree_path: worktree, merge_base: 'abc123' })
    const legacy = db.createTask(boardId, col.id, 'legacy-worktree-task')
    db.setTaskState(legacy, { branch: 'baton/4-legacy', worktree_path: worktree }) // no baseline yet

    const api = createApi({
      db, harnesses: [fake],
      runner: { pump: () => {}, onEnter: () => {} } as never,
      breakdowns: {} as never, finisher: {} as never, prs: {} as never,
      git: {
        diff: async (...args: unknown[]) => { calls.push({ fn: 'diff', args }); return 'worktree-diff' }
      } as never,
      exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
      pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
    })

    expect(await api.getChanges(task, true)).toBe('worktree-diff')
    expect(await api.getChanges(legacy, true)).toBe('worktree-diff')
    // The base branch is only a name now: with a baseline, git.diff compares from that immutable commit.
    expect(calls).toEqual([
      { fn: 'diff', args: [worktree, 'main', { ignoreWhitespace: true, maxChars: 1_000_000, from: 'abc123' }] },
      { fn: 'diff', args: [worktree, 'main', { ignoreWhitespace: true, maxChars: 1_000_000 }] } // legacy fallback
    ])
  } finally {
    rmSync(worktree, { recursive: true, force: true })
  }
})

test('getChanges uses the GitHub PR diff as the primary source for PR cards', async () => {
  const gitCalls: { fn: string; args: unknown[] }[] = []
  const prBaseCalls: unknown[][] = []
  const prDiffCalls: unknown[][] = []
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const task = db.createTask(boardId, col.id, 'PR #792')
  db.setTaskState(task, { branch: 'feat/x', merge_base: 'abc123', pr_number: 792 })

  const api = createApi({
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never,
    prs: {
      resolvePrBaseRef: async (...args: unknown[]) => { prBaseCalls.push(args); return 'origin/staging' },
      getPrDiff: async (...args: unknown[]) => { prDiffCalls.push(args); return `gh-diff-${args[1]}` }
    } as never,
    git: {
      diff: async (...args: unknown[]) => { gitCalls.push({ fn: 'diff', args }); return 'local-worktree-diff' },
      diffBranch: async (...args: unknown[]) => { gitCalls.push({ fn: 'diffBranch', args }); return 'local-branch-diff' },
      diffRange: async (...args: unknown[]) => { gitCalls.push({ fn: 'diffRange', args }); return 'local-range-diff' }
    } as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  expect(await api.getChanges(task)).toBe('gh-diff-792')
  expect(await api.getChanges(task, true)).toBe('gh-diff-792')
  expect(prDiffCalls).toEqual([
    ['/repo', 792, 1_000_000],
    ['/repo', 792, 1_000_000]
  ])
  expect(prBaseCalls).toEqual([])
  expect(gitCalls).toEqual([])
})

test('getChanges propagates gh pr diff errors for PR cards without a local fallback', async () => {
  const gitCalls: { fn: string; args: unknown[] }[] = []
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const task = db.createTask(boardId, col.id, 'PR #793')
  db.setTaskState(task, { branch: 'feat/y', pr_number: 793 })

  const api = createApi({
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never,
    prs: {
      resolvePrBaseRef: async () => 'origin/main',
      getPrDiff: async () => { throw new Error('GitHub CLI is not authenticated. Run `gh auth login` in your terminal.') }
    } as never,
    git: {
      diff: async (...args: unknown[]) => { gitCalls.push({ fn: 'diff', args }); return 'local-worktree-diff' },
      diffBranch: async (...args: unknown[]) => { gitCalls.push({ fn: 'diffBranch', args }); return 'local-branch-diff' },
      diffRange: async (...args: unknown[]) => { gitCalls.push({ fn: 'diffRange', args }); return 'local-range-diff' }
    } as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })

  await expect(api.getChanges(task)).rejects.toThrow('GitHub CLI is not authenticated. Run `gh auth login` in your terminal.')
  expect(gitCalls).toEqual([])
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

test('getPrDetails delegates to prs.getPrDetails with the same task id and returns its result', async () => {
  const details = { title: 'T', body: 'B', comments: [], reviews: [], inlineComments: [] }
  const calls: number[] = []
  const { api } = setup({
    prs: {
      getPrDetails: async (taskId: number) => {
        calls.push(taskId)
        return details
      }
    } as never
  })

  await expect(api.getPrDetails(7)).resolves.toBe(details)
  expect(calls).toEqual([7])
})

test('getPrDetails reads a linked card through gh and leaves its task and board unchanged', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const taskId = db.createTask(boardId, col.id, 'PR #5')
  db.setTaskState(taskId, { pr_number: 5 })
  const before = { ...db.getTask(taskId) }
  const tasksBefore = db.getBoard(boardId).tasks

  const ghCalls: string[][] = []
  const prs = createPrs({
    db,
    gh: async (args) => {
      ghCalls.push(args)
      if (args[0] === 'pr') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            title: 'Fix login',
            body: 'Fixes #12',
            comments: [{ id: 'IC_1', author: { login: 'alice' }, body: 'Nice' }],
            reviews: [{ id: 'PRR_1', author: { login: 'bob' }, state: 'APPROVED', body: 'LGTM' }]
          })
        }
      }
      return {
        code: 0,
        stderr: '',
        stdout: JSON.stringify([
          { id: 1, path: 'src/a.ts', line: 4, original_line: 4, side: 'RIGHT', user: { login: 'bob' }, body: 'Nit' }
        ])
      }
    }
  })
  const api = setupWithPrs(db, prs)

  const details = await api.getPrDetails(taskId)
  expect(details).toMatchObject({
    title: 'Fix login',
    body: 'Fixes #12',
    comments: [{ author: 'alice', body: 'Nice', id: 'IC_1' }],
    reviews: [{ author: 'bob', state: 'APPROVED', body: 'LGTM', id: 'PRR_1' }],
    inlineComments: [{ id: 1, path: 'src/a.ts', line: 4, original_line: 4, side: 'RIGHT', author: 'bob', body: 'Nit' }]
  })
  expect(ghCalls).toEqual([
    ['pr', 'view', '5', '--json', 'title,body,comments,reviews'],
    ['api', 'repos/{owner}/{repo}/pulls/5/comments']
  ])
  expect(db.getTask(taskId)).toEqual(before)
  expect(db.getBoard(boardId).tasks).toEqual(tasksBefore)
})

test('getPrDetails refuses an unlinked card through the service without creating another task', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const col = db.getBoard(boardId).columns[1]
  const taskId = db.createTask(boardId, col.id, 'Regular card')
  const countBefore = db.getBoard(boardId).tasks.length

  const ghCalls: string[][] = []
  const prs = createPrs({
    db,
    gh: async (args) => {
      ghCalls.push(args)
      return { code: 0, stdout: '{}', stderr: '' }
    }
  })
  const api = setupWithPrs(db, prs)

  await expect(api.getPrDetails(taskId)).rejects.toThrow(/not linked to a PR/)
  expect(ghCalls).toEqual([])
  expect(db.getBoard(boardId).tasks).toHaveLength(countBefore)
  expect(db.getTask(taskId).title).toBe('Regular card')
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
