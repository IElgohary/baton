import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { FinishMode, VerificationCheck, VerificationOutcome } from '../shared/types'
import { createApi } from './api'
import { createDb, type Db } from './db'
import { createFinisher } from './finish'
import { createGit } from './git'
import { exec } from './proc'
import { evaluateTaskVerification } from './verify'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd }).toString().trim()

/** A repo on main (with a bare "origin"), a board, and a fake `gh` that records calls. */
function setup(mode: FinishMode, o: { dbFile?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'baton-finish-'))
  const repo = join(root, 'repo')
  const origin = join(root, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  writeFileSync(join(repo, 'a.txt'), 'base\n')
  sh(repo, 'add', '.'); sh(repo, 'commit', '-qm', 'init')
  sh(repo, 'remote', 'add', 'origin', origin); sh(repo, 'push', '-q', 'origin', 'main')

  const db = createDb(o.dbFile ?? ':memory:')
  const boardId = db.createBoard('b', repo, 'main', 'h', mode)
  const [backlog] = db.getBoard(boardId).columns
  const git = createGit(exec)
  const gh: string[][] = []
  let active = new Set<number>()
  const prs = new Map<string, object>() // `gh pr view <key>` answers
  const prLists = new Map<string, { state: string; headRefOid?: string }[]>() // `gh pr list --head <branch>` answers
  const notes: string[] = [] // notifications: "title | body"
  const worktreeRoot = join(root, 'worktrees')
  const ghFn = async (args: string[]) => {
    gh.push(args)
    if (args[0] === 'pr' && args[1] === 'view') {
      const pr = prs.get(args[2])
      return pr ? { code: 0, stdout: JSON.stringify(pr), stderr: '' } : { code: 1, stdout: '', stderr: 'no pull requests found' }
    }
    if (args[0] === 'pr' && args[1] === 'list') { // head defaults to the branch's current tip
      const list = (prLists.get(args[3]) ?? []).map((p) => ({ headRefOid: sh(repo, 'rev-parse', args[3]), ...p }))
      return { code: 0, stdout: JSON.stringify(list), stderr: '' }
    }
    if (args[0] === 'pr' && args[1] === 'create') return { code: 0, stdout: `https://github.com/o/r/pull/${gh.length}\n`, stderr: '' }
    return { code: 1, stdout: '', stderr: 'unexpected' }
  }
  const makeFinisher = (database: Db) => createFinisher({
    db: database, git, worktreeRoot, push: () => {}, notify: (_kind, t, b) => notes.push(`${t} | ${b}`), isActive: (id) => active.has(id), activeWaitMs: 300,
    gh: ghFn,
    verification: (taskId) => evaluateTaskVerification({ db: database, git }, taskId)
  })
  const finisher = makeFinisher(db)
  /** A task that "ran": worktree on its own branch with one committed file (plus optional blockers merged in). */
  async function task(title: string, o: { epic?: number; blockers?: number[]; uncommitted?: boolean; empty?: boolean; baseline?: boolean } = {}) {
    const id = db.createTask(boardId, backlog.id, title)
    if (o.epic) db.updateTask(id, { epic_id: o.epic })
    if (o.blockers) db.setBlockers(id, o.blockers)
    const branch = `baton/${id}-${title}`, wt = join(root, `wt-${id}`)
    await git.ensureWorktree(repo, 'main', branch, wt)
    for (const b of o.blockers ?? []) await git.merge(wt, db.getTask(b).branch!)
    // The runner records the card's baseline after merging blockers and before the agent works.
    if (o.baseline) db.setTaskState(id, { merge_base: await git.headSha(wt) })
    if (!o.empty) writeFileSync(join(wt, `${title}.txt`), `${title}\n`)
    if (!o.uncommitted && !o.empty) await git.commitAll(wt, title)
    db.setTaskState(id, { branch, worktree_path: wt })
    for (const s of ['queued', 'running', 'succeeded'] as const) db.setStatus(id, s)
    return id
  }
  const requireVerification = (patch: Partial<VerificationCheck> = {}): VerificationCheck => {
    const check: VerificationCheck = {
      id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '', env: {}, required: true, timeoutSeconds: 60, ...patch
    }
    db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [check] })
    return check
  }
  /** Persist a run for the board's configured check at the task's current revision (or an explicit sha). */
  const seedRun = async (taskId: number, outcome: VerificationOutcome, patch: { sha?: string; dirty?: boolean } = {}) => {
    const t = db.getTask(taskId)
    const check = db.getVerificationConfig(boardId).verification_checks[0]
    const sha = patch.sha ?? (t.worktree_path ? await git.headSha(t.worktree_path) : await git.branchSha(repo, t.branch!))
    return db.saveVerificationRun({
      board_id: boardId, task_id: taskId, check_id: check.id, commit_sha: sha, cmd: check.cmd, args: check.args,
      cwd: t.worktree_path ?? repo, worktree_dirty: patch.dirty ? 1 : 0, outcome,
      exit_code: outcome === 'passed' ? 0 : 1, started_at: new Date().toISOString(), ended_at: new Date().toISOString()
    })
  }
  const api = createApi({
    db, git, verification: (taskId) => evaluateTaskVerification({ db, git }, taskId),
    runner: { pump: () => {}, onEnter: () => {} } as never, breakdowns: {} as never, finisher, prs: {} as never,
    harnesses: [], exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  return { db, boardId, repo, origin, finisher, makeFinisher, gh, prs, prLists, task, git, notes, worktreeRoot, api, requireVerification, seedRun, dbFile: o.dbFile, setActive: (s: Set<number>) => { active = s } }
}

test('merge mode: commits leftover work, merges into main, removes the worktree, keeps the branch', async () => {
  const { db, repo, finisher, task } = setup('merge')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  await finisher.finish(id)
  const t = db.getTask(id)
  expect(t.merged_at).not.toBeNull()
  expect(t.worktree_path).toBeNull()
  expect(existsSync(wt)).toBe(false)
  expect(readFileSync(join(repo, 'feat.txt'), 'utf8')).toBe('feat\n') // main checkout has it
  expect(sh(repo, 'branch', '--list', t.branch!)).toContain(t.branch!)
  expect(sh(repo, 'log', '-1', '--format=%s')).toBe('Merge task: feat')
})

test('merge mode: refuses a dirty main checkout and records why; nothing changes', async () => {
  const { db, repo, finisher, task } = setup('merge')
  const id = await task('feat')
  writeFileSync(join(repo, 'a.txt'), 'wip\n')
  await expect(finisher.finish(id)).rejects.toThrow(/uncommitted changes/)
  expect(db.getTask(id)).toMatchObject({ merged_at: null, finish_error: expect.stringMatching(/uncommitted/) })
  expect(existsSync(db.getTask(id).worktree_path!)).toBe(true)
})

test('refuses while an agent session is running', async () => {
  const { finisher, task, setActive } = setup('merge')
  const id = await task('feat')
  setActive(new Set([id]))
  await expect(finisher.finish(id)).rejects.toThrow(/still running/)
})

test('PR mode, standalone task: pushes the branch and opens a PR against main', async () => {
  const { db, origin, finisher, gh, task } = setup('pr')
  const id = await task('feat')
  await finisher.finish(id)
  const t = db.getTask(id)
  const create = gh.find((a) => a[1] === 'create')!
  expect(create.slice(0, 6)).toEqual(['pr', 'create', '--base', 'main', '--head', t.branch])
  expect(t.pr_url).toMatch(/^https:\/\/github.com\/o\/r\/pull\/\d+$/)
  expect(sh(origin, 'branch', '--list', t.branch!)).toContain(t.branch!) // pushed
})

test('PR mode: a base branch deleted from origin (merged PR) fails with a readable reason, before pushing', async () => {
  const { db, origin, finisher, gh, task } = setup('pr')
  const id = await task('feat')
  sh(origin, 'branch', '-D', 'main') // stands in for GitHub deleting a merged base
  await expect(finisher.finish(id)).rejects.toThrow(/base branch "main" isn't on origin/)
  expect(db.getTask(id).finish_error).toMatch(/Pick another base branch/)
  expect(gh.some((a) => a[1] === 'create')).toBe(false)
  expect(sh(origin, 'branch', '--list', db.getTask(id).branch!)).toBe('') // nothing pushed
})

test('PR mode, epic chain: the PR stacks on the blocker branch; once the blocker is merged it targets main', async () => {
  const { db, boardId, repo, origin, finisher, gh, task } = setup('pr')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  const b = await task('b', { epic, blockers: [a] })
  await finisher.finish(b) // before its blocker
  const createB = gh.find((x) => x[1] === 'create' && x[5] === db.getTask(b).branch)!
  expect(createB[3]).toBe(db.getTask(a).branch) // --base = blocker branch
  expect(createB[createB.indexOf('--body') + 1]).toMatch(/Stacked on .*baton\/\d+-a/)
  expect(sh(origin, 'branch', '--list', db.getTask(a).branch!)).toContain('-a') // base pushed

  sh(repo, 'merge', '-q', '--no-ff', '-m', 'merge a', db.getTask(a).branch!) // a lands in main
  const c = await task('c', { epic, blockers: [a] })
  await finisher.finish(c)
  expect(gh.find((x) => x[1] === 'create' && x[5] === db.getTask(c).branch)![3]).toBe('main')
})

test('PR mode, epic diamond: stacks on one blocker and says the PR also contains the other', async () => {
  const { db, boardId, finisher, gh, task } = setup('pr')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  const b = await task('b', { epic })
  const c = await task('c', { epic, blockers: [a, b] })
  await finisher.finish(c)
  const create = gh.find((x) => x[1] === 'create')!
  expect([db.getTask(a).branch, db.getTask(b).branch]).toContain(create[3])
  expect(create[create.indexOf('--body') + 1]).toMatch(/Also contains unmerged changes from/)
})

test('auto-finish skips a task that never ran, without an error', async () => {
  const { db, boardId, finisher } = setup('merge')
  const id = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'idle')
  await finisher.finish(id, { auto: true })
  expect(db.getTask(id).finish_error).toBeNull()
  await expect(finisher.finish(id)).rejects.toThrow(/no branch/) // a manual finish still explains
})

test('merge mode: two tasks finishing at once both merge (serialized per repo); the baseline is kept', async () => {
  const { db, repo, finisher, task, git } = setup('merge')
  const a = await task('a', { baseline: true }), b = await task('b', { baseline: true })
  const baseline = db.getTask(a).merge_base
  await Promise.all([finisher.finish(a), finisher.finish(b), finisher.finish(a)])
  expect(db.getTask(a).merged_at && db.getTask(b).merged_at).toBeTruthy()
  const t = db.getTask(a)
  expect(t.merge_base).toBe(baseline) // finishing never replaces the card's diff baseline
  expect(await git.diffRange(repo, t.merge_base!, t.branch!)).toContain('+a') // changes still viewable after merge
})

test('merge mode: a finished card still shows only its own change, not its blocker’s', async () => {
  const { db, boardId, repo, finisher, task, git } = setup('merge')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const blocker = await task('blocker', { epic })
  const own = await task('own', { epic, blockers: [blocker], baseline: true })
  const baseline = db.getTask(own).merge_base!
  await finisher.finish(own)
  expect(db.getTask(own).merge_base).toBe(baseline)
  const diff = await git.diffRange(repo, baseline, db.getTask(own).branch!)
  expect(diff).toContain('own.txt')
  expect(diff).not.toContain('blocker.txt') // merged-in blocker work is not the card's own change
})

test('PR mode: a merged PR is not reused — new work gets a new PR', async () => {
  const { db, finisher, gh, prs, task } = setup('pr')
  const id = await task('feat')
  prs.set(db.getTask(id).branch!, { url: 'https://github.com/o/r/pull/1', state: 'MERGED' })
  await finisher.finish(id)
  expect(gh.some((a) => a[1] === 'create')).toBe(true)
  expect(db.getTask(id).pr_url).not.toBe('https://github.com/o/r/pull/1')
})

test('PR mode: a blocker whose PR was merged into its own parent stacks on that parent, not main', async () => {
  const { db, boardId, finisher, gh, prs, task } = setup('pr')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  const b = await task('b', { epic, blockers: [a] })
  const c = await task('c', { epic, blockers: [b] })
  const aBranch = db.getTask(a).branch!
  db.setTaskState(b, { pr_url: 'https://github.com/o/r/pull/2' })
  prs.set('https://github.com/o/r/pull/2', { state: 'MERGED', baseRefName: aBranch }) // b merged into a's branch
  await finisher.finish(c)
  expect(gh.find((x) => x[1] === 'create')![3]).toBe(aBranch)
})

test.each(['pr', 'publish'] as const)('%s mode: a branch with no changes finishes without pushing or opening a PR', async (mode) => {
  const { db, origin, finisher, gh, task } = setup(mode)
  const id = await task('question', { empty: true })
  const wt = db.getTask(id).worktree_path!
  await finisher.finish(id, { auto: true })
  const t = db.getTask(id)
  expect(t.finish_error).toBeNull()
  expect(t.finished_at).not.toBeNull()
  expect(t.pr_url).toBeNull()
  expect(t.published_at).toBeNull()
  expect(t.worktree_path).toBeNull()
  expect(existsSync(wt)).toBe(false)
  expect(gh).toEqual([])
  expect(execFileSync('git', ['branch', '--list', t.branch!], { cwd: origin }).toString()).toBe('')
})

test('cleanup commits leftover work before removing the worktree', async () => {
  const { db, repo, finisher, task } = setup('merge')
  const id = await task('feat', { uncommitted: true })
  await finisher.cleanup(id)
  const t = db.getTask(id)
  expect(t.worktree_path).toBeNull()
  expect(sh(repo, 'show', `${t.branch}:feat.txt`)).toBe('feat')
})

test('auto-finish waits for a just-killed session to exit (card dragged into Done mid-run)', async () => {
  const { db, finisher, task, setActive } = setup('merge')
  const id = await task('feat')
  setActive(new Set([id]))
  setTimeout(() => setActive(new Set()), 100) // session exits shortly after the kill
  await finisher.finish(id, { auto: true })
  expect(db.getTask(id).merged_at).not.toBeNull()
})

test('auto-finish notifies its result; a finish the user started does not', async () => {
  const { db, finisher, task, notes, boardId } = setup('merge')
  await finisher.finish(await task('manual'))
  await finisher.finish(await task('feat'), { auto: true })
  await finisher.finish(db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'never-ran'), { auto: true })
  db.updateBoardBase(boardId, 'gone')
  await expect(finisher.finish(await task('broken'), { auto: true })).rejects.toThrow()
  expect(notes).toHaveLength(2)
  expect(notes[0]).toBe('Finished: feat | Merged into main')
  expect(db.getBoard(boardId).tasks.map((t) => [t.title, t.attention]))
    .toEqual([['manual', null], ['feat', 'done'], ['never-ran', null], ['broken', 'failed']])
  expect(notes[1]).toMatch(/^Couldn't finish: broken \| /)
})

test('cleanup refuses while a session runs, then removes the worktree once it has exited', async () => {
  const { db, finisher, task, setActive } = setup('merge')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  setActive(new Set([id]))
  await expect(finisher.cleanup(id)).rejects.toThrow(/still running/)
  setActive(new Set())
  await finisher.cleanup(id)
  expect(existsSync(wt)).toBe(false)
})

test('publish mode: commits dirty worktree, pushes to origin, records published_at, removes worktree, keeps branch, zero gh calls', async () => {
  const { db, repo, origin, finisher, gh, task } = setup('publish')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  expect(existsSync(wt)).toBe(true)

  await finisher.finish(id)
  const t = db.getTask(id)

  expect(t.published_at).not.toBeNull()
  expect(t.worktree_path).toBeNull()
  expect(existsSync(wt)).toBe(false)
  expect(gh).toHaveLength(0) // zero gh calls

  // Branch retained locally and pushed to origin
  expect(sh(repo, 'branch', '--list', t.branch!)).toContain(t.branch!)
  expect(sh(origin, 'branch', '--list', t.branch!)).toContain(t.branch!)
  expect(sh(origin, 'show', `${t.branch}:feat.txt`)).toBe('feat')

  // Re-finishing after new commits pushes them to the same origin branch
  const wt2 = join(wt, '..', `wt-${id}-refinish`)
  await execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'worktree', 'add', wt2, t.branch!], { cwd: repo })
  writeFileSync(join(wt2, 'extra.txt'), 'extra\n')
  sh(wt2, 'add', '.')
  sh(wt2, 'commit', '-qm', 'extra commit')
  db.setTaskState(id, { worktree_path: wt2 })

  await finisher.finish(id)
  expect(gh).toHaveLength(0)
  expect(db.getTask(id).worktree_path).toBeNull()
  expect(existsSync(wt2)).toBe(false)
  expect(sh(origin, 'show', `${t.branch}:extra.txt`)).toBe('extra')
})

