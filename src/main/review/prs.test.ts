import { MAX_EVIDENCE_DIFF_CHARS } from './prs'
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb } from '../app/db'
import { buildPrSeedPrompt, createPrs, MAX_DIFF_CHARS, type GhRunner } from './prs'
import {
  applyPrCommentDraftPatch,
  parsePrCommentDrafts,
  PR_COMMENTS_ARTIFACT,
  transitionPrCommentDraft
} from '../../shared/review/comment-drafts'
import type { Task } from '../../shared/board/types'
import type { ExecResult } from '../platform/proc'

function fakeGh(handler: (args: string[], cwd: string) => ExecResult) {
  const calls: { args: string[]; cwd: string }[] = []
  const gh: GhRunner = async (args, cwd) => {
    calls.push({ args, cwd })
    return handler(args, cwd)
  }
  return { gh, calls }
}

const ok = (stdout: unknown): ExecResult => ({
  code: 0,
  stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout),
  stderr: ''
})

describe('createPrs', () => {
  it('collects GitHub review evidence with individual passing, failing, pending, and absent checks', async () => {
    const response = { number: 8, title: 'Title', body: '', url: 'https://github.com/o/r/pull/8', headRefName: 'feature', baseRefName: 'main', headRefOid: 'abc', files: [], statusCheckRollup: [
      { name: 'pass', status: 'COMPLETED', conclusion: 'SUCCESS', detailsUrl: 'https://checks/pass' },
      { name: 'fail', status: 'COMPLETED', conclusion: 'FAILURE' },
      { context: 'legacy check', state: 'SUCCESS', targetUrl: 'https://checks/legacy' },
      { context: 'unnamed legacy', state: 'PENDING' },
      { name: 'pending', status: 'IN_PROGRESS', conclusion: null }
    ] }
    const { gh, calls } = fakeGh((args) => args.includes('headRefOid') ? ok({ headRefOid: 'abc' }) : args[1] === 'diff' ? ok('patch') : ok(response))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 8)
    expect(result.source).toBe('GitHub')
    expect(result.checks).toEqual({ available: true, value: [
      { name: 'pass', status: 'COMPLETED', conclusion: 'SUCCESS', url: 'https://checks/pass' },
      { name: 'fail', status: 'COMPLETED', conclusion: 'FAILURE' },
      { name: 'legacy check', state: 'SUCCESS', url: 'https://checks/legacy' },
      { name: 'unnamed legacy', state: 'PENDING' },
      { name: 'pending', status: 'IN_PROGRESS', conclusion: null }
    ] })
    expect(result.revision).toEqual({ status: 'verified', headRefOid: 'abc' })
    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([['pr', 'view'], ['pr', 'diff'], ['pr', 'view']])
  })

  it('preserves partial evidence on CLI and diff failures and marks changed revisions', async () => {
    const response = { number: 8, title: 'Title', body: 'Desc', url: 'url', headRefName: 'feature', baseRefName: 'main', headRefOid: 'old', files: [{ path: 'a.ts' }], statusCheckRollup: [] }
    const { gh } = fakeGh((args) => args[1] === 'diff' ? { code: 1, stdout: '', stderr: 'HTTP 502 network error' } : args.includes('headRefOid') ? ok({ headRefOid: 'new' }) : ok(response))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 8)
    expect(result.diff.available).toBe(false)
    expect(result.changedFiles).toEqual({ available: true, value: ['a.ts'] })
    expect(result.checks).toEqual({ available: true, value: [] })
    expect(result.revision.status).toBe('changed')
    const { gh: absentGh } = fakeGh(() => ({ code: 127, stdout: '', stderr: 'gh not found' }))
    const absent = await createPrs({ gh: absentGh }).collectReviewEvidence('/repo', 13)
    expect(absent.requestedNumber).toBe(13)
    expect(absent.identity.available).toBe(false)
    expect(absent.diff.available).toBe(false)
  })

  it('distinguishes empty data from malformed fields and records an unverified revision', async () => {
    const { gh } = fakeGh((args) => args.includes('headRefOid') ? ok({}) : args[1] === 'diff' ? ok('') : ok({ number: 2, title: 'T', body: null, url: 'url', headRefName: 'f', baseRefName: 'm', files: [], statusCheckRollup: [] }))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 2)
    expect(result.metadata).toEqual({ title: { available: true, value: 'T' }, description: { available: true, value: '' }, headRefName: { available: true, value: 'f' }, baseRefName: { available: true, value: 'm' } })
    expect(result.changedFiles).toEqual({ available: true, value: [] })
    expect(result.diff).toEqual({ available: true, value: '' })
    expect(result.checks).toEqual({ available: true, value: [] })
    expect(result.revision.status).toBe('unverified')
  })

  it('keeps a diff when metadata JSON is malformed and reports missing checks', async () => {
    const { gh } = fakeGh((args) => args[1] === 'diff' ? ok('diff remains') : args.includes('headRefOid') ? ok({ headRefOid: 'sha' }) : ok('{broken'))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 4)
    expect(result.diff).toEqual({ available: true, value: 'diff remains' })
    expect(result.metadata.title).toEqual({ available: false, reason: expect.stringContaining('unavailable') })
    expect(result.checks.available).toBe(false)
    expect(result.revision.status).toBe('unverified')
  })

  it('retains valid metadata fields and gives each malformed or missing field its own reason', async () => {
    const { gh } = fakeGh((args) => args.includes('headRefOid') ? ok({}) : args[1] === 'diff' ? ok('d') : ok({ number: 9, title: 'Valid title', body: 42, url: 'url', headRefName: '', files: [], statusCheckRollup: [] }))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 9)
    expect(result.metadata.title).toEqual({ available: true, value: 'Valid title' })
    expect(result.metadata.description.available).toBe(false)
    expect(result.metadata.headRefName.available).toBe(true)
    expect(result.metadata.baseRefName).toEqual({ available: false, reason: expect.stringContaining('base branch') })
  })

  it('uses the bounded diff runner and marks successful streaming output truncated', async () => {
    const response = { number: 10, title: 'T', body: '', url: 'url', headRefName: 'f', baseRefName: 'm', files: [], statusCheckRollup: [] }
    const { gh } = fakeGh((args) => args.includes('headRefOid') ? ok({}) : ok(response))
    const result = await createPrs({ gh, ghDiff: async () => ({ code: 0, stdout: 'x'.repeat(MAX_EVIDENCE_DIFF_CHARS), stderr: '', truncated: true }) }).collectReviewEvidence('/repo', 10)
    expect(result.diffTruncated).toBe(true)
    expect(result.diff.available && result.diff.value).toContain('diff truncated: showing first 1000000 characters')
  })

  it('bounds the diff and identifies it as truncated', async () => {
    const response = { number: 5, title: 'T', body: '', url: 'url', headRefName: 'f', baseRefName: 'm', headRefOid: 'sha', files: [], statusCheckRollup: [] }
    const { gh } = fakeGh((args) => args.includes('headRefOid') ? ok({ headRefOid: 'sha' }) : args[1] === 'diff' ? ok('x'.repeat(MAX_EVIDENCE_DIFF_CHARS + 5)) : ok(response))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 5)
    expect(result.diffTruncated).toBe(true)
    expect(result.diff.available && result.diff.value).toContain(`showing first ${MAX_EVIDENCE_DIFF_CHARS}`)
  })

  it('keeps the whole diff as evidence past the prompt-sized context limit', async () => {
    const response = { number: 5, title: 'T', body: '', url: 'url', headRefName: 'f', baseRefName: 'm', headRefOid: 'sha', files: [], statusCheckRollup: [] }
    const diff = `${'x'.repeat(MAX_DIFF_CHARS)}TAIL`
    const { gh } = fakeGh((args) => args.includes('headRefOid') ? ok({ headRefOid: 'sha' }) : args[1] === 'diff' ? ok(diff) : ok(response))
    const result = await createPrs({ gh }).collectReviewEvidence('/repo', 5)
    expect(result.diffTruncated).toBe(false)
    expect(result.diff).toEqual({ available: true, value: diff })
  })

  it('passes --state open by default and the expected --json fields with repoPath as cwd', async () => {
    const { gh, calls } = fakeGh(() => ok([]))
    const prs = createPrs({ gh })

    const res = await prs.list('/repos/my-app')
    expect(res).toEqual([])
    expect(calls).toHaveLength(1)
    expect(calls[0].cwd).toBe('/repos/my-app')
    expect(calls[0].args).toEqual([
      'pr',
      'list',
      '--state',
      'open',
      '--json',
      'number,title,author,headRefName,headRepositoryOwner,isCrossRepository,state,statusCheckRollup,reviewDecision,updatedAt,url'
    ])
  })

  it('passes --state all when includeClosed is true', async () => {
    const { gh, calls } = fakeGh(() => ok([]))
    const prs = createPrs({ gh })

    await prs.list('/repos/my-app', { includeClosed: true })
    expect(calls[0].args).toContain('--state')
    expect(calls[0].args[calls[0].args.indexOf('--state') + 1]).toBe('all')
  })

  it('parses PR JSON and normalizes author, owner, and reviewDecision', async () => {
    const { gh } = fakeGh(() =>
      ok([
        {
          number: 42,
          title: 'Add PR list',
          author: { login: 'octocat' },
          headRefName: 'feat/prs',
          headRepositoryOwner: { login: 'fork-user' },
          isCrossRepository: true,
          state: 'OPEN',
          statusCheckRollup: [],
          reviewDecision: '',
          updatedAt: '2026-11-30T10:00:00Z',
          url: 'https://github.com/org/repo/pull/42'
        },
        {
          number: 41,
          title: 'Fix bug',
          author: { login: 'alice' },
          headRefName: 'fix/bug',
          headRepositoryOwner: { login: 'org' },
          isCrossRepository: false,
          state: 'MERGED',
          statusCheckRollup: null,
          reviewDecision: 'APPROVED',
          updatedAt: '2026-11-29T09:00:00Z',
          url: 'https://github.com/org/repo/pull/41'
        }
      ])
    )
    const prs = createPrs({ gh })

    const list = await prs.list('/repos/my-app', { includeClosed: true })
    expect(list).toEqual([
      {
        number: 42,
        title: 'Add PR list',
        author: 'octocat',
        headRefName: 'feat/prs',
        headRepositoryOwner: 'fork-user',
        isCrossRepository: true,
        state: 'OPEN',
        checks: 'none',
        reviewDecision: null,
        updatedAt: '2026-11-30T10:00:00Z',
        url: 'https://github.com/org/repo/pull/42'
      },
      {
        number: 41,
        title: 'Fix bug',
        author: 'alice',
        headRefName: 'fix/bug',
        headRepositoryOwner: 'org',
        isCrossRepository: false,
        state: 'MERGED',
        checks: 'none',
        reviewDecision: 'APPROVED',
        updatedAt: '2026-11-29T09:00:00Z',
        url: 'https://github.com/org/repo/pull/41'
      }
    ])
  })

  it('collapses statusCheckRollup into none, passing, pending, or failing', async () => {
    const makePr = (number: number, statusCheckRollup: unknown) => ({
      number,
      title: `PR ${number}`,
      author: { login: 'dev' },
      headRefName: `b-${number}`,
      headRepositoryOwner: { login: 'org' },
      isCrossRepository: false,
      state: 'OPEN',
      statusCheckRollup,
      reviewDecision: null,
      updatedAt: '2026-11-30T10:00:00Z',
      url: `https://github.com/org/repo/pull/${number}`
    })

    const { gh } = fakeGh(() =>
      ok([
        makePr(1, null),
        makePr(2, []),
        makePr(3, [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
          { status: 'COMPLETED', conclusion: 'NEUTRAL' },
          { status: 'COMPLETED', conclusion: 'SKIPPED' },
          { state: 'SUCCESS' }
        ]),
        makePr(4, [
          { status: 'COMPLETED', conclusion: 'SUCCESS' },
          { status: 'IN_PROGRESS', conclusion: null }
        ]),
        makePr(5, [{ state: 'PENDING' }]),
        makePr(6, [
          { status: 'IN_PROGRESS', conclusion: null },
          { status: 'COMPLETED', conclusion: 'FAILURE' }
        ]),
        makePr(7, [{ state: 'ERROR' }])
      ])
    )
    const prs = createPrs({ gh })

    const list = await prs.list('/repos/my-app')
    expect(list.map((p) => p.checks)).toEqual([
      'none',
      'none',
      'passing',
      'pending',
      'pending',
      'failing',
      'failing'
    ])
  })

  it('maps gh not installed to a readable error', async () => {
    const { gh } = fakeGh(() => ({
      code: 127,
      stdout: '',
      stderr: 'GitHub CLI (gh) not found on PATH.'
    }))
    const prs = createPrs({ gh })
    await expect(prs.list('/repos/my-app')).rejects.toThrow(/not installed/i)
  })

  it('maps gh not authenticated to a readable error', async () => {
    const { gh } = fakeGh(() => ({
      code: 4,
      stdout: '',
      stderr: 'To get started with GitHub CLI, please run:  gh auth login'
    }))
    const prs = createPrs({ gh })
    await expect(prs.list('/repos/my-app')).rejects.toThrow(/not authenticated/i)
  })

  it('maps missing GitHub remote to a readable error', async () => {
    const { gh } = fakeGh(() => ({
      code: 1,
      stdout: '',
      stderr: 'none of the git remotes configured for this repository point to a known GitHub host'
    }))
    const prs = createPrs({ gh })
    await expect(prs.list('/repos/my-app')).rejects.toThrow(/no GitHub remote/i)
  })

  it('surfaces generic gh errors', async () => {
    const { gh } = fakeGh(() => ({
      code: 1,
      stdout: '',
      stderr: 'HTTP 502: Bad Gateway'
    }))
    const prs = createPrs({ gh })
    await expect(prs.list('/repos/my-app')).rejects.toThrow('HTTP 502: Bad Gateway')
  })
})

