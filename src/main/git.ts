import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { ExecResult } from './harnesses/types'

type Exec = (bin: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<ExecResult>

export interface DiffOpts {
  ignoreWhitespace?: boolean
  maxChars?: number
  /**
   * Immutable comparison point for a card's own changes (the SHA its work started from). Used verbatim instead of
   * `merge-base(base, HEAD)`, so inherited blocker commits or newer base commits can never widen the diff.
   */
  from?: string
}

const DEFAULT_MAX_DIFF_CHARS = 100_000

const missing = (e: unknown) => (e as NodeJS.ErrnoException).code === 'ENOENT'

export function worktreeExists(dir: string): boolean {
  try { lstatSync(dir); return true } catch (e) {
    if (missing(e)) return false
    throw e
  }
}

/** Resolve aliases such as macOS /var for paths whose final components may already be gone. */
function canonicalPath(path: string): string {
  try { return realpathSync(path) } catch (e) {
    const parent = dirname(path)
    if (!missing(e) || parent === path) throw e
    return join(canonicalPath(parent), basename(path))
  }
}

/** Ambient Git variables that would redirect a command into another repository or index. */
const AMBIENT_GIT_VARS = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']

/** process.env minus ambient Git variables, so `-C <dir>` is what decides the repository. */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra }
  for (const k of AMBIENT_GIT_VARS) delete env[k]
  return env
}

export interface WorktreeInfo {
  /** Top-level directory of the checkout containing `dir`; null if it isn't a git checkout. */
  top: string | null
  /** Checked-out branch; null on a detached HEAD. */
  branch: string | null
  /** Absolute Git directory (the linked worktree's own dir, or `<common>` in the main checkout). */
  gitDir: string | null
  /** Absolute common Git directory, shared by the main checkout and all its linked worktrees. */
  commonDir: string | null
}

const BASELINE_SHA_RE = /^[0-9a-f]{4,64}$/i

function capDiff(out: string, maxChars = DEFAULT_MAX_DIFF_CHARS): string {
  return out.length > maxChars ? out.slice(0, maxChars) + '\n… (diff truncated)' : out || '(no changes)'
}