test('publish mode without origin remote: records finish_error and leaves worktree untouched', async () => {
  const { db, repo, finisher, task } = setup('publish')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  sh(repo, 'remote', 'remove', 'origin')

  await expect(finisher.finish(id)).rejects.toThrow(/no "origin" remote, so the branch cannot be pushed/)
  const t = db.getTask(id)
  expect(t.published_at).toBeNull()
  expect(t.finish_error).toMatch(/Switch the board's finish mode, or add an "origin" remote/)
  expect(t.worktree_path).toBe(wt)
  expect(existsSync(wt)).toBe(true)
  expect(readFileSync(join(wt, 'feat.txt'), 'utf8')).toBe('feat\n')
})

test('notify mode: manual finish sets finished_at, clears finish_error, leaves attention null, sends no notification', async () => {
  const { db, finisher, notes, task } = setup('notify')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  db.setTaskState(id, { finish_error: 'prev error' })

  await finisher.finish(id)
  const t = db.getTask(id)
  expect(t.finished_at).not.toBeNull()
  expect(t.finish_error).toBeNull()
  expect(t.attention).toBeNull()
  expect(notes).toHaveLength(0) // manual finish sends no system notification
  expect(t.worktree_path).toBe(wt)
  expect(existsSync(wt)).toBe(true)
})

test('notify mode: auto-finish sets attention: done, finished_at, and notifies with worktree_path (or branch fallback)', async () => {
  const { db, finisher, notes, task } = setup('notify')
  const id1 = await task('task-wt')
  const wt1 = db.getTask(id1).worktree_path!
  await finisher.finish(id1, { auto: true })

  const t1 = db.getTask(id1)
  expect(t1.attention).toBe('done')
  expect(t1.finished_at).not.toBeNull()
  expect(notes).toContain(`Finished: task-wt | Worktree ready at ${wt1}`)

  // Fallback to t.branch if worktree_path is null
  const id2 = await task('task-nobranch-wt')
  db.setTaskState(id2, { worktree_path: null })
  await finisher.finish(id2, { auto: true })

  const t2 = db.getTask(id2)
  expect(t2.attention).toBe('done')
  expect(t2.finished_at).not.toBeNull()
  expect(notes).toContain(`Finished: task-nobranch-wt | Branch ready: ${t2.branch}`)
})

test('notify mode: never-ran task quietly skips on auto-finish and throws on manual finish', async () => {
  const { db, boardId, finisher } = setup('notify')
  const id = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'idle')

  await finisher.finish(id, { auto: true })
  expect(db.getTask(id).finish_error).toBeNull()
  expect(db.getTask(id).finished_at).toBeNull()

  await expect(finisher.finish(id)).rejects.toThrow(/no branch/)
})