function fakeDb(existingTask?: Task) {
  const tasks = new Map<number, Task>()
  if (existingTask) tasks.set(existingTask.id, existingTask)
  let nextId = 100
  let nextNumber = 1
  return {
    getBoard: (boardId: number) => ({
      board: { id: boardId, name: 'App', repo_path: '/repos/my-app', base_branch: 'main', verification_required: 0, verification_checks: [] },
      columns: [{ id: 1, board_id: boardId, name: 'Todo', position: 0, is_done: 0, finish_on_enter: 0, trigger: null, verify: null }],
      tasks: [...tasks.values()],
      epics: []
    }),
    findTaskByPr: (boardId: number, prNumber: number) =>
      [...tasks.values()].find((t) => t.board_id === boardId && t.pr_number === prNumber),
    findTaskByBranch: (boardId: number, branch: string) =>
      [...tasks.values()].find((t) => t.board_id === boardId && t.branch === branch),
    createTask: (boardId: number, columnId: number, title: string, description = '') => {
      const id = nextId++
      tasks.set(id, {
        id,
        board_id: boardId,
        number: nextNumber++,
        epic_id: null,
        column_id: columnId,
        position: 0,
        title,
        description,
        branch: null,
        worktree_path: null,
        status: 'idle',
        artifacts: 0,
        blocked_by: [],
        blocked: false,
        resolved: false,
        auto_start: 0,
        merge_base: null,
        pr_url: null,
        pr_number: null,
        finished_at: null,
        harness: null,
        model: null,
        attention: null,
        finish_error: null,
        archived_at: null,
        failure_bounces: 0,
        blocker: null,
        pr_comment_drafts: null
      })
      return id
    },
    setTaskState: (id: number, patch: { branch?: string; worktree_path?: string | null; pr_number?: number | null }) => {
      const t = tasks.get(id)!
      Object.assign(t, patch)
    },
    getTask: (id: number) => tasks.get(id)!
  }
}

