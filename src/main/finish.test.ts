import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import type { FinishMode, VerificationCheck, VerificationOutcome } from '../shared/types'
import { createApi } from './api'
import { createDb, type Db } from './db'
import { createFinisher } from './finish'
import { createRunner, type RunnerDeps } from './runner'
import { fake } from '../../test/fake-harness'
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
  const notes: string[] = [] // notifications: "title | body"
  const worktreeRoot = join(root, 'worktrees')
  const ghFn = async (args: string[]) => {
    gh.push(args)
    if (args[0] === 'pr' && args[1] === 'view') {
      const pr = prs.get(args[2])
      return pr ? { code: 0, stdout: JSON.stringify(pr), stderr: '' } : { code: 1, stdout: '', stderr: 'no pull requests found' }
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
  const makeApi = (runner?: ReturnType<typeof createRunner>) => createApi({
    limits: {} as never,
    db, git, verification: (taskId) => evaluateTaskVerification({ db, git }, taskId),
    runner: runner ?? { pump: () => {}, onEnter: () => {} } as never, breakdowns: {} as never, finisher, prs: {} as never,
    harnesses: [], exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  return { db, boardId, repo, origin, finisher, makeFinisher, gh, prs, task, git, notes, worktreeRoot, api: makeApi(), makeApi, requireVerification, seedRun, dbFile: o.dbFile, setActive: (s: Set<number>) => { active = s } }
}

function combinedRunner(env: ReturnType<typeof setup>, model: string, spawnAgent: RunnerDeps['spawn'] = spawn) {
  const harness = { ...fake, sessionArgs: (options: Parameters<typeof fake.sessionArgs>[0]) =>
    fake.sessionArgs({ ...options, model }) }
  return createRunner({
    db: env.db, git: env.git, worktreeRoot: env.worktreeRoot,
    harnesses: [harness], resolveBin: () => process.execPath, spawn: spawnAgent, push: () => {}
  })
}

test('combined card queues behind every source and keeps the original base for its diff', async () => {
  const env = setup('pr')
  const { db, boardId, repo, task } = env
  const epicId = db.createEpic(boardId, 'Search', '', '#000')
  const index = await task('index', { epic: epicId })
  const views = await task('views', { epic: epicId })
  for (const id of [index, views]) {
    db.setStatus(id, 'queued')
    db.setStatus(id, 'idle')
  }
  const runner = combinedRunner(env, 'ok')
  const api = env.makeApi(runner)
  const id = api.createEpicContextTask(epicId)
  const backlog = db.getBoard(boardId).columns.find((c) => c.shared_role === 'backlog')!
  expect(db.getTask(id)).toMatchObject({ status: 'queued', column_id: backlog.id, blocked_by: [index, views], worktree_path: null })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  db.moveTask(index, done.id, 0)
  runner.pump()
  expect(db.listRuns(id)).toHaveLength(0)
  db.moveTask(views, done.id, 0)
  runner.pump()
  await vi.waitFor(() => expect(db.getTask(id).status).toBe('succeeded'))
  const card = db.getTask(id)
  expect(card).toMatchObject({ column_id: backlog.id, uses_epic_context: true, epic_base_sha: sh(repo, 'rev-parse', 'HEAD') })
  expect(readFileSync(join(card.worktree_path!, 'index.txt'), 'utf8')).toBe('index\n')
  expect(readFileSync(join(card.worktree_path!, 'views.txt'), 'utf8')).toBe('views\n')
  expect(card.merge_base).toBe(sh(card.worktree_path!, 'rev-parse', 'HEAD'))
  expect(await api.getChanges(id)).toContain('+++ b/index.txt')
  expect(await api.getChanges(id)).toContain('+++ b/views.txt')
})

test('a combined card uses a descendant that already resolved its ancestor’s conflict with main', async () => {
  const env = setup('pr')
  const { db, boardId, git, repo, task } = env
  const epicId = db.createEpic(boardId, 'Search', '', '#000')
  const first = await task('index', { epic: epicId })
  const firstDir = db.getTask(first).worktree_path!
  writeFileSync(join(firstDir, 'a.txt'), 'index implementation\n')
  await git.commitAll(firstDir, 'Implement indexing')
  const second = await task('views', { epic: epicId, blockers: [first] })
  const secondDir = db.getTask(second).worktree_path!

  writeFileSync(join(repo, 'a.txt'), 'changed upstream\n')
  await git.commitAll(repo, 'Change the same line upstream')
  sh(repo, 'push', '-q', 'origin', 'main')
  const base = await git.headSha(repo)
  expect(await git.merge(secondDir, base)).toMatchObject({ ok: false, conflicts: ['a.txt'] })
  writeFileSync(join(secondDir, 'a.txt'), 'index implementation updated for upstream\n')
  await git.commitAll(secondDir, 'Resolve against upstream')
  const tip = await git.headSha(secondDir)

  const done = db.getBoard(boardId).columns.find((column) => column.is_done)!
  for (const source of [first, second]) db.moveTask(source, done.id, 0)
  const id = env.makeApi(combinedRunner(env, 'ok')).createEpicContextTask(epicId)
  await vi.waitFor(() => expect(db.getTask(id).status).toBe('succeeded'))
  const combined = db.getTask(id)
  expect(combined.epic_base_sha).toBe(base)
  expect(await git.isAncestor(repo, tip, combined.merge_base!)).toBe(true)
  expect(readFileSync(join(combined.worktree_path!, 'a.txt'), 'utf8')).toBe('index implementation updated for upstream\n')
  expect(readFileSync(join(firstDir, 'a.txt'), 'utf8')).toBe('index implementation\n')
})

test.each([true, false])('a combined card keeps the conflict and only accepts a committed resolution (%s)', async (resolveConflict) => {
  const env = setup('pr')
  const { db, boardId, git, task } = env
  const epicId = db.createEpic(boardId, 'Search', '', '#000')
  const first = await task('index', { epic: epicId, empty: true })
  const second = await task('views', { epic: epicId, empty: true })
  const third = await task('browser', { epic: epicId })
  const [firstDir, secondDir] = [first, second].map((id) => db.getTask(id).worktree_path!)
  for (const [dir, content] of [[firstDir, 'one'], [secondDir, 'two']]) {
    writeFileSync(join(dir, 'a.txt'), content)
    await git.commitAll(dir, content)
  }
  const thirdTip = await git.headSha(db.getTask(third).worktree_path!)
  const runner = combinedRunner(env, 'ask', (bin, args, options) => {
    const dir = String(options.cwd)
    if (args.at(-1) && resolveConflict) {
      writeFileSync(join(dir, 'a.txt'), 'one and two')
      sh(dir, 'add', 'a.txt')
      sh(dir, 'commit', '-qm', 'Resolve both changes')
      sh(dir, 'merge', '--no-edit', thirdTip)
    }
    return spawn(bin, args, options)
  })
  const id = env.makeApi(runner).createEpicContextTask(epicId)
  await vi.waitFor(() => expect(db.getTask(id).status).toBe('waiting'))
  const before = db.getTask(id)
  const [run] = db.listRuns(id)
  expect(before.merge_base).toBeNull()
  expect(await git.hasRef(before.worktree_path!, 'MERGE_HEAD')).toBe(true)
  expect(db.runEvents(run.id)).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'user', text: expect.stringContaining(thirdTip) }),
    expect.objectContaining({ kind: 'info', text: expect.stringContaining('conflicted in a.txt') })
  ]))
  runner.answer(id, 'Keep both')
  await vi.waitFor(() => expect(db.getTask(id).status).toBe(resolveConflict ? 'succeeded' : 'failed'))
  expect(db.getTask(id).worktree_path).toBe(before.worktree_path)
  expect(db.listRuns(id)).toHaveLength(1)
  expect(readFileSync(join(firstDir, 'a.txt'), 'utf8')).toBe('one')
  expect(readFileSync(join(secondDir, 'a.txt'), 'utf8')).toBe('two')
  if (resolveConflict) {
    expect(readFileSync(join(before.worktree_path!, 'a.txt'), 'utf8')).toBe('one and two')
    expect(readFileSync(join(before.worktree_path!, 'browser.txt'), 'utf8')).toBe('browser\n')
    expect(db.getTask(id).merge_base).toBe(await git.headSha(before.worktree_path!))
  } else {
    expect(db.getTask(id).merge_base).toBeNull()
    expect(db.listRuns(id)[0].summary).toContain('combined checkout is incomplete')
  }
})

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
  expect(Object.fromEntries(db.getBoard(boardId).tasks.map((t) => [t.title, t.attention])))
    .toEqual({ manual: null, feat: 'done', 'never-ran': null, broken: 'failed' })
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