test('notify mode: makes zero git and gh calls, leaves uncommitted changes and worktree intact', async () => {
  const { db, git, finisher, gh, task } = setup('notify')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!

  const isDirtySpy = vi.spyOn(git, 'isDirty')
  const commitAllSpy = vi.spyOn(git, 'commitAll')
  const pushSpy = vi.spyOn(git, 'push')
  const mergeIntoBaseSpy = vi.spyOn(git, 'mergeIntoBase')
  const removeWorktreeSpy = vi.spyOn(git, 'removeWorktree')
  const hasRemoteSpy = vi.spyOn(git, 'hasRemote')

  await finisher.finish(id)

  expect(isDirtySpy).not.toHaveBeenCalled()
  expect(commitAllSpy).not.toHaveBeenCalled()
  expect(pushSpy).not.toHaveBeenCalled()
  expect(mergeIntoBaseSpy).not.toHaveBeenCalled()
  expect(removeWorktreeSpy).not.toHaveBeenCalled()
  expect(hasRemoteSpy).not.toHaveBeenCalled()
  expect(gh).toHaveLength(0)

  // Uncommitted changes and worktree still on disk
  expect(existsSync(wt)).toBe(true)
  expect(existsSync(join(wt, 'feat.txt'))).toBe(true)
  expect(sh(wt, 'status', '--porcelain')).toContain('?? feat.txt')
})