function fakeGit() {
  const fetched: Array<{ repo: string; prNumber: number; branch: string }> = []
  const worktrees: Array<{ repo: string; base: string; branch: string; dir: string }> = []
  return {
    fetched,
    worktrees,
    fetchPrHead: async (repo: string, prNumber: number, branch: string) => {
      fetched.push({ repo, prNumber, branch })
    },
    ensureWorktree: async (repo: string, base: string, branch: string, dir: string) => {
      worktrees.push({ repo, base, branch, dir })
    }
  }
}

describe('getPrContext', () => {
  it('assembles PR context, fetches head ref, creates card and worktree', async () => {
    const { gh, calls } = fakeGh((args) => {
      if (args[1] === 'view') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            title: 'Fix login bug',
            body: 'Fixes #12',
            headRefName: 'fix/login',
            baseRefName: 'main',
            files: [{ path: 'src/auth.ts' }, { path: 'src/auth.test.ts' }],
            comments: [{ author: { login: 'alice' }, body: 'Looks good!' }],
            reviews: [{ author: { login: 'bob' }, state: 'CHANGES_REQUESTED', body: 'Add a test' }],
            statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }],
            isCrossRepository: false
          })
        }
      }
      return { code: 0, stderr: '', stdout: 'diff --git a/src/auth.ts b/src/auth.ts\n+fixed' }
    })

    const db = fakeDb()
    const git = fakeGit()
    const prs = createPrs({ gh, db, git, worktreeRoot: '/tmp/wt' })

    const res = await prs.getPrContext(1, 42)
    expect(res.reused).toBe(false)
    expect(res.task.pr_number).toBe(42)
    expect(res.task.branch).toBe('fix/login')
    expect(res.task.worktree_path).toBe('/tmp/wt/1/1')
    expect(git.fetched).toEqual([{ repo: '/repos/my-app', prNumber: 42, branch: 'fix/login' }])
    expect(git.worktrees).toEqual([{ repo: '/repos/my-app', base: 'main', branch: 'fix/login', dir: '/tmp/wt/1/1' }])
    expect(calls.map((c) => c.args[1])).toEqual(['view', 'diff'])
    expect(res.context?.files).toEqual(['src/auth.ts', 'src/auth.test.ts'])
    expect(res.context?.checks).toBe('passing')
  })

  it('truncates large diffs with a clear truncation note', async () => {
    const longDiff = 'x'.repeat(MAX_DIFF_CHARS + 500)
    const { gh } = fakeGh((args) => {
      if (args[1] === 'view') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            title: 'Big PR',
            body: '',
            headRefName: 'big',
            baseRefName: 'main',
            files: [],
            comments: [],
            reviews: [],
            statusCheckRollup: [],
            isCrossRepository: false
          })
        }
      }
      return { code: 0, stderr: '', stdout: longDiff }
    })

    const prs = createPrs({ gh, db: fakeDb(), git: fakeGit() })
    const res = await prs.getPrContext(1, 7)
    expect(res.context?.diffTruncated).toBe(true)
    expect(res.context?.diff).toContain(`[diff truncated: showing first ${MAX_DIFF_CHARS} of ${longDiff.length} characters]`)
  })

  it('reuses an existing card for the same PR on the board', async () => {
    const existing = fakeDb().createTask(1, 1, 'Existing PR card', 'desc')
    const db = fakeDb({
      id: existing,
      board_id: 1,
      number: 1,
      epic_id: null,
      column_id: 1,
      position: 0,
      title: 'Existing PR card',
      description: 'desc',
      branch: 'fix/login',
      worktree_path: '/tmp/wt/99',
      status: 'idle',
      artifacts: 0,
      blocked_by: [],
      blocked: false,
      resolved: false,
      auto_start: 0,
      merge_base: null,
      pr_url: null,
      pr_number: 42,
      finished_at: null,
      harness: null,
      model: null,
      attention: null,
      finish_error: null,
      archived_at: null,
      failure_bounces: 0,
      blocker: null,
      pr_comment_drafts: null
    })
    const { gh, calls } = fakeGh(() => ({ code: 0, stdout: '', stderr: '' }))
    const prs = createPrs({ gh, db, git: fakeGit() })

    const res = await prs.getPrContext(1, 42)
    expect(res.reused).toBe(true)
    expect(res.task.id).toBe(existing)
    expect(calls).toHaveLength(0)
  })

  it('reuses an existing card for the same branch when the PR link was never recorded', async () => {
    const existing = fakeDb().createTask(1, 1, 'Existing card', 'desc')
    const db = fakeDb({
      id: existing,
      board_id: 1,
      number: 1,
      epic_id: null,
      column_id: 1,
      position: 0,
      title: 'Existing card',
      description: 'desc',
      branch: 'baton/113-block-axis',
      worktree_path: '/tmp/wt/113',
      status: 'succeeded',
      artifacts: 0,
      blocked_by: [],
      blocked: false,
      resolved: false,
      auto_start: 0,
      merge_base: null,
      pr_url: null,
      pr_number: null,
      finished_at: null,
      harness: null,
      model: null,
      attention: null,
      finish_error: null,
      archived_at: null,
      failure_bounces: 0,
      blocker: null,
      pr_comment_drafts: null
    })
    const { gh } = fakeGh((args) => {
      if (args[1] === 'view') {
        return {
          code: 0,
          stderr: '',
          stdout: JSON.stringify({
            title: 'Block axis slack notification',
            body: '',
            url: 'https://github.com/o/r/pull/1576',
            headRefName: 'baton/113-block-axis',
            baseRefName: 'main',
            files: [],
            comments: [],
            reviews: [],
            statusCheckRollup: [],
            isCrossRepository: false
          })
        }
      }
      return { code: 0, stderr: '', stdout: '' }
    })
    const git = fakeGit()
    const prs = createPrs({ gh, db, git })

    const res = await prs.getPrContext(1, 1576)
    expect(res.reused).toBe(true)
    expect(res.task.id).toBe(existing)
    expect(res.task.pr_number).toBe(1576)
    expect(res.task.pr_url).toBe('https://github.com/o/r/pull/1576')
    expect(git.fetched).toHaveLength(0) // never fetches into the branch checked out in the card's worktree
  })

  it("rejects fork PRs with 'Fork PRs aren't supported yet'", async () => {
    const { gh } = fakeGh(() => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify({
        title: 'Fork PR',
        body: '',
        headRefName: 'patch-1',
        baseRefName: 'main',
        files: [],
        comments: [],
        reviews: [],
        statusCheckRollup: [],
        isCrossRepository: true
      })
    }))

    const prs = createPrs({ gh, db: fakeDb(), git: fakeGit() })
    await expect(prs.getPrContext(1, 99)).rejects.toThrow("Fork PRs aren't supported yet")
  })
})