test('notify mode: finish commits leftover work, removes the worktree, keeps the branch, moves the card to Done; no gh, push or merge', async () => {
  const { db, boardId, repo, git, finisher, gh, notes, task } = setup('notify')
  const id = await task('feat', { uncommitted: true })
  const wt = db.getTask(id).worktree_path!
  db.setTaskState(id, { finish_error: 'prev error' })
  const pushSpy = vi.spyOn(git, 'push'), mergeSpy = vi.spyOn(git, 'mergeIntoBase')

  await finisher.finish(id)
  const t = db.getTask(id)
  expect(t.finished_at).not.toBeNull()
  expect(t.finish_error).toBeNull()
  expect(t.attention).toBeNull()
  expect(notes).toHaveLength(0) // manual finish sends no system notification
  expect(t.worktree_path).toBeNull()
  expect(existsSync(wt)).toBe(false)
  expect(sh(repo, 'show', `${t.branch}:feat.txt`)).toBe('feat') // leftover work committed to the branch first
  expect(sh(repo, 'branch', '--list', t.branch!)).toContain(t.branch!)
  expect(t.column_id).toBe(db.getBoard(boardId).columns.find((c) => c.is_done)!.id)
  expect(pushSpy).not.toHaveBeenCalled()
  expect(mergeSpy).not.toHaveBeenCalled()
  expect(gh).toHaveLength(0)
})