test('notify mode: finishAndCleanup commits leftover work, sets finished_at, removes the worktree, keeps the branch', async () => {
  const { db, repo, finisher, task } = setup('notify')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  await finisher.finishAndCleanup(id)
  const t = db.getTask(id)
  expect(t.finished_at).not.toBeNull()
  expect(t.worktree_path).toBeNull()
  expect(existsSync(wt)).toBe(false)
  expect(sh(repo, 'show', `${t.branch}:feat.txt`)).toBe('feat') // leftover work committed to the branch first
  expect(sh(repo, 'branch', '--list', t.branch!)).toContain(t.branch!)
})

test('notify mode: finishAndCleanup refuses while a session is running and leaves the worktree', async () => {
  const { db, finisher, task, setActive } = setup('notify')
  const id = await task('feat')
  const wt = db.getTask(id).worktree_path
  setActive(new Set([id]))
  await expect(finisher.finishAndCleanup(id)).rejects.toThrow(/still running/)
  expect(db.getTask(id).worktree_path).toBe(wt)
})

test('finishAndCleanup on a non-notify board finishes the task normally', async () => {
  const { db, finisher, task } = setup('merge')
  const id = await task('feat')
  await finisher.finishAndCleanup(id)
  expect(db.getTask(id).merged_at).not.toBeNull()
  expect(db.getTask(id).worktree_path).toBeNull()
})