describe('getPrDetails', () => {
  const viewPayload = {
    title: 'Fix login bug',
    body: 'Fixes #12',
    comments: [
      {
        id: 'IC_1',
        author: { login: 'alice' },
        body: 'Looks good!',
        createdAt: '2026-11-30T10:00:00Z',
        url: 'https://github.com/o/r/pull/42#issuecomment-1'
      },
      { author: null, body: null }
    ],
    reviews: [
      {
        id: 'PRR_1',
        author: { login: 'bob' },
        state: 'CHANGES_REQUESTED',
        body: 'Add a test',
        submittedAt: '2026-11-30T11:00:00Z'
      },
      { author: null, state: null, body: null }
    ]
  }

  const inlinePayload = [
    {
      id: 1001,
      path: 'src/auth.ts',
      line: 12,
      original_line: 12,
      side: 'RIGHT',
      start_line: 10,
      original_start_line: 10,
      user: { login: 'alice' },
      body: 'Handle the null case',
      created_at: '2026-11-30T10:00:00Z',
      updated_at: '2026-11-30T10:05:00Z',
      html_url: 'https://github.com/o/r/pull/42#discussion_r1001',
      diff_hunk: '@@ -10,3 +10,4 @@',
      commit_id: 'abc123',
      in_reply_to_id: 999
    },
    {
      id: 1002,
      path: 'src/login.ts',
      line: null,
      original_line: 20,
      side: null,
      user: { login: 'bob' },
      body: 'Old comment'
    }
  ]

  function linkedTask(prNumber = 42) {
    const db = fakeDb()
    const taskId = db.createTask(1, 1, `PR #${prNumber}`)
    db.setTaskState(taskId, { pr_number: prNumber })
    return { db, taskId }
  }

  it('returns title, body, issue comments, reviews and inline comments', async () => {
    const { gh, calls } = fakeGh((args) => (args[0] === 'pr' ? ok(viewPayload) : ok(inlinePayload)))
    const { db, taskId } = linkedTask(42)
    const prs = createPrs({ gh, db })

    const details = await prs.getPrDetails(taskId)
    expect(details).toEqual({
      title: 'Fix login bug',
      body: 'Fixes #12',
      comments: [
        {
          author: 'alice',
          body: 'Looks good!',
          id: 'IC_1',
          createdAt: '2026-11-30T10:00:00Z',
          url: 'https://github.com/o/r/pull/42#issuecomment-1'
        },
        { author: '', body: '' }
      ],
      reviews: [
        {
          author: 'bob',
          state: 'CHANGES_REQUESTED',
          body: 'Add a test',
          id: 'PRR_1',
          submittedAt: '2026-11-30T11:00:00Z'
        },
        { author: '', state: '', body: '' }
      ],
      inlineComments: [
        {
          id: 1001,
          path: 'src/auth.ts',
          line: 12,
          original_line: 12,
          side: 'RIGHT',
          author: 'alice',
          body: 'Handle the null case',
          start_line: 10,
          original_start_line: 10,
          created_at: '2026-11-30T10:00:00Z',
          updated_at: '2026-11-30T10:05:00Z',
          html_url: 'https://github.com/o/r/pull/42#discussion_r1001',
          diff_hunk: '@@ -10,3 +10,4 @@',
          commit_id: 'abc123',
          in_reply_to_id: 999
        },
        {
          id: 1002,
          path: 'src/login.ts',
          line: null,
          original_line: 20,
          side: 'RIGHT',
          author: 'bob',
          body: 'Old comment'
        }
      ]
    })

    expect(calls).toEqual([
      { args: ['pr', 'view', '42', '--json', 'title,body,comments,reviews'], cwd: '/repos/my-app' },
      { args: ['api', 'repos/{owner}/{repo}/pulls/42/comments'], cwd: '/repos/my-app' }
    ])
  })

  it('keeps original_line for outdated inline comments whose line is null', async () => {
    const { gh } = fakeGh((args) =>
      args[0] === 'pr'
        ? ok({ title: 'T', body: '', comments: [], reviews: [] })
        : ok([{ id: 7, path: 'src/a.ts', line: null, original_line: 3, side: 'LEFT', user: { login: 'eve' }, body: 'outdated' }])
    )
    const { db, taskId } = linkedTask()
    const prs = createPrs({ gh, db })

    const details = await prs.getPrDetails(taskId)
    expect(details.inlineComments).toEqual([
      { id: 7, path: 'src/a.ts', line: null, original_line: 3, side: 'LEFT', author: 'eve', body: 'outdated' }
    ])
  })

  it('rejects a task that is not linked to a PR before any gh call', async () => {
    const { gh, calls } = fakeGh(() => ok({}))
    const db = fakeDb()
    const taskId = db.createTask(1, 1, 'Regular card')
    const prs = createPrs({ gh, db })

    await expect(prs.getPrDetails(taskId)).rejects.toThrow(/not linked to a PR/)
    expect(calls).toEqual([])
  })

  it('rejects an unknown task before any gh call', async () => {
    const { gh, calls } = fakeGh(() => ok({}))
    const prs = createPrs({ gh, db: fakeDb() })

    await expect(prs.getPrDetails(9999)).rejects.toThrow('Task 9999 not found')
    expect(calls).toEqual([])
  })

  it('maps gh pr view failures through mapGhError', async () => {
    const { gh, calls } = fakeGh(() => ({ code: 1, stdout: '', stderr: 'HTTP 502: Bad Gateway' }))
    const { db, taskId } = linkedTask()
    const prs = createPrs({ gh, db })

    await expect(prs.getPrDetails(taskId)).rejects.toThrow('HTTP 502: Bad Gateway')
    expect(calls).toEqual([{ args: ['pr', 'view', '42', '--json', 'title,body,comments,reviews'], cwd: '/repos/my-app' }])
  })

  it('maps gh api failures through mapGhError', async () => {
    const { gh } = fakeGh((args) =>
      args[0] === 'pr'
        ? ok({ title: 'T', body: '', comments: [], reviews: [] })
        : { code: 1, stdout: '', stderr: 'none of the git remotes configured for this repository point to a known GitHub host' }
    )
    const { db, taskId } = linkedTask()
    const prs = createPrs({ gh, db })

    await expect(prs.getPrDetails(taskId)).rejects.toThrow(/no GitHub remote/)
  })

  it('neither creates nor mutates a task', async () => {
    const { gh } = fakeGh((args) => (args[0] === 'pr' ? ok(viewPayload) : ok(inlinePayload)))
    const base = linkedTask()
    const before = { ...base.db.getTask(base.taskId) }
    const created: unknown[][] = []
    const mutated: unknown[][] = []
    const db = {
      ...base.db,
      createTask: (...args: Parameters<typeof base.db.createTask>) => {
        created.push(args)
        return base.db.createTask(...args)
      },
      setTaskState: (...args: Parameters<typeof base.db.setTaskState>) => {
        mutated.push(args)
        base.db.setTaskState(...args)
      }
    }
    const prs = createPrs({ gh, db })

    await prs.getPrDetails(base.taskId)
    expect(created).toEqual([])
    expect(mutated).toEqual([])
    expect(base.db.getTask(base.taskId)).toEqual(before)
  })
})

