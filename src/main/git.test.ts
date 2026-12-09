import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createGit } from './git'
import { exec } from './proc'

const sh = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd }).toString()

/** Repo on main with a.txt, plus worktrees for a blocker and a dependent task. */
function repo() {
  const dir = mkdtempSync(join(tmpdir(), 'baton-git-'))
  sh(dir, 'init', '-q', '-b', 'main')
  writeFileSync(join(dir, 'a.txt'), 'base\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'init')
  return dir
}

test('merge: clean merge brings the blocker branch in; second merge is a no-op', async () => {
  const git = createGit(exec)
  const dir = repo()
  const blocker = join(dir, '..', `${dir.split('/').pop()}-b`), dep = join(dir, '..', `${dir.split('/').pop()}-d`)
  await git.ensureWorktree(dir, 'main', 'baton/1-b', blocker)
  await git.ensureWorktree(dir, 'main', 'baton/2-d', dep)
  writeFileSync(join(blocker, 'b.txt'), 'from blocker\n')
  expect(await git.isDirty(blocker)).toBe(true)
  await git.commitAll(blocker, 'leftover')
  expect(await git.isDirty(blocker)).toBe(false)
  expect(await git.merge(dep, 'baton/1-b')).toMatchObject({ ok: true, changed: true })
  expect(readFileSync(join(dep, 'b.txt'), 'utf8')).toBe('from blocker\n')
  expect(await git.merge(dep, 'baton/1-b')).toMatchObject({ ok: true, changed: false })
})

test('merge: a conflict is left in progress with the files listed; abortMerge cleans it up', async () => {
  const git = createGit(exec)
  const dir = repo()
  const blocker = join(dir, '..', `${dir.split('/').pop()}-b`), dep = join(dir, '..', `${dir.split('/').pop()}-d`)
  await git.ensureWorktree(dir, 'main', 'baton/1-b', blocker)
  await git.ensureWorktree(dir, 'main', 'baton/2-d', dep)
  writeFileSync(join(blocker, 'a.txt'), 'blocker\n'); await git.commitAll(blocker, 'b')
  writeFileSync(join(dep, 'a.txt'), 'dep\n'); await git.commitAll(dep, 'd')
  const r = await git.merge(dep, 'baton/1-b')
  expect(r).toMatchObject({ ok: false, conflicts: ['a.txt'] })
  await git.abortMerge(dep)
  expect(await git.isDirty(dep)).toBe(false)
  expect(readFileSync(join(dep, 'a.txt'), 'utf8')).toBe('dep\n')
})

test('assertBranch: existing branches pass; option-like, invalid and missing names are refused', async () => {
  const git = createGit(exec)
  const dir = repo()
  await expect(git.assertBranch(dir, 'main')).resolves.toBeUndefined()
  await expect(git.assertBranch(dir, '--output=/tmp/x')).rejects.toThrow(/not a valid branch/)
  await expect(git.assertBranch(dir, 'a..b')).rejects.toThrow(/not a valid branch/)
  await expect(git.assertBranch(dir, '')).rejects.toThrow(/not a valid branch/)
  await expect(git.assertBranch(dir, 'nope')).rejects.toThrow(/doesn't exist/)
})

test('branchTaken sees exact local branches only; isValidBranchName validates without option injection', async () => {
  const git = createGit(exec)
  const dir = repo()
  expect(await git.branchTaken(dir, 'x-1')).toBe(false)
  expect(await git.branchTaken(dir, 'main')).toBe(true)
  sh(dir, 'branch', 'x-1')
  expect(await git.branchTaken(dir, 'x-1')).toBe(true)
  expect(await git.branchTaken(dir, 'x')).toBe(false) // not a prefix/tail match

  expect(await git.isValidBranchName(dir, 'feat/login')).toBe(true)
  expect(await git.isValidBranchName(dir, 'a b')).toBe(false)
  expect(await git.isValidBranchName(dir, 'a..b')).toBe(false)
  expect(await git.isValidBranchName(dir, '')).toBe(false)
  expect(await git.isValidBranchName(dir, '--output=/tmp/x')).toBe(false)
})

test('defaultBranch prefers origin/HEAD over the checked-out branch; branches lists local ones', async () => {
  const git = createGit(exec)
  const dir = repo()
  sh(dir, 'checkout', '-qb', 'feature')
  expect(await git.defaultBranch(dir)).toBe('feature') // no remote: the checked-out branch
  const origin = `${dir}-origin.git`
  execFileSync('git', ['init', '-q', '--bare', origin])
  sh(dir, 'remote', 'add', 'origin', origin); sh(dir, 'push', '-q', 'origin', 'main')
  sh(dir, 'remote', 'set-head', 'origin', 'main')
  expect(await git.defaultBranch(dir)).toBe('main')
  expect((await git.branches(dir)).sort()).toEqual(['feature', 'main'])
})

test('git runs untranslated, with the PATH as it is at call time (the login-shell PATH is adopted after startup)', async () => {
  const envs: NodeJS.ProcessEnv[] = []
  const git = createGit(async (_bin, _args, opts) => { envs.push(opts!.env!); return { code: 0, stdout: '', stderr: '' } })
  const path = process.env.PATH
  try {
    process.env.PATH = '/adopted/later'
    await git.isDirty('/x')
  } finally {
    process.env.PATH = path
  }
  expect(envs[0]).toMatchObject({ PATH: '/adopted/later', LC_ALL: 'C' })
})

test('remoteHasBranch: false only when origin lacks the branch, not when origin is unreachable', async () => {
  const git = createGit(exec)
  const dir = repo()
  const origin = `${dir}-origin.git`
  execFileSync('git', ['init', '-q', '--bare', origin])
  sh(dir, 'remote', 'add', 'origin', origin); sh(dir, 'push', '-q', 'origin', 'main')
  expect(await git.remoteHasBranch(dir, 'main')).toBe(true)
  expect(await git.remoteHasBranch(dir, 'gone')).toBe(false)
  sh(dir, 'push', '-q', 'origin', 'main:team/x')
  expect(await git.remoteHasBranch(dir, 'x')).toBe(false) // not tail-matched against team/x
  sh(dir, 'remote', 'set-url', 'origin', `${dir}-nowhere.git`)
  expect(await git.remoteHasBranch(dir, 'gone')).toBe(true) // unknown: let the push report the real error
})

test('diff and diffBranch support ignoreWhitespace (-w)', async () => {
  const git = createGit(exec)
  const dir = repo()
  const wt = join(dir, '..', `${dir.split('/').pop()}-ws`)
  await git.ensureWorktree(dir, 'main', 'baton/1-ws', wt)
  writeFileSync(join(wt, 'a.txt'), '  base\n')
  await git.commitAll(wt, 'indent only')

  expect(await git.diff(wt, 'main')).toContain('+  base')
  expect(await git.diff(wt, 'main', { ignoreWhitespace: true })).toBe('(no changes)')

  expect(await git.diffBranch(dir, 'main', 'baton/1-ws')).toContain('+  base')
  expect(await git.diffBranch(dir, 'main', 'baton/1-ws', { ignoreWhitespace: true })).toBe('(no changes)')
})

test('logOneline and diffStat compactly summarize committed work since base', async () => {
  const git = createGit(exec)
  const dir = repo()
  const wt = join(dir, '..', `${dir.split('/').pop()}-handoff`)
  await git.ensureWorktree(dir, 'main', 'baton/1-handoff', wt)
  writeFileSync(join(wt, 'a.txt'), 'changed\n')
  await git.commitAll(wt, 'change a')
  writeFileSync(join(wt, 'b.txt'), 'new\n')
  await git.commitAll(wt, 'add b')

  const log = (await git.logOneline(wt, 'main')).split('\n')
  expect(log).toHaveLength(2)
  expect(log[0]).toMatch(/ add b$/)
  expect(log[1]).toMatch(/ change a$/)
  const stat = await git.diffStat(wt, 'main')
  expect(stat).toContain('a.txt')
  expect(stat).toContain('b.txt')
  expect(stat).toMatch(/2 files changed/)

  expect(await git.logOneline(wt, 'not-a-base')).toBe('')
  expect(await git.diffStat(wt, 'not-a-base')).toBe('')
})

test('hasOwnCommits: clean blocker merges are not own work; a conflict resolution or a commit is; a missing branch throws', async () => {
  const dir = repo(), git = createGit(exec)
  const commit = (branch: string, from: string, file: string, text: string) => {
    sh(dir, 'checkout', '-q', '-b', branch, from); writeFileSync(join(dir, file), text)
    sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', branch)
  }
  commit('a', 'main', 'x.txt', 'a\n')
  commit('b', 'main', 'y.txt', 'b\n')
  sh(dir, 'checkout', '-q', '-b', 'clean', 'a'); sh(dir, 'merge', '-q', '--no-edit', 'b') // a real, clean merge commit
  expect(await git.hasOwnCommits(dir, 'clean', ['main', 'a', 'b'])).toBe(false)

  commit('p', 'main', 'f.txt', 'p\n')
  commit('q', 'main', 'f.txt', 'q\n')
  sh(dir, 'checkout', '-q', '-b', 'resolved', 'p')
  try { sh(dir, 'merge', '-q', 'q') } catch { /* conflict, resolved below */ }
  writeFileSync(join(dir, 'f.txt'), 'pq\n'); sh(dir, 'commit', '-qam', 'resolve')
  expect(await git.hasOwnCommits(dir, 'resolved', ['main', 'p', 'q'])).toBe(true)

  commit('own', 'clean', 'z.txt', 'z\n')
  expect(await git.hasOwnCommits(dir, 'own', ['main', 'a', 'b'])).toBe(true)
  expect(await git.hasOwnCommits(dir, 'clean', ['main', 'a', 'gone'])).toBe(true) // a missing blocker is just not excluded
  await expect(git.hasOwnCommits(dir, 'gone', ['main'])).rejects.toThrow()
})

/** `dir` cloned from a bare remote, plus a second clone used to push new commits to the remote. */
function withRemote() {
  const root = mkdtempSync(join(tmpdir(), 'baton-remote-'))
  const remote = join(root, 'remote.git'), dir = join(root, 'repo'), other = join(root, 'other')
  sh(root, 'init', '-q', '--bare', '-b', 'main', remote)
  sh(root, 'clone', '-q', remote, dir); sh(root, 'clone', '-q', remote, other)
  writeFileSync(join(other, 'a.txt'), 'base\n'); sh(other, 'add', '.'); sh(other, 'commit', '-qm', 'init'); sh(other, 'push', '-q', 'origin', 'HEAD:main')
  sh(dir, 'pull', '-q', 'origin', 'main')
  const pushNew = (name: string) => { writeFileSync(join(other, name), 'x\n'); sh(other, 'add', '.'); sh(other, 'commit', '-qm', name); sh(other, 'push', '-q', 'origin', 'HEAD:main') }
  return { root, dir, pushNew }
}

test('ensureWorktree: a new branch starts from the freshly fetched origin base, not a stale local one', async () => {
  const git = createGit(exec)
  const { root, dir, pushNew } = withRemote()
  pushNew('new.txt') // the remote moves on; the local main is not pulled
  const wt = join(root, 'wt')
  await git.ensureWorktree(dir, 'main', 'baton/1-a', wt)
  expect(readFileSync(join(wt, 'new.txt'), 'utf8')).toBe('x\n')
})

test('ensureWorktree: cards started together queue their repo fetches instead of racing on the ref lock', async () => {
  const git = createGit(exec)
  const { root, dir, pushNew } = withRemote()
  pushNew('new.txt')
  const ids = [1, 2, 3, 4, 5, 6, 7, 8]
  await Promise.all(ids.map(i => git.ensureWorktree(dir, 'main', `baton/${i}-a`, join(root, `wt${i}`))))
  for (const i of ids) expect(readFileSync(join(root, `wt${i}`, 'new.txt'), 'utf8')).toBe('x\n')
})

test('ensureWorktree: local base commits that were never pushed are kept', async () => {
  const git = createGit(exec)
  const { root, dir, pushNew } = withRemote()
  writeFileSync(join(dir, 'local.txt'), 'l\n'); sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'local')
  pushNew('new.txt')
  const wt = join(root, 'wt')
  await git.ensureWorktree(dir, 'main', 'baton/1-a', wt)
  expect(readFileSync(join(wt, 'local.txt'), 'utf8')).toBe('l\n') // diverged: stay on the local base
})

test('ensureWorktree: a failed fetch is an error, and nothing is created', async () => {
  const git = createGit(exec)
  const { root, dir } = withRemote()
  sh(dir, 'remote', 'set-url', 'origin', join(root, 'gone.git'))
  const wt = join(root, 'wt')
  await expect(git.ensureWorktree(dir, 'main', 'baton/1-a', wt)).rejects.toThrow(/Could not fetch the latest main from origin/)
  expect(await git.hasRef(dir, 'refs/heads/baton/1-a')).toBe(false)
})

test('ensureWorktree: no origin, or a base origin never had, starts from the local base', async () => {
  const git = createGit(exec)
  const local = repo()
  await git.ensureWorktree(local, 'main', 'baton/1-a', join(local, '..', `${local.split('/').pop()}-a`))
  const { root, dir } = withRemote()
  sh(dir, 'checkout', '-qb', 'only-local')
  await git.ensureWorktree(dir, 'only-local', 'baton/2-b', join(root, 'wt'))
  expect(await git.hasRef(dir, 'refs/heads/baton/2-b')).toBe(true)
})

test('checkoutBase: a detached checkout of the freshly fetched base, replacing an old one', async () => {
  const git = createGit(exec)
  const { root, dir, pushNew } = withRemote()
  const wt = join(root, 'epic')
  await git.checkoutBase(dir, 'main', wt)
  pushNew('new.txt')
  await git.checkoutBase(dir, 'main', wt) // second planning run: up to date again
  expect(readFileSync(join(wt, 'new.txt'), 'utf8')).toBe('x\n')
  expect(sh(wt, 'status', '--short', '--branch')).toMatch(/HEAD \(no branch\)/)
})

test('branchSha returns a local branch SHA even when another branch is checked out', async () => {
  const git = createGit(exec)
  const dir = repo()
  const mainSha = sh(dir, 'rev-parse', 'HEAD').toString().trim()
  expect(await git.branchSha(dir, 'main')).toBe(mainSha)

  sh(dir, 'checkout', '-qb', 'feature')
  writeFileSync(join(dir, 'feature.txt'), 'feature\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'feature')
  const featureSha = sh(dir, 'rev-parse', 'HEAD').toString().trim()
  expect(await git.branchSha(dir, 'feature')).toBe(featureSha)
  expect(await git.branchSha(dir, 'main')).toBe(mainSha) // not the checked-out branch
})

test('branchSha follows a branch after a new commit', async () => {
  const git = createGit(exec)
  const dir = repo()
  const before = await git.branchSha(dir, 'main')
  writeFileSync(join(dir, 'a.txt'), 'next\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'next')
  const after = await git.branchSha(dir, 'main')
  expect(after).not.toBe(before)
  expect(after).toBe(sh(dir, 'rev-parse', 'HEAD').toString().trim())
})

test('branchSha handles slash-containing branch names and returns empty for a missing branch', async () => {
  const git = createGit(exec)
  const dir = repo()
  sh(dir, 'checkout', '-qb', 'team/feature/x')
  const sha = sh(dir, 'rev-parse', 'HEAD').toString().trim()
  expect(await git.branchSha(dir, 'team/feature/x')).toBe(sha)
  expect(await git.branchSha(dir, 'team/missing')).toBe('')
  expect(await git.branchSha(dir, '--output=/tmp/x')).toBe('')
})

/**
 * M0 (main) ← blocker B: adds skills/blocker.md; card T: merges B, then adds card.txt.
 * Returns the card worktree and its post-blocker baseline (what the runner records before the agent starts).
 */
async function blockerGraph() {
  const git = createGit(exec)
  const dir = repo()
  const tag = dir.split('/').pop()
  const blocker = join(dir, '..', `${tag}-b`), card = join(dir, '..', `${tag}-t`)
  await git.ensureWorktree(dir, 'main', 'baton/1-b', blocker)
  mkdirSync(join(blocker, 'skills'), { recursive: true })
  writeFileSync(join(blocker, 'skills/blocker.md'), 'blocker\n')
  await git.commitAll(blocker, 'blocker work')
  await git.ensureWorktree(dir, 'main', 'baton/2-t', card)
  expect(await git.merge(card, 'baton/1-b')).toMatchObject({ ok: true })
  const baseline = await git.headSha(card) // base + prepared blocker context
  writeFileSync(join(card, 'card.txt'), 'card\n')
  await git.commitAll(card, 'card work')
  return { git, dir, blocker, card, baseline }
}

test('diff from the post-blocker baseline: only the card own changes, never blocker or newer base work', async () => {
  const { git, dir, card, baseline } = await blockerGraph()
  // The base branch moves on: the blocker lands there, plus unrelated work the card never touched.
  sh(dir, 'merge', '-q', '--no-ff', '-m', 'merge blocker', 'baton/1-b')
  mkdirSync(join(dir, 'docs'), { recursive: true })
  writeFileSync(join(dir, 'docs/unrelated.md'), 'unrelated\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'unrelated docs')

  const diff = await git.diff(card, 'main', { from: baseline })
  expect(diff).toContain('card.txt')
  expect(diff).not.toContain('skills/blocker.md') // inherited cleanly merged blocker work is not the card's
  expect(diff).not.toContain('docs/unrelated.md') // a moving base branch can't add or delete files here

  // Same baseline, same answer, no matter how far base moves afterwards.
  writeFileSync(join(dir, 'more.md'), 'more\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'more')
  expect(await git.diff(card, 'main', { from: baseline })).toBe(diff)
})

test('diff ignores untracked scratch files but keeps tracked, uncommitted card changes', async () => {
  const { git, card, baseline } = await blockerGraph()
  mkdirSync(join(card, 'skills'), { recursive: true })
  writeFileSync(join(card, 'skills/scratch.md'), 'scratch\n')
  writeFileSync(join(card, 'scratch.md'), 'scratch\n')
  expect(await git.diff(card, 'main', { from: baseline })).not.toMatch(/scratch/)

  writeFileSync(join(card, 'card.txt'), 'card edited\n') // tracked, not committed
  const diff = await git.diff(card, 'main', { from: baseline })
  expect(diff).toContain('+card edited')
  expect(diff).not.toMatch(/scratch/)
})

test('diff fails closed on a missing or non-ancestor baseline instead of showing unrelated work', async () => {
  const { git, dir, card } = await blockerGraph()
  await expect(git.diff(card, 'main', { from: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })).rejects.toThrow(/recorded baseline .* no longer in this repository/)
  writeFileSync(join(dir, 'later.md'), 'later\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'later')
  const later = sh(dir, 'rev-parse', 'HEAD').trim()
  await expect(git.diff(card, 'main', { from: later })).rejects.toThrow(/not part of HEAD's history/)
  await expect(git.diff(card, 'main', { from: '--output=/tmp/x' })).rejects.toThrow(/not a commit SHA/)
})

test('diffRange from the baseline shows the card own changes only; a non-ancestor baseline fails closed', async () => {
  const { git, dir, baseline } = await blockerGraph()
  const diff = await git.diffRange(dir, baseline, 'baton/2-t')
  expect(diff).toContain('card.txt')
  expect(diff).not.toContain('skills/blocker.md')
  expect(diff).not.toContain('a.txt')
  writeFileSync(join(dir, 'later.md'), 'later\n')
  sh(dir, 'add', '.'); sh(dir, 'commit', '-qm', 'later')
  const unrelated = sh(dir, 'rev-parse', 'HEAD').trim()
  await expect(git.diffRange(dir, unrelated, 'baton/2-t')).rejects.toThrow(/recorded baseline/)
})

test('fetchPrRef + checkoutRef work while the PR branch is checked out in a card worktree (a plain fetch is refused)', async () => {
  const git = createGit(exec)
  const { root, dir, pushNew } = withRemote()
  pushNew('pr.txt')
  sh(join(root, 'remote.git'), 'update-ref', 'refs/pull/7/head', 'main') // what GitHub serves for PR #7
  sh(dir, 'fetch', '-q', 'origin', 'pull/7/head:feat-7')
  sh(dir, 'worktree', 'add', '-q', join(root, 'card'), 'feat-7') // the card's session has the branch checked out
  expect(() => sh(dir, 'fetch', '-q', 'origin', 'pull/7/head:feat-7')).toThrow() // the old way: refused

  const guide = join(root, 'guide')
  await git.checkoutRef(dir, await git.fetchPrRef(dir, 7), guide)
  expect(readFileSync(join(guide, 'pr.txt'), 'utf8')).toBe('x\n')
  expect(sh(guide, 'status', '--short', '--branch')).toMatch(/HEAD \(no branch\)/)
  await git.removeWorktree(dir, guide)
})

test('removeWorktree: falls back to removing leftover directories and clears their registration', async () => {
  const dir = repo()
  const wt = join(dir, '..', `${dir.split('/').pop()}-leftover`)
  const git = createGit(exec)
  await git.ensureWorktree(dir, 'main', 'baton/1-leftover', wt)

  // Simulate `git worktree remove` failing mid-way with "Directory not empty" (e.g. a concurrent tool recreating files).
  const flakyGit = createGit(async (bin, args, opts) => {
    if (args.includes('worktree') && args.includes('remove') && existsSync(wt)) {
      return { code: 128, stdout: '', stderr: `error: failed to delete '${wt}': Directory not empty\n` }
    }
    return exec(bin, args, opts)
  })
  mkdirSync(join(wt, '.vite', 'deps'), { recursive: true })
  writeFileSync(join(wt, '.vite', 'deps', '_metadata.json'), '{}')

  await flakyGit.removeWorktree(dir, wt)
  expect(existsSync(wt)).toBe(false)
  expect(sh(dir, 'worktree', 'list')).not.toContain(wt)
  expect(sh(dir, 'branch', '--list', 'baton/1-leftover')).toContain('baton/1-leftover')
})

test('removeWorktree: removes an orphaned directory that is no longer a registered worktree, and refuses to delete the main repo', async () => {
  const dir = repo()
  const git = createGit(exec)
  const orphan = join(dir, '..', `${dir.split('/').pop()}-orphan`)
  mkdirSync(join(orphan, '.docker', 'dev', 'xdebug.ini'), { recursive: true })

  await git.removeWorktree(dir, orphan)
  expect(existsSync(orphan)).toBe(false)

  // Already-gone directory is a clean no-op.
  await expect(git.removeWorktree(dir, orphan)).resolves.toBeUndefined()

  // Never fall back to deleting the main repo itself.
  await expect(git.removeWorktree(dir, dir)).rejects.toThrow(/git worktree remove failed/)
  expect(existsSync(dir)).toBe(true)
})

test('a manually removed worktree can be re-created without pruning unrelated registrations', async () => {
  const dir = repo()
  const git = createGit(exec)
  const root = mkdtempSync(join(tmpdir(), 'baton-stale-'))
  const wt = join(root, 'card')
  const other = join(root, 'other')
  await git.ensureWorktree(dir, 'main', 'card', wt)
  await git.ensureWorktree(dir, 'main', 'other', other)
  renameSync(wt, wt + '-moved')
  renameSync(other, other + '-moved')

  await git.ensureWorktree(dir, 'main', 'card', wt)
  expect(await git.worktreeInfo(wt)).toMatchObject({ branch: 'card' })
  expect(sh(dir, 'worktree', 'list', '--porcelain')).toContain('branch refs/heads/other')
  expect(sh(dir, 'branch', '--list', 'card')).toContain('card')
})

test('removeWorktree: stops processes still running from the worktree (an agent\'s dev server), leaves others alone', async () => {
  const git = createGit(exec)
  const dir = repo()
  const wt = join(dir, '..', `${dir.split('/').pop()}-srv`)
  await git.ensureWorktree(dir, 'main', 'baton/1-srv', wt)
  const inCwd = spawn('sleep', ['60'], { cwd: wt })
  const outside = spawn('sleep', ['60'], { cwd: dir })
  const exited = (p: ReturnType<typeof spawn>) => new Promise((r) => p.once('exit', r))
  const gone = exited(inCwd)
  try {
    await git.removeWorktree(dir, wt)
    await gone
    expect(existsSync(wt)).toBe(false)
    expect(outside.exitCode).toBeNull()
  } finally {
    inCwd.kill(); outside.kill()
  }
})