test('notify mode: finishing the last epic task creates one combined worktree with every branch merged', async () => {
  const { db, boardId, finisher, task, worktreeRoot } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  const b = await task('b', { epic, blockers: [a] })
  await finisher.finishAndCleanup(a)
  expect(db.getEpic(epic)!.worktree_path).toBeNull() // b is still open
  await finisher.finishAndCleanup(b)
  const combined = db.getEpic(epic)!.worktree_path!
  expect(combined).toBe(join(worktreeRoot, String(boardId), `epic-${epic}-combined`))
  expect(existsSync(join(combined, 'a.txt'))).toBe(true)
  expect(existsSync(join(combined, 'b.txt'))).toBe(true)
})

test('notify mode: finishing the last epic task normally (worktree kept) still creates the combined worktree', async () => {
  const { db, boardId, finisher, task } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  await finisher.finish(a) // keeps a's own worktree; the epic is complete either way
  expect(db.getEpic(epic)!.worktree_path).not.toBeNull()
  expect(db.getTask(a).worktree_path).not.toBeNull()
})

test('notify mode: a verify card does not block the combined epic worktree', async () => {
  const { db, boardId, finisher, task } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  const adhoc = db.addColumn(boardId, 'Ad-hoc')
  db.updateColumn(adhoc, { trigger: { harness: 'h', model: '', permission: 'full', prompt: 'x', onSuccess: null, onFailure: null } })
  const verify = db.createTask(boardId, adhoc, 'Verify: E')
  db.updateTask(verify, { epic_id: epic })
  db.setBlockers(verify, [a])
  await finisher.finishAndCleanup(a)
  expect(db.getEpic(epic)!.worktree_path).not.toBeNull()
})

test('non-notify boards never create a combined epic worktree', async () => {
  const { db, boardId, finisher, task } = setup('merge')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  await finisher.finish(a)
  expect(db.getEpic(epic)!.worktree_path).toBeNull()
})

test('removeEpicWorktree deletes the combined folder and clears the epic path', async () => {
  const { db, boardId, finisher, task } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  await finisher.finishAndCleanup(a)
  const combined = db.getEpic(epic)!.worktree_path!
  expect(existsSync(combined)).toBe(true)
  await finisher.removeEpicWorktree(epic)
  expect(existsSync(combined)).toBe(false)
  expect(db.getEpic(epic)!.worktree_path).toBeNull()
})

test('PR mode: a card whose only commits are its blockers\' merged work (a verify card) finishes without a PR', async () => {
  const { db, finisher, gh, task } = setup('pr')
  const a = await task('a')
  const b = await task('b')
  const verify = await task('verify', { blockers: [a, b], empty: true }) // two leaves: a real merge commit
  await finisher.finish(verify, { auto: true })
  const t = db.getTask(verify)
  expect(t.finish_error).toBeNull()
  expect(t.finished_at).not.toBeNull()
  expect(gh.filter((args) => args[1] === 'create')).toEqual([])
})

const autoBlockedCases = (['merge', 'pr', 'publish', 'notify'] as const).flatMap((mode) =>
  (['not_run', 'failed', 'environment_blocked', 'new-commit', 'dirty-worktree'] as const).map((scenario) => [mode, scenario] as const)
)