test('notify mode: auto-finish sets attention: done, finished_at, and notifies', async () => {
  const { db, finisher, notes, task } = setup('notify')
  const id = await task('task-wt')
  await finisher.finish(id, { auto: true })
  const t = db.getTask(id)
  expect(t.attention).toBe('done')
  expect(t.finished_at).not.toBeNull()
  expect(notes).toContain(`Finished: task-wt | Finished: ${t.branch} kept`)
})

test('notify mode: never-ran task quietly skips on auto-finish and throws on manual finish', async () => {
  const { db, boardId, finisher } = setup('notify')
  const id = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'idle')

  await finisher.finish(id, { auto: true })
  expect(db.getTask(id).finish_error).toBeNull()
  expect(db.getTask(id).finished_at).toBeNull()

  await expect(finisher.finish(id)).rejects.toThrow(/no branch/)
})

test('a card following someone\'s PR finishes without pushing: marked finished, worktree removed, moved to Done', async () => {
  const { db, boardId, git, finisher, gh, task } = setup('pr')
  const id = await task('review', { uncommitted: true })
  db.setTaskState(id, { pr_number: 7, pr_url: 'https://github.com/o/r/pull/7' })
  const pushSpy = vi.spyOn(git, 'push')
  await finisher.finish(id)
  const t = db.getTask(id)
  expect(t.finished_at).not.toBeNull()
  expect(t.worktree_path).toBeNull()
  expect(t.column_id).toBe(db.getBoard(boardId).columns.find((c) => c.is_done)!.id)
  expect(pushSpy).not.toHaveBeenCalled()
  expect(gh).toHaveLength(0)
})

test('a failed finish leaves the card where it was, with the reason', async () => {
  const { db, boardId, finisher, task, repo } = setup('merge')
  const id = await task('feat')
  writeFileSync(join(repo, 'a.txt'), 'dirty main\n')
  const column = db.getTask(id).column_id
  await expect(finisher.finish(id)).rejects.toThrow()
  expect(db.getTask(id).column_id).toBe(column)
  expect(db.getTask(id).finish_error).toBeTruthy()
  expect(db.getTask(id).worktree_path).not.toBeNull()
  void boardId
})

