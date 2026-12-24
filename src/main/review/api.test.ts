import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createApi } from '../app/api'
import { createDb } from '../app/db'
import { createPrs } from './prs'
import { fake } from '../../../test/fake-harness'
import { setup, setupWithPrs, limitsStub } from '../../../test/api-setup'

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
    limits: limitsStub,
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
    limits: limitsStub,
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
    limits: limitsStub,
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
    limits: limitsStub,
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
    limits: limitsStub,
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