test.each(autoBlockedCases)('%s mode: automatic finish is blocked on %s verification', async (mode, scenario) => {
  const { db, repo, origin, finisher, gh, task, git, notes, requireVerification, seedRun } = setup(mode)
  requireVerification()
  const id = await task('feat')
  const wt = db.getTask(id).worktree_path!

  if (scenario === 'failed') await seedRun(id, 'failed')
  else if (scenario === 'environment_blocked') await seedRun(id, 'environment_blocked')
  else if (scenario !== 'not_run') {
    await seedRun(id, 'passed')
    if (scenario === 'new-commit') {
      writeFileSync(join(wt, 'later.txt'), 'later\n')
      sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'later')
    } else {
      writeFileSync(join(wt, 'dirty.txt'), 'dirty\n')
    }
  }

  const before = {
    mainHead: sh(repo, 'rev-parse', 'HEAD'),
    mainStatus: sh(repo, 'status', '--porcelain'),
    originRefs: sh(origin, 'for-each-ref', '--format=%(refname) %(objectname)'),
    wtHead: sh(wt, 'rev-parse', 'HEAD'),
    wtStatus: sh(wt, 'status', '--porcelain')
  }
  const commitAll = vi.spyOn(git, 'commitAll')
  const mergeIntoBase = vi.spyOn(git, 'mergeIntoBase')
  const push = vi.spyOn(git, 'push')
  const removeWorktree = vi.spyOn(git, 'removeWorktree')

  await expect(finisher.finish(id, { auto: true })).rejects.toThrow(/Required verification/)
  const t = db.getTask(id)
  expect(t.finish_error).toMatch(/Unit tests/)
  if (scenario === 'not_run') expect(t.finish_error).toMatch(/not_run/)
  if (scenario === 'failed') expect(t.finish_error).toMatch(/failed/)
  if (scenario === 'environment_blocked') expect(t.finish_error).toMatch(/environment_blocked/)
  if (scenario === 'new-commit') expect(t.finish_error).toMatch(/stale/)
  if (scenario === 'dirty-worktree') expect(t.finish_error).toMatch(/uncommitted changes/)
  expect(t.attention).toBe('failed')
  expect(t.worktree_path).toBe(wt)
  expect(existsSync(wt)).toBe(true)
  expect(commitAll).not.toHaveBeenCalled()
  expect(mergeIntoBase).not.toHaveBeenCalled()
  expect(push).not.toHaveBeenCalled()
  expect(removeWorktree).not.toHaveBeenCalled()
  expect(gh.filter((args) => args[1] === 'create')).toEqual([])
  expect(sh(repo, 'rev-parse', 'HEAD')).toBe(before.mainHead)
  expect(sh(repo, 'status', '--porcelain')).toBe(before.mainStatus)
  expect(sh(origin, 'for-each-ref', '--format=%(refname) %(objectname)')).toBe(before.originRefs)
  expect(sh(wt, 'rev-parse', 'HEAD')).toBe(before.wtHead)
  expect(sh(wt, 'status', '--porcelain')).toBe(before.wtStatus)
  expect(t.merged_at).toBeNull()
  expect(t.pr_url).toBeNull()
  expect(t.published_at).toBeNull()
  expect(t.finished_at).toBeNull()
  expect(notes.at(-1)).toMatch(/^Couldn't finish: feat \| /)
  expect(notes.at(-1)).toMatch(/Unit tests/)
})

test.each(['merge', 'pr', 'publish', 'notify'] as const)('%s mode: automatic finish accepts current passing verification', async (mode) => {
  const { db, finisher, task, requireVerification, seedRun } = setup(mode)
  requireVerification()
  const id = await task('feat')
  await seedRun(id, 'passed')

  await finisher.finish(id, { auto: true })
  const t = db.getTask(id)
  expect(t.finish_error).toBeNull()
  if (mode === 'merge') expect(t.merged_at).not.toBeNull()
  else if (mode === 'pr') expect(t.pr_url).not.toBeNull()
  else if (mode === 'publish') expect(t.published_at).not.toBeNull()
  else expect(t.finished_at).not.toBeNull()
})

test('automatic finish of a task with no branch is blocked when required verification is configured', async () => {
  const { db, boardId, finisher, notes, requireVerification } = setup('merge')
  requireVerification()
  const id = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'never-ran')

  await expect(finisher.finish(id, { auto: true })).rejects.toThrow(/Required verification/)
  expect(db.getTask(id).finish_error).toMatch(/no current revision/)
  expect(db.getTask(id).attention).toBe('failed')
  expect(notes.at(-1)).toMatch(/^Couldn't finish: never-ran \| /)
})