test('notify mode: finishing the last epic task creates one combined worktree with every branch merged', async () => {
  const { db, boardId, finisher, task, worktreeRoot } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  const b = await task('b', { epic, blockers: [a] })
  await finisher.finish(a)
  expect(db.getEpic(epic)!.worktree_path).toBeNull() // b is still open
  await finisher.finish(b)
  const combined = db.getEpic(epic)!.worktree_path!
  expect(combined).toBe(join(worktreeRoot, String(boardId), `epic-${epic}-combined`))
  expect(existsSync(join(combined, 'a.txt'))).toBe(true)
  expect(existsSync(join(combined, 'b.txt'))).toBe(true)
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
  await finisher.finish(a)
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
  await finisher.finish(a)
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

test('removeDone: a card sitting in Done (from an older version) loses its worktree; others and running ones keep theirs', async () => {
  const { db, boardId, finisher, task, setActive } = setup('notify')
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!.id
  const old = await task('old'), busy = await task('busy'), open = await task('open')
  db.moveTask(old, done, 0); db.moveTask(busy, done, 0)
  setActive(new Set([busy]))
  expect(await finisher.removeDone()).toBe(1)
  expect(db.getTask(old).worktree_path).toBeNull()
  expect(existsSync(db.getTask(busy).worktree_path!)).toBe(true)
  expect(existsSync(db.getTask(open).worktree_path!)).toBe(true)
})

test('the board purge sweeps only that board\'s finished worktrees', async () => {
  const { db, boardId, api, repo, git, task, worktreeRoot } = setup('notify')
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!.id
  const mine = await task('mine')
  db.moveTask(mine, done, 0)

  // Another board with its own finished card: the purge must not touch it.
  const other = db.createBoard('other', repo, 'main', 'h', 'notify')
  const otherDone = db.getBoard(other).columns.find((c) => c.is_done)!.id
  const theirs = db.createTask(other, otherDone, 'theirs')
  const wt = join(worktreeRoot, 'wt-other')
  await git.ensureWorktree(repo, 'main', 'baton/other-theirs', wt)
  db.setTaskState(theirs, { worktree_path: wt })

  expect(await api.purgeWorktrees(boardId)).toBe(1)
  expect(db.getTask(mine).worktree_path).toBeNull()
  expect(db.getTask(theirs).worktree_path).toBe(wt)
  expect(existsSync(wt)).toBe(true)
})

test('removeDone removes an epic\'s combined worktree once all its cards are archived', async () => {
  const { db, boardId, finisher, task } = setup('notify')
  const epic = db.createEpic(boardId, 'E', 'd', '#000')
  const a = await task('a', { epic })
  await finisher.finish(a)
  const combined = db.getEpic(epic)!.worktree_path!
  await finisher.removeDone()
  expect(existsSync(combined)).toBe(true) // card not archived yet
  db.archiveDone(db.getTask(a).column_id)
  await finisher.removeDone()
  expect(existsSync(combined)).toBe(false)
  expect(db.getEpic(epic)!.worktree_path).toBeNull()
})

test('a board lists its worktrees with their owners; only an unused folder can be removed', async () => {
  const { db, boardId, finisher, worktreeRoot, git, repo, task } = setup('notify')
  const card = await task('card')
  const orphan = join(worktreeRoot, String(boardId), 'leftover')
  await git.ensureWorktree(repo, 'main', 'baton/leftover', orphan)
  const planning = join(worktreeRoot, String(boardId), 'epic-5')
  mkdirSync(planning)
  const inUse = (d: string) => d === planning

  const list = finisher.worktrees(boardId, inUse)
  expect(list).toContainEqual({ path: db.getTask(card).worktree_path, taskId: card, title: 'card' })
  expect(list).toContainEqual({ path: orphan })
  expect(list).toContainEqual({ path: planning, session: true })
  await expect(finisher.removeUnusedWorktree(boardId, db.getTask(card).worktree_path!, inUse)).rejects.toThrow(/in use/)
  await expect(finisher.removeUnusedWorktree(boardId, planning, inUse)).rejects.toThrow(/in use/)
  await expect(finisher.removeUnusedWorktree(boardId, '/etc', inUse)).rejects.toThrow(/not one of this board/)
  await finisher.removeUnusedWorktree(boardId, orphan, inUse)
  expect(existsSync(orphan)).toBe(false)
})

test('removeDone keeps the worktree of a Done card whose finish failed (its work is not delivered yet)', async () => {
  const { db, boardId, finisher, task } = setup('notify')
  const id = await task('x')
  db.moveTask(id, db.getBoard(boardId).columns.find((c) => c.is_done)!.id, 0)
  db.setTaskState(id, { finish_error: 'verification required' })
  expect(await finisher.removeDone()).toBe(0)
  expect(existsSync(db.getTask(id).worktree_path!)).toBe(true)
})

test('finish does not pull a card into Done that the user moved, or that started a session, while finishing', async () => {
  const { db, boardId, finisher, task, setActive } = setup('pr')
  const cols = db.getBoard(boardId).columns
  const id = await task('x')
  const p = finisher.finish(id)
  db.moveTask(id, cols[1].id, 0) // the user drags it elsewhere meanwhile
  await p
  expect(db.getTask(id).column_id).toBe(cols[1].id)

  const y = await task('y')
  setActive(new Set([y])) // a session is running: the finish refuses, nothing moves
  await expect(finisher.finish(y)).rejects.toThrow(/still running/)
  expect(db.getTask(y).column_id).toBe(cols[0].id)
})