describe('buildPrSeedPrompt', () => {
  it('renders title, description, changed files, diff, review comments, and CI status', () => {
    const prompt = buildPrSeedPrompt({
      number: 42,
      title: 'Fix login bug',
      body: 'Resolves session timeout',
      headRefName: 'fix/login',
      baseRefName: 'main',
      files: ['src/auth.ts'],
      comments: [{ author: 'alice', body: 'Nice fix' }],
      reviews: [{ author: 'bob', state: 'COMMENTED', body: 'Check edge case' }],
      checks: 'failing',
      diff: '+const ok = true',
      diffTruncated: false
    })

    expect(prompt).toContain('# PR #42: Fix login bug')
    expect(prompt).toContain('Resolves session timeout')
    expect(prompt).toContain('- src/auth.ts')
    expect(prompt).toContain('+const ok = true')
    expect(prompt).toContain('**alice**: Nice fix')
    expect(prompt).toContain('**bob** (COMMENTED): Check edge case')
    expect(prompt).toContain('## CI Status\nfailing')
    expect(prompt).toContain('Only draft comments when the user asks')
    expect(prompt).toContain('Never post comments, reviews, or anything to GitHub directly')
    expect(prompt).toContain(PR_COMMENTS_ARTIFACT)
  })
})

describe('parsePrCommentDrafts', () => {
  it('parses valid general and inline drafts and drops invalid rows', () => {
    const raw = JSON.stringify([
      { kind: 'general', body: '  Overall looks good  ' },
      { kind: 'inline', path: 'src/a.ts', line: 12, side: 'RIGHT', body: 'Handle null here' },
      { kind: 'inline', path: 'src/b.ts', line: 5, side: 'INVALID', body: 'Kept without invalid side' },
      { kind: 'inline', path: '', line: 3, body: 'Missing path -> dropped' },
      { kind: 'inline', path: 'src/c.ts', line: 0, body: 'Non-positive line -> dropped' },
      { kind: 'inline', path: 'src/c.ts', line: 3.5, body: 'Non-integer line -> dropped' },
      { kind: 'general', body: '   ' },
      { kind: 'unknown', body: 'Invalid kind -> dropped' },
      null
    ])

    const parsed = parsePrCommentDrafts(raw)
    expect(parsed).not.toBeNull()
    expect(parsed).toHaveLength(3)
    expect(parsed![0]).toMatchObject({ kind: 'general', body: 'Overall looks good', status: 'draft' })
    expect(parsed![0].id).toBeTruthy()
    expect(parsed![1]).toMatchObject({ kind: 'inline', path: 'src/a.ts', line: 12, side: 'RIGHT', body: 'Handle null here', status: 'draft' })
    expect(parsed![2]).toMatchObject({ kind: 'inline', path: 'src/b.ts', line: 5, body: 'Kept without invalid side', status: 'draft' })
    expect(parsed![2].side).toBeUndefined()
  })

  it('parses fenced json blocks', () => {
    const text = 'Here are the drafts:\n```json\n[{"kind":"general","body":"Nice PR"}]\n```'
    const parsed = parsePrCommentDrafts(text)
    expect(parsed).toHaveLength(1)
    expect(parsed![0].body).toBe('Nice PR')
  })

  it('returns null for bad JSON, non-array JSON, or empty valid rows', () => {
    expect(parsePrCommentDrafts('not json')).toBeNull()
    expect(parsePrCommentDrafts('{"kind":"general","body":"hi"}')).toBeNull()
    expect(parsePrCommentDrafts('[]')).toBeNull()
    expect(parsePrCommentDrafts('[{"kind":"inline","body":"missing path and line"}]')).toBeNull()
  })
})