test('manual finish stays blocked until a human override with a reason is recorded; clearing blocks it again', async () => {
  const { db, finisher, task, api, requireVerification, seedRun } = setup('merge')
  requireVerification()
  const id = await task('feat')
  const runId = await seedRun(id, 'failed')
  const run = db.getVerificationRun(runId)!

  await expect(finisher.finish(id)).rejects.toThrow(/Required verification/)
  expect(db.getTask(id).merged_at).toBeNull()
  expect(db.getTask(id).finish_error).toMatch(/Unit tests/)

  await expect(api.overrideTaskVerification(id, '   ')).rejects.toThrow(/reason/i)
  const override = await api.overrideTaskVerification(id, '  Reviewed manually  ')
  expect(override).toMatchObject({ task_id: id, reason: 'Reviewed manually', commit_sha: run.commit_sha, invalidated_at: null })
  expect(override.actor.trim()).not.toBe('')
  expect(Number.isNaN(Date.parse(override.created_at))).toBe(false)
  expect(db.getVerificationRun(runId)?.outcome).toBe('failed') // an override never rewrites evidence

  await finisher.finish(id)
  expect(db.getTask(id).merged_at).not.toBeNull()
  expect(db.getVerificationRun(runId)?.outcome).toBe('failed')

  const other = await task('other')
  await seedRun(other, 'failed')
  await api.overrideTaskVerification(other, 'reviewed other')
  expect(api.clearTaskVerificationOverride(other)).toEqual({ ok: true })
  await expect(finisher.finish(other)).rejects.toThrow(/Required verification/)
  expect(db.getTask(other).merged_at).toBeNull()
  expect(db.getLatestTaskVerificationOverride(other)).toBeUndefined()
})

const overrideInvalidations: [string, (wt: string) => void][] = [
  ['a later commit', (wt) => {
    writeFileSync(join(wt, 'later.txt'), 'later\n')
    sh(wt, 'add', '.'); sh(wt, 'commit', '-qm', 'later')
  }],
  ['a dirty worktree edit', (wt) => {
    writeFileSync(join(wt, 'dirty.txt'), 'dirty\n')
  }]
]

test.each(overrideInvalidations)('a manual verification override is invalidated by %s', async (_label, mutate) => {
  const { db, repo, finisher, task, api, requireVerification, seedRun, git } = setup('merge')
  requireVerification()
  const id = await task('feat')
  const wt = db.getTask(id).worktree_path!
  await seedRun(id, 'failed')
  const override = await api.overrideTaskVerification(id, 'reviewed manually')
  mutate(wt)

  const before = {
    mainHead: sh(repo, 'rev-parse', 'HEAD'),
    mainStatus: sh(repo, 'status', '--porcelain'),
    wtStatus: sh(wt, 'status', '--porcelain')
  }
  const commitAll = vi.spyOn(git, 'commitAll')
  const mergeIntoBase = vi.spyOn(git, 'mergeIntoBase')
  const push = vi.spyOn(git, 'push')
  const removeWorktree = vi.spyOn(git, 'removeWorktree')

  await expect(finisher.finish(id)).rejects.toThrow(/Required verification/)
  expect(db.getTask(id).finish_error).toMatch(/stale/)
  expect(db.getTask(id).merged_at).toBeNull()
  expect(db.getLatestTaskVerificationOverride(id)?.invalidated_at).not.toBeNull()
  expect(commitAll).not.toHaveBeenCalled()
  expect(mergeIntoBase).not.toHaveBeenCalled()
  expect(push).not.toHaveBeenCalled()
  expect(removeWorktree).not.toHaveBeenCalled()
  expect(sh(repo, 'rev-parse', 'HEAD')).toBe(before.mainHead)
  expect(sh(repo, 'status', '--porcelain')).toBe(before.mainStatus)
  expect(sh(wt, 'status', '--porcelain')).toBe(before.wtStatus)
  expect(existsSync(wt)).toBe(true)
  expect(override.invalidated_at).toBeNull() // the stored row is invalidated, not the old copy
})

test('a task verification override persists across restart and authorizes only its current clean revision', async () => {
  const dbFile = join(mkdtempSync(join(tmpdir(), 'baton-finish-db-')), 'baton.db')
  const { db, makeFinisher, task, api, requireVerification, seedRun } = setup('merge', { dbFile })
  requireVerification()
  const current = await task('current')
  const changed = await task('changed')
  const changedWt = db.getTask(changed).worktree_path!
  await seedRun(current, 'failed')
  await seedRun(changed, 'failed')
  await api.overrideTaskVerification(current, 'reviewed current')
  await api.overrideTaskVerification(changed, 'reviewed changed')
  const changedOverride = db.getLatestTaskVerificationOverride(changed)!
  db.close()

  const reopened = createDb(dbFile)
  try {
    expect(reopened.getLatestTaskVerificationOverride(current)).toMatchObject({ task_id: current, reason: 'reviewed current' })
    expect(reopened.getLatestTaskVerificationOverride(changed)).toMatchObject({ task_id: changed, reason: 'reviewed changed' })

    // A commit after the restart makes the second override stale.
    writeFileSync(join(changedWt, 'later.txt'), 'later\n')
    sh(changedWt, 'add', '.'); sh(changedWt, 'commit', '-qm', 'later')
    const finisher = makeFinisher(reopened)

    await finisher.finish(current)
    expect(reopened.getTask(current).merged_at).not.toBeNull()

    await expect(finisher.finish(changed)).rejects.toThrow(/Required verification/)
    expect(reopened.getTask(changed).merged_at).toBeNull()
    const stale = reopened.getLatestTaskVerificationOverride(changed)!
    expect(stale.id).toBe(changedOverride.id)
    expect(stale.invalidated_at).not.toBeNull()
  } finally {
    reopened.close()
  }
})

/** Move a card into the board's done column. */
const toDone = (db: Db, boardId: number, id: number) => db.moveTask(id, db.getBoard(boardId).columns.find((c) => c.is_done)!.id, 0)