export function createGit(exec: Exec) {
  // Untranslated git messages: some results are read from its output ("Already up to date", "CONFLICT"…).
  // Built per call: the login-shell PATH is adopted after this module loads, and git, its credential
  // helpers, LFS filters and hooks all need it.
  const git = (cwd: string, ...args: string[]) => exec('git', ['-C', cwd, ...args], { env: gitEnv({ LC_ALL: 'C' }) })
  /** For commands that create commits: fall back to an app identity only when the user has none configured. */
  const withIdentity = async (cwd: string, ...args: string[]) => {
    const r = await git(cwd, ...args)
    if (r.code === 0 || !/tell me who you are|empty ident/i.test(r.stderr)) return r
    return git(cwd, '-c', 'user.name=Baton', '-c', 'user.email=baton@localhost', ...args)
  }

  // One fetch per repo at a time: cards started together would otherwise race on the ref lock
  // ("cannot lock ref 'refs/remotes/origin/main'") and all but one fail.
  const fetchQueue = new Map<string, Promise<unknown>>()
  /** Fetch `branch` from `origin` into `refs/remotes/origin/<branch>`. */
  const fetchRef = (repo: string, branch: string) => {
    const run = (fetchQueue.get(repo) ?? Promise.resolve()).then(() =>
      git(repo, 'fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`))
    fetchQueue.set(repo, run.catch(() => {}))
    return run
  }
  /** fetchRef, best-effort. */
  const fetchBranch = async (repo: string, branch: string): Promise<boolean> => (await fetchRef(repo, branch)).code === 0
  /**
   * Where a new task branch starts: the freshly fetched `origin/<base>`. Local `base` when there is no origin, when
   * origin never had the branch, or when the local base has commits origin lacks. A failed fetch throws, so the card
   * fails with the reason and can be run again, instead of silently starting from a stale base.
   */
  const startPoint = async (repo: string, base: string) => {
    if ((await git(repo, 'remote', 'get-url', 'origin')).code !== 0) return base
    const f = await fetchRef(repo, base)
    if (f.code !== 0) {
      if (/couldn't find remote ref/i.test(f.stderr)) return base
      throw new Error(`Could not fetch the latest ${base} from origin, so the task was not started. Check your network or git credentials, then Run again.\n${f.stderr.trim()}`)
    }
    const remote = `origin/${base}`
    return (await git(repo, 'merge-base', '--is-ancestor', base, remote)).code === 0 ? remote : base
  }
  /**
   * Stop processes left running from `dir` (an agent's dev server, a watcher): those whose working directory is inside
   * it or whose command line names a path inside it. Best-effort; skipped on Windows.
   */
  const stopProcessesIn = async (dir: string): Promise<void> => {
    if (process.platform === 'win32') return
    let real = resolve(dir)
    try { real = realpathSync(dir) } catch { /* already gone */ }
    const roots = [...new Set([resolve(dir), real])] // lsof reports real paths (macOS /var → /private/var)
    const inside = (p: string) => roots.some((r) => p === r || p.startsWith(r + sep))
    const pids = new Set<number>()
    for (const line of (await exec('ps', ['-axo', 'pid=,command='])).stdout.split('\n')) {
      const m = /^\s*(\d+)\s+(.*)$/.exec(line)
      if (m && roots.some((r) => m[2].includes(r + sep))) pids.add(Number(m[1])) // a path inside it, not a bare `git -C <dir>`
    }
    let pid = 0
    for (const line of (await exec('lsof', ['-d', 'cwd', '-Fpn'])).stdout.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1))
      else if (line.startsWith('n') && pid && inside(line.slice(1))) pids.add(pid)
    }
    pids.delete(process.pid)
    pids.delete(process.ppid)
    for (const p of pids) {
      try { process.kill(p, 'SIGTERM') } catch { /* already gone */ }
    }
  }
  // A task can start while the board is reconciling a missing checkout. Queue changes to the same path.
  const worktreeOperations = new Map<string, Promise<unknown>>()
  const withWorktree = async <T>(dir: string, operation: () => Promise<T>): Promise<T> => {
    const key = canonicalPath(resolve(dir))
    const run = (worktreeOperations.get(key) ?? Promise.resolve()).catch(() => {}).then(operation)
    worktreeOperations.set(key, run)
    try { return await run } finally {
      if (worktreeOperations.get(key) === run) worktreeOperations.delete(key)
    }
  }

  /** Remove just this checkout, including a registration whose folder was manually deleted. */
  const removeCheckout = async (repo: string, dir: string, { onlyMissing = false, assertIdle = () => {} } = {}): Promise<void> => {
    const list = await git(repo, 'worktree', 'list', '--porcelain', '-z')
    if (list.code !== 0) throw new Error(`git worktree list failed: ${list.stderr.trim()}`)
    const path = canonicalPath(resolve(dir))
    const paths = list.stdout.split('\0').filter((s) => s.startsWith('worktree ')).map((s) => resolve(s.slice(9)))
    const index = paths.indexOf(path)
    if (index === 0 || path === canonicalPath(resolve(repo))) throw new Error('git worktree remove failed: refusing to remove the repository checkout')
    if (onlyMissing && worktreeExists(dir)) return
    assertIdle()
    if (worktreeExists(dir)) await stopProcessesIn(dir)
    assertIdle()
    const remove = () => git(repo, 'worktree', 'remove', '--force', '--force', '--', path)
    if (index !== -1) {
      const r = await remove()
      if (r.code === 0) return
      // A tool can leave files behind after Git has started removing the checkout.
      if (onlyMissing || !/Directory not empty/i.test(r.stderr) || !worktreeExists(dir)) {
        throw new Error(`git worktree remove failed: ${r.stderr.trim()}`)
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      const retry = await remove()
      if (retry.code !== 0) throw new Error(`git worktree remove failed: ${retry.stderr.trim()}`)
    } else if (!onlyMissing && worktreeExists(dir)) {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    }
  }

  const removeWorktree = (repo: string, dir: string, options?: { onlyMissing?: boolean; assertIdle?: () => void }) =>
    withWorktree(dir, () => removeCheckout(repo, dir, options))

  /** A fresh detached checkout of `ref` at `dir` (for read-only sessions), replacing whatever was there. */
  const checkoutRef = (repo: string, ref: string, dir: string): Promise<void> => withWorktree(dir, async () => {
    await removeCheckout(repo, dir)
    const r = await git(repo, 'worktree', 'add', '--detach', dir, ref)
    if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`)
  })

  /**
   * Resolve an explicit, immutable baseline to a commit that is an ancestor of `tip`. Anything else fails closed: a
   * fallback range could show work the card does not own (blocker branches, newer base commits, stale refs).
   */
  const baselineCommit = async (repo: string, from: string, tip: string): Promise<string> => {
    const unavailable = (why: string) =>
      new Error(`This card's recorded baseline ${from} ${why}, so its changes can't be shown without including unrelated work.`)
    if (!BASELINE_SHA_RE.test(from)) throw unavailable('is not a commit SHA')
    const sha = (await git(repo, 'rev-parse', '--verify', '--quiet', `${from}^{commit}`)).stdout.trim()
    if (!sha) throw unavailable('is no longer in this repository')
    if ((await git(repo, 'merge-base', '--is-ancestor', sha, tip)).code !== 0) throw unavailable(`is not part of ${tip}'s history`)
    return sha
  }

  return {
    /** Top-level dir of the repo containing `dir`, or null if it isn't a git repo. */
    async root(dir: string): Promise<string | null> {
      const r = await git(dir, 'rev-parse', '--show-toplevel')
      return r.code === 0 ? r.stdout.trim() : null
    },
    /** Where a checkout lives and which repository/worktree it belongs to (ownership checks). */
    async worktreeInfo(dir: string): Promise<WorktreeInfo> {
      const [top, branch, gitDir, commonDir] = await Promise.all([
        git(dir, 'rev-parse', '--show-toplevel'),
        git(dir, 'symbolic-ref', '--short', 'HEAD'),
        git(dir, 'rev-parse', '--absolute-git-dir'),
        git(dir, 'rev-parse', '--git-common-dir')
      ])
      const absolute = (out: ExecResult, base: string) => {
        const p = out.code === 0 ? out.stdout.trim() : ''
        return p ? (isAbsolute(p) ? p : resolve(base, p)) : null
      }
      return {
        top: top.code === 0 ? top.stdout.trim() : null,
        branch: branch.code === 0 ? branch.stdout.trim() : null,
        gitDir: absolute(gitDir, dir),
        commonDir: absolute(commonDir, dir)
      }
    },
    /** The remote's default branch (origin/HEAD) when it exists locally, else the checked-out one. */
    async defaultBranch(dir: string): Promise<string> {
      const r = await git(dir, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')
      const name = r.code === 0 ? r.stdout.trim().replace(/^origin\//, '') : ''
      if (name && (await git(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)).code === 0) return name
      const head = await git(dir, 'symbolic-ref', '--short', 'HEAD')
      return head.code === 0 ? head.stdout.trim() : 'main'
    },
    /** Local branch names, most recently committed first. */
    branches: async (repo: string) =>
      (await git(repo, 'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)', 'refs/heads')).stdout.split('\n').filter(Boolean),
    /**
     * Changes in `dir` since `base` (legacy) or since the card's immutable baseline (`opts.from`): committed,
     * staged and unstaged tracked changes. Untracked scratch files are deliberately not listed.
     */
    async diff(dir: string, base: string, opts?: DiffOpts): Promise<string> {
      const flags = ['--no-ext-diff', ...(opts?.ignoreWhitespace ? ['-w'] : [])]
      const from = opts?.from
        ? await baselineCommit(dir, opts.from, 'HEAD')
        : (await git(dir, 'merge-base', base, 'HEAD')).stdout.trim() || base
      return capDiff((await git(dir, 'diff', ...flags, from)).stdout, opts?.maxChars)
    },
    /** Legacy fallback for cards with no recorded baseline: changes on `branch` since it left `base`. */
    diffBranch: async (repo: string, base: string, branch: string, opts?: DiffOpts) => {
      const flags = ['--no-ext-diff', ...(opts?.ignoreWhitespace ? ['-w'] : [])]
      return capDiff((await git(repo, 'diff', ...flags, `${base}...${branch}`)).stdout, opts?.maxChars)
    },
    async isDirty(dir: string): Promise<boolean> {
      const r = await git(dir, 'status', '--porcelain')
      if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`)
      return !!r.stdout.trim()
    },
    headSha: async (dir: string) => (await git(dir, 'rev-parse', 'HEAD')).stdout.trim(),
    /** SHA of local `branch` (the fully qualified ref keeps slashes and option-like names safe); '' if missing. */
    branchSha: async (repo: string, branch: string) =>
      (await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).stdout.trim(),
    /** `git log --oneline base..HEAD`, e.g. a compact handoff for a fresh builder. */
    async logOneline(dir: string, base: string): Promise<string> {
      const r = await git(dir, 'log', '--oneline', `${base}..HEAD`)
      return r.code === 0 ? r.stdout.trim() : ''
    },
    /** `git diff --stat base..HEAD`, e.g. a compact handoff for a fresh builder. */
    async diffStat(dir: string, base: string): Promise<string> {
      const r = await git(dir, 'diff', '--stat', `${base}..HEAD`)
      return r.code === 0 ? r.stdout.trim() : ''
    },
    async resetHard(dir: string, sha: string): Promise<void> {
      await git(dir, 'reset', '--hard', sha)
      await git(dir, 'clean', '-fd')
    },
    /** Commit everything in `dir` (used for a finished blocker's leftover uncommitted work). */
    async commitAll(dir: string, message: string): Promise<void> {
      const staged = await git(dir, 'add', '-A')
      if (staged.code !== 0) throw new Error(`git add failed: ${staged.stderr.trim()}`)
      const r = await withIdentity(dir, 'commit', '-m', message)
      if (r.code !== 0) throw new Error(`git commit failed: ${(r.stderr || r.stdout).trim()}`)
    },
    /**
     * Merge `branch` into the worktree at `dir`. On conflict the merge is left in progress (`conflicts` lists the
     * files); on any other failure it is aborted. `changed` is false when there was nothing to merge.
     */
    async merge(dir: string, branch: string): Promise<{ ok: boolean; changed: boolean; conflicts: string[]; error: string }> {
      const r = await withIdentity(dir, 'merge', '--no-ff', '--no-edit', branch)
      if (r.code === 0) return { ok: true, changed: !/Already up to date/i.test(r.stdout), conflicts: [], error: '' }
      const conflicts = (await git(dir, 'diff', '--name-only', '--diff-filter=U')).stdout.split('\n').filter(Boolean)
      if (!conflicts.length) await git(dir, 'merge', '--abort')
      return { ok: false, changed: false, conflicts, error: (r.stderr || r.stdout).trim().slice(0, 500) }
    },
    abortMerge: async (dir: string) => void (await git(dir, 'merge', '--abort')),
    /** True if a local branch with exactly this name exists (checked as a full ref, so options can't be injected). */
    branchTaken: async (repo: string, name: string): Promise<boolean> =>
      (await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)).code === 0,
    /** False for empty or option-like names and anything `git check-ref-format --branch` rejects. */
    isValidBranchName: async (repo: string, name: string): Promise<boolean> =>
      !!name && !name.startsWith('-') && (await git(repo, 'check-ref-format', '--branch', name)).code === 0,
    /** Throws unless `name` is a valid, existing local branch (never an option-like value such as `--output=x`). */
    async assertBranch(repo: string, name: string): Promise<void> {
      if (!name || name.startsWith('-') || (await git(repo, 'check-ref-format', '--branch', name)).code !== 0) {
        throw new Error(`"${name}" is not a valid branch name`)
      }
      if ((await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`)).code !== 0) {
        throw new Error(`Branch "${name}" doesn't exist in ${repo}`)
      }
    },
    hasRemote: async (repo: string, remote = 'origin') => (await git(repo, 'remote', 'get-url', remote)).code === 0,
    /** False only when origin answered and lacks the branch (exit 2); a network/auth failure is left to the push. */
    remoteHasBranch: async (repo: string, branch: string) =>
      // Full ref: a bare name is tail-matched, so `main` would also match refs/heads/team/main.
      (await git(repo, 'ls-remote', '--exit-code', '--heads', 'origin', `refs/heads/${branch}`)).code !== 2,
    mergeBase: async (repo: string, a: string, b: string) => (await git(repo, 'merge-base', a, b)).stdout.trim(),
    /**
     * `git diff from to`. `from` must be an immutable baseline and an ancestor of `to`: without that it is not the
     * card's own starting point, so the range fails closed instead of showing unrelated work.
     */
    diffRange: async (repo: string, from: string, to: string, opts?: DiffOpts) => {
      const flags = ['--no-ext-diff', ...(opts?.ignoreWhitespace ? ['-w'] : [])]
      await baselineCommit(repo, from, to)
      return capDiff((await git(repo, 'diff', ...flags, from, to)).stdout, opts?.maxChars)
    },
    /**
     * True if `branch` holds work that none of `excludes` (base, blocker branches) contain: a regular commit, or a merge
     * whose result differs from git's automatic merge (a conflict resolution). Clean merges of blockers don't count.
     */
    async hasOwnCommits(repo: string, branch: string, excludes: string[]): Promise<boolean> {
      if ((await git(repo, 'rev-parse', '--verify', '--quiet', `${branch}^{commit}`)).code !== 0) throw new Error(`Branch "${branch}" not found`)
      const r = await git(repo, 'rev-list', '--parents', '--ignore-missing', branch, '--not', ...excludes) // a missing exclude just isn't excluded
      if (r.code !== 0) throw new Error(`git rev-list failed: ${(r.stderr || r.stdout).trim()}`)
      for (const line of r.stdout.trim().split('\n').filter(Boolean)) {
        const [sha, ...parents] = line.split(' ')
        if (parents.length < 2) return true
        const diff = await git(repo, 'show', '--remerge-diff', '--format=', sha)
        if (diff.code !== 0 || diff.stdout.trim()) return true // can't tell: deliver it rather than drop it
      }
      return false
    },
    /** Is `a` already contained in `b`? */
    isAncestor: async (repo: string, a: string, b: string) => (await git(repo, 'merge-base', '--is-ancestor', a, b)).code === 0,
    async push(repo: string, branch: string): Promise<void> {
      const r = await git(repo, 'push', '-u', 'origin', `${branch}:${branch}`)
      if (r.code !== 0) throw new Error(`git push failed: ${(r.stderr || r.stdout).trim()}`)
    },
    /**
     * Merge `branch` into `base` in the user's main checkout. Refuses unless that checkout is on `base` and clean,
     * so we never touch work in progress; a conflicting merge is aborted.
     */
    async mergeIntoBase(repo: string, base: string, branch: string, message: string): Promise<void> {
      const head = (await git(repo, 'symbolic-ref', '--short', 'HEAD')).stdout.trim()
      if (head !== base) throw new Error(`Your main checkout (${repo}) is on "${head || 'a detached HEAD'}", not "${base}". Switch it to ${base} and try again.`)
      const dirty = (await git(repo, 'status', '--porcelain', '--untracked-files=no')).stdout.trim()
      if (dirty) throw new Error(`Your main checkout (${repo}) has uncommitted changes. Commit or stash them and try again.`)
      const r = await withIdentity(repo, 'merge', '--no-ff', '-m', message, branch)
      if (r.code === 0) return
      await git(repo, 'merge', '--abort')
      throw new Error(`Merging ${branch} into ${base} failed${/CONFLICT/.test(r.stdout) ? ' with conflicts' : ''}; nothing was changed.\n${(r.stdout + r.stderr).trim().slice(0, 600)}`)
    },
    removeWorktree,
    /** Fetch a PR's head ref into local `branch` without checking it out in the main repo. */
    async fetchPrHead(repo: string, prNumber: number, branch: string): Promise<void> {
      const r = await git(repo, 'fetch', 'origin', `pull/${prNumber}/head:${branch}`)
      if (r.code !== 0) throw new Error(`git fetch pull/${prNumber}/head:${branch} failed: ${r.stderr.trim()}`)
    },
    hasRef: async (repo: string, ref: string): Promise<boolean> =>
      (await git(repo, 'rev-parse', '--verify', '--quiet', ref)).code === 0,
    fetchBranch,
    /**
     * A fresh detached checkout of the latest `base` (see startPoint) at `dir`, for read-only sessions such as epic
     * planning. Replaces whatever was there. Throws if the fetch fails.
     */
    async checkoutBase(repo: string, base: string, dir: string): Promise<void> {
      await checkoutRef(repo, await startPoint(repo, base), dir)
    },
    checkoutRef,
    /**
     * Fetch a PR's head into `refs/baton/pr/<n>` and return that ref. Not a branch, so git never refuses because the
     * PR's branch is checked out in a card's worktree.
     */
    async fetchPrRef(repo: string, prNumber: number): Promise<string> {
      const ref = `refs/baton/pr/${prNumber}`
      const r = await git(repo, 'fetch', 'origin', `+pull/${prNumber}/head:${ref}`)
      if (r.code !== 0) throw new Error(`Could not fetch PR #${prNumber} from origin: ${r.stderr.trim()}`)
      return ref
    },
    /**
     * Create the worktree at `dir` on `branch` unless it already exists. A new branch starts from the latest
     * `origin/<base>` (see startPoint); throws if that fetch fails.
     */
    ensureWorktree(repo: string, base: string, branch: string, dir: string): Promise<void> {
      return withWorktree(dir, async () => {
        if (worktreeExists(dir)) return
        const branchExists = (await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).code === 0
        if (branchExists) await removeCheckout(repo, dir, { onlyMissing: true })
        const r = branchExists
          ? await git(repo, 'worktree', 'add', dir, branch)
          : await git(repo, 'worktree', 'add', '-b', branch, dir, await startPoint(repo, base))
        if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`)
      })
    }
  }
}

export type Git = ReturnType<typeof createGit>