describe('PR comment draft status transitions', () => {
  const base = { id: 'd1', kind: 'general' as const, body: 'Check this', status: 'draft' as const }

  it('allows valid transitions', () => {
    const approved = transitionPrCommentDraft(base, 'approved')
    expect(approved.status).toBe('approved')
    const posted = transitionPrCommentDraft(approved, 'posted')
    expect(posted.status).toBe('posted')
    const discarded = transitionPrCommentDraft(base, 'discarded')
    expect(discarded.status).toBe('discarded')
    const reopened = transitionPrCommentDraft(discarded, 'draft')
    expect(reopened.status).toBe('draft')
  })

  it('throws on invalid transitions', () => {
    const posted = { ...base, status: 'posted' as const }
    expect(() => transitionPrCommentDraft(posted, 'draft')).toThrow(/Cannot transition/)
    expect(() => transitionPrCommentDraft(posted, 'discarded')).toThrow(/Cannot transition/)
  })

  it('applies body edits and status patches', () => {
    const next = applyPrCommentDraftPatch([base], 'd1', { body: '  Updated body  ', status: 'approved' })
    expect(next[0]).toMatchObject({ id: 'd1', body: 'Updated body', status: 'approved' })
    expect(() => applyPrCommentDraftPatch([base], 'd1', { body: '   ' })).toThrow(/empty/)
    expect(() => applyPrCommentDraftPatch([base], 'missing', { status: 'approved' })).toThrow(/not found/)
  })
})