test('archiving a done column removes the archived cards\' worktrees, committing leftover work; the branch stays', async () => {
  const { db, boardId, repo, api, task } = setup('notify')
  const a = await task('a', { uncommitted: true }), b = await task('b')
  toDone(db, boardId, a)
  const { worktree_path: wt, branch } = db.getTask(a)
  api.archiveDone(db.getTask(a).column_id)
  await vi.waitFor(() => expect(db.getTask(a).worktree_path).toBeNull())
  expect(existsSync(wt!)).toBe(false)
  expect(sh(repo, 'show', `${branch}:a.txt`)).toBe('a') // leftover work saved to the branch
  expect(existsSync(db.getTask(b).worktree_path!)).toBe(true) // not archived: kept
})

test('sweep removes finished cards whose work landed (merged into origin, or PR merged/closed) and keeps the rest', async () => {
  const { db, boardId, repo, finisher, prLists, task, git } = setup('notify')
  const ids = {
    merged: await task('merged', { baseline: true }), pr: await task('pr'), closed: await task('closed'), open: await task('open'),
    unmerged: await task('unmerged', { baseline: true }), notDone: await task('notdone', { baseline: true }),
    otherFork: await task('otherfork'), edited: await task('edited')
  }
  for (const k of ['merged', 'pr', 'closed', 'open', 'unmerged', 'otherFork', 'edited'] as const) toDone(db, boardId, ids[k])
  sh(repo, 'merge', '-q', '--no-ff', '-m', 'm', db.getTask(ids.merged).branch!); sh(repo, 'push', '-q', 'origin', 'main'); sh(repo, 'fetch', '-q', 'origin')
  sh(repo, 'merge', '-q', '--no-ff', '-m', 'm', db.getTask(ids.notDone).branch!) // merged, but the card isn't in Done
  prLists.set(db.getTask(ids.pr).branch!, [{ state: 'MERGED' }])
  prLists.set(db.getTask(ids.closed).branch!, [{ state: 'CLOSED' }])
  prLists.set(db.getTask(ids.open).branch!, [{ state: 'CLOSED' }, { state: 'OPEN' }])
  prLists.set(db.getTask(ids.otherFork).branch!, [{ state: 'MERGED', headRefOid: 'f'.repeat(40) }]) // same name, someone else's branch
  prLists.set(db.getTask(ids.edited).branch!, [{ state: 'MERGED' }])
  writeFileSync(join(db.getTask(ids.edited).worktree_path!, 'more.txt'), 'still working\n') // landed, but edited since
  const paths = Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, db.getTask(id).worktree_path!]))

  expect(await finisher.sweep()).toBe(0) // without checkLanded only archived cards go
  expect(await finisher.sweep(true)).toBe(3)
  for (const k of ['merged', 'pr', 'closed']) expect(existsSync(paths[k])).toBe(false)
  for (const k of ['open', 'unmerged', 'notDone', 'otherFork', 'edited']) expect(existsSync(paths[k])).toBe(true)
  expect(await git.hasRef(repo, `refs/heads/${db.getTask(ids.merged).branch}`)).toBe(true)
})

test('sweep skips a card with a session running', async () => {
  const { db, boardId, finisher, task, setActive } = setup('notify')
  const a = await task('a')
  toDone(db, boardId, a)
  db.archiveDone(db.getTask(a).column_id)
  setActive(new Set([a]))
  expect(await finisher.sweep()).toBe(0)
  expect(existsSync(db.getTask(a).worktree_path!)).toBe(true)
})

test('sweep removes an epic\'s combined worktree once all its cards are archived', async () => {
  const { db, boardId, finisher, task } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  await finisher.finishAndCleanup(a)
  const combined = db.getEpic(epic)!.worktree_path!
  await finisher.sweep()
  expect(existsSync(combined)).toBe(true) // card not archived yet
  toDone(db, boardId, a)
  db.archiveDone(db.getTask(a).column_id)
  await finisher.sweep()
  expect(existsSync(combined)).toBe(false)
  expect(db.getEpic(epic)!.worktree_path).toBeNull()
})

test('unused worktrees: lists folders no card or epic points to, removes only those', async () => {
  const { db, boardId, finisher, worktreeRoot, git, repo } = setup('notify')
  const orphan = join(worktreeRoot, String(boardId), 'leftover')
  await git.ensureWorktree(repo, 'main', 'baton/leftover', orphan)
  const goneBoard = join(worktreeRoot, '999', '7')
  mkdirSync(goneBoard, { recursive: true })
  const used = join(worktreeRoot, String(boardId), 'used')
  mkdirSync(used, { recursive: true })
  const t = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'u')
  db.setTaskState(t, { worktree_path: used })
  const planning = join(worktreeRoot, String(boardId), 'epic-5')
  mkdirSync(planning)

  expect(finisher.orphanWorktrees((d) => d === planning).sort()).toEqual([goneBoard, orphan].sort())
  await expect(finisher.removeOrphanWorktree(used)).rejects.toThrow(/not an unused worktree/)
  await finisher.removeOrphanWorktree(orphan)
  await finisher.removeOrphanWorktree(goneBoard)
  expect(existsSync(orphan) || existsSync(goneBoard)).toBe(false)
  expect(existsSync(used)).toBe(true)
})