describe('DB persistence for PR comment drafts', () => {
  it('persists and updates drafts on a task', () => {
    const dir = mkdtempSync(join(tmpdir(), 'baton-prs-db-'))
    try {
      const db = createDb(join(dir, 'test.db'))
      const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'claude')
      const { columns } = db.getBoard(boardId)
      const taskId = db.createTask(boardId, columns[0].id, 'PR #1') as unknown as number

      expect(db.getTask(taskId).pr_comment_drafts).toBeNull()

      const drafts = [
        { id: 'c1', kind: 'general' as const, body: 'Initial', status: 'draft' as const },
        { id: 'c2', kind: 'inline' as const, path: 'src/x.ts', line: 10, body: 'Nit', status: 'draft' as const }
      ]
      db.setPrCommentDrafts(taskId, drafts)
      expect(db.getTask(taskId).pr_comment_drafts).toEqual(drafts)

      db.updatePrCommentDraft(taskId, 'c1', { body: 'Edited', status: 'approved' })
      const updated = db.getTask(taskId).pr_comment_drafts!
      expect(updated[0]).toMatchObject({ id: 'c1', body: 'Edited', status: 'approved' })
      expect(updated[1]).toMatchObject({ id: 'c2', status: 'draft' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('posting PR comment drafts via gh', () => {
  it('posts a general approved draft, stores url, and marks posted', async () => {
    const calls: string[][] = []
    const dir = mkdtempSync(join(tmpdir(), 'baton-prs-post-'))
    try {
      const db = createDb(join(dir, 'test.db'))
      const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'claude')
      const { columns } = db.getBoard(boardId)
      const taskId = db.createTask(boardId, columns[0].id, 'PR #42') as unknown as number
      db.setTaskState(taskId, { pr_number: 42 })
      db.setPrCommentDrafts(taskId, [
        { id: 'g1', kind: 'general', body: 'Looks good overall', status: 'approved' }
      ])

      const prs = createPrs({
        db,
        gh: async (args) => {
          calls.push(args)
          return { code: 0, stdout: 'https://github.com/o/r/pull/42#issuecomment-123\n', stderr: '' }
        }
      })

      await prs.postTaskComment(taskId, 'g1')
      expect(calls).toEqual([['pr', 'comment', '42', '--body', 'Looks good overall']])
      const updated = db.getTask(taskId).pr_comment_drafts!
      expect(updated[0]).toMatchObject({
        id: 'g1',
        status: 'posted',
        url: 'https://github.com/o/r/pull/42#issuecomment-123'
      })
      expect(updated[0].error).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('posts an inline approved draft with fresh head sha, stores html_url, and marks posted', async () => {
    const calls: string[][] = []
    let sha = 'sha-first-111'
    const dir = mkdtempSync(join(tmpdir(), 'baton-prs-inline-'))
    try {
      const db = createDb(join(dir, 'test.db'))
      const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'claude')
      const { columns } = db.getBoard(boardId)
      const taskId = db.createTask(boardId, columns[0].id, 'PR #7') as unknown as number
      db.setTaskState(taskId, { pr_number: 7 })
      db.setPrCommentDrafts(taskId, [
        { id: 'i1', kind: 'inline', path: 'src/a.ts', line: 12, side: 'LEFT', body: 'Fix null check', status: 'approved' },
        { id: 'i2', kind: 'inline', path: 'src/b.ts', line: 5, body: 'Rename var', status: 'approved' }
      ])

      const prs = createPrs({
        db,
        gh: async (args) => {
          calls.push(args)
          if (args[0] === 'pr' && args[1] === 'view') {
            return { code: 0, stdout: JSON.stringify({ headRefOid: sha }), stderr: '' }
          }
          return {
            code: 0,
            stdout: JSON.stringify({ html_url: `https://github.com/o/r/pull/7#discussion_r_${sha}` }),
            stderr: ''
          }
        }
      })

      await prs.postTaskComment(taskId, 'i1')
      sha = 'sha-second-222'
      await prs.postTaskComment(taskId, 'i2')

      expect(calls).toEqual([
        ['pr', 'view', '7', '--json', 'headRefOid'],
        [
          'api',
          'repos/{owner}/{repo}/pulls/7/comments',
          '-f',
          'body=Fix null check',
          '-f',
          'commit_id=sha-first-111',
          '-f',
          'path=src/a.ts',
          '-F',
          'line=12',
          '-f',
          'side=LEFT'
        ],
        ['pr', 'view', '7', '--json', 'headRefOid'],
        [
          'api',
          'repos/{owner}/{repo}/pulls/7/comments',
          '-f',
          'body=Rename var',
          '-f',
          'commit_id=sha-second-222',
          '-f',
          'path=src/b.ts',
          '-F',
          'line=5',
          '-f',
          'side=RIGHT'
        ]
      ])

      const updated = db.getTask(taskId).pr_comment_drafts!
      expect(updated[0]).toMatchObject({
        id: 'i1',
        status: 'posted',
        url: 'https://github.com/o/r/pull/7#discussion_r_sha-first-111'
      })
      expect(updated[1]).toMatchObject({
        id: 'i2',
        status: 'posted',
        url: 'https://github.com/o/r/pull/7#discussion_r_sha-second-222'
      })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses non-approved drafts without calling gh', async () => {
    const calls: string[][] = []
    const prs = createPrs({
      gh: async (args) => {
        calls.push(args)
        return { code: 0, stdout: '', stderr: '' }
      }
    })

    for (const status of ['draft', 'posted', 'discarded'] as const) {
      await expect(
        prs.postComment('/tmp/repo', 1, { id: 'x', kind: 'general', body: 'hi', status })
      ).rejects.toThrow(/must be 'approved'/)
    }
    expect(calls).toEqual([])
  })

  it('keeps draft approved and surfaces gh error on failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'baton-prs-err-'))
    try {
      const db = createDb(join(dir, 'test.db'))
      const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'claude')
      const { columns } = db.getBoard(boardId)
      const taskId = db.createTask(boardId, columns[0].id, 'PR #9') as unknown as number
      db.setTaskState(taskId, { pr_number: 9 })
      db.setPrCommentDrafts(taskId, [
        { id: 'i1', kind: 'inline', path: 'src/a.ts', line: 999, body: 'Out of diff', status: 'approved' }
      ])

      const prs = createPrs({
        db,
        gh: async (args) => {
          if (args[0] === 'pr' && args[1] === 'view') {
            return { code: 0, stdout: JSON.stringify({ headRefOid: 'abc123' }), stderr: '' }
          }
          return { code: 1, stdout: '', stderr: 'gh: Line could not be resolved (HTTP 422)' }
        }
      })

      await prs.postTaskComment(taskId, 'i1')
      const updated = db.getTask(taskId).pr_comment_drafts!
      expect(updated[0].status).toBe('approved')
      expect(updated[0].url).toBeUndefined()
      expect(updated[0].error).toContain('Line could not be resolved')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('resolvePrBaseRef caches baseRefName, fetches once, and prefers origin/<base>', async () => {
    const ghCalls: string[][] = []
    const fetchCalls: string[] = []
    const prs = createPrs({
      gh: async (args) => {
        ghCalls.push(args)
        if (args[0] === 'pr' && args[1] === 'view') {
          return { code: 0, stdout: JSON.stringify({ baseRefName: 'staging' }), stderr: '' }
        }
        if (args[0] === 'pr' && args[1] === 'diff') {
          return { code: 0, stdout: 'diff --git a/a.ts b/a.ts\n', stderr: '' }
        }
        return { code: 1, stdout: '', stderr: '' }
      },
      git: {
        fetchPrHead: async () => {},
        ensureWorktree: async () => {},
        fetchBranch: async (_repo, branch) => {
          fetchCalls.push(branch)
          return true
        },
        hasRef: async (_repo, ref) => ref === 'refs/remotes/origin/staging'
      }
    })

    expect(await prs.resolvePrBaseRef('/tmp/repo', 792)).toBe('origin/staging')
    expect(await prs.resolvePrBaseRef('/tmp/repo', 792)).toBe('origin/staging')
    expect(ghCalls).toEqual([['pr', 'view', '792', '--json', 'baseRefName']])
    expect(fetchCalls).toEqual(['staging'])

    expect(await prs.getPrDiff('/tmp/repo', 792)).toBe('diff --git a/a.ts b/a.ts\n')
    expect(ghCalls).toEqual([
      ['pr', 'view', '792', '--json', 'baseRefName'],
      ['pr', 'diff', '792']
    ])
  })

  it('getPrDiff surfaces gh pr diff errors instead of resolving null', async () => {
    const { gh, calls } = fakeGh(() => ({
      code: 1,
      stdout: '',
      stderr: 'could not find pull request #404'
    }))
    const prs = createPrs({ gh })

    await expect(prs.getPrDiff('/tmp/repo', 404)).rejects.toThrow('could not find pull request #404')
    expect(calls).toEqual([{ args: ['pr', 'diff', '404'], cwd: '/tmp/repo' }])
  })

  it('submitTaskReview submits gh pr review when no inline comments are approved', async () => {
    const calls: string[][] = []
    const dir = mkdtempSync(join(tmpdir(), 'baton-prs-review-simple-'))
    try {
      const db = createDb(join(dir, 'test.db'))
      const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'claude')
      const { columns } = db.getBoard(boardId)
      const taskId = db.createTask(boardId, columns[0].id, 'PR #12') as unknown as number
      db.setTaskState(taskId, { pr_number: 12, pr_url: 'https://github.com/o/r/pull/12' })

      const prs = createPrs({
        db,
        gh: async (args) => {
          calls.push(args)
          return { code: 0, stdout: '', stderr: '' }
        }
      })

      await expect(prs.submitTaskReview(taskId, { event: 'REQUEST_CHANGES', body: '' })).rejects.toThrow(/required/)

      const res1 = await prs.submitTaskReview(taskId, { event: 'APPROVE', body: '' })
      expect(res1).toEqual({ url: 'https://github.com/o/r/pull/12', postedCount: 0 })

      const res2 = await prs.submitTaskReview(taskId, { event: 'REQUEST_CHANGES', body: 'Please fix tests' })
      expect(res2).toEqual({ url: 'https://github.com/o/r/pull/12', postedCount: 0 })

      expect(calls).toEqual([
        ['pr', 'review', '12', '--approve'],
        ['pr', 'review', '12', '--request-changes', '--body', 'Please fix tests']
      ])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('submitTaskReview bundles approved inline comments into one GitHub review and marks them posted', async () => {
    const calls: string[][] = []
    let capturedPayload: Record<string, unknown> | null = null
    const dir = mkdtempSync(join(tmpdir(), 'baton-prs-review-inline-'))
    try {
      const db = createDb(join(dir, 'test.db'))
      const boardId = db.createBoard('repo', '/tmp/repo', 'main', 'claude')
      const { columns } = db.getBoard(boardId)
      const taskId = db.createTask(boardId, columns[0].id, 'PR #15') as unknown as number
      db.setTaskState(taskId, { pr_number: 15, pr_url: 'https://github.com/o/r/pull/15' })
      db.setPrCommentDrafts(taskId, [
        { id: 'c-approved', kind: 'inline', path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'Fix null check', status: 'approved' },
        { id: 'c-draft', kind: 'inline', path: 'src/b.ts', line: 20, body: 'Still drafting', status: 'draft' },
        { id: 'c-general', kind: 'general', body: 'General note', status: 'approved' }
      ])

      const prs = createPrs({
        db,
        gh: async (args) => {
          calls.push(args)
          if (args[0] === 'pr' && args[1] === 'view') {
            return { code: 0, stdout: JSON.stringify({ headRefOid: 'deadbeef123' }), stderr: '' }
          }
          const inputIdx = args.indexOf('--input')
          if (inputIdx >= 0) {
            const { readFileSync } = await import('node:fs')
            capturedPayload = JSON.parse(readFileSync(args[inputIdx + 1], 'utf8'))
          }
          return { code: 0, stdout: JSON.stringify({ html_url: 'https://github.com/o/r/pull/15#pullrequestreview-99' }), stderr: '' }
        }
      })

      const res = await prs.submitTaskReview(taskId, { event: 'REQUEST_CHANGES', body: 'Needs fixes' })
      expect(res).toEqual({ url: 'https://github.com/o/r/pull/15#pullrequestreview-99', postedCount: 1 })
      expect(capturedPayload).toEqual({
        commit_id: 'deadbeef123',
        event: 'REQUEST_CHANGES',
        body: 'Needs fixes',
        comments: [{ path: 'src/a.ts', line: 10, side: 'RIGHT', body: 'Fix null check' }]
      })
      expect(calls[0]).toEqual(['pr', 'view', '15', '--json', 'headRefOid'])
      expect(calls[1].slice(0, 4)).toEqual(['api', 'repos/{owner}/{repo}/pulls/15/reviews', '--method', 'POST'])

      const updated = db.getTask(taskId).pr_comment_drafts!
      expect(updated.find((d) => d.id === 'c-approved')).toMatchObject({
        status: 'posted',
        url: 'https://github.com/o/r/pull/15#pullrequestreview-99'
      })
      expect(updated.find((d) => d.id === 'c-draft')!.status).toBe('draft')
      expect(updated.find((d) => d.id === 'c-general')!.status).toBe('approved')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
