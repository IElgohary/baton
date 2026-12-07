import { existsSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import type { ExecResult } from './harnesses/types'

type Exec = (bin: string, args: string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<ExecResult>

export interface DiffOpts {
  ignoreWhitespace?: boolean
  maxChars?: number
}

const DEFAULT_MAX_DIFF_CHARS = 100_000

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

  /** Fetch `branch` from `origin` into `refs/remotes/origin/<branch>`. */
  const fetchRef = (repo: string, branch: string) => git(repo, 'fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`)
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
    /** Changes in `dir` since it branched off `base`: committed + uncommitted, plus untracked file names. */
    async diff(dir: string, base: string, opts?: DiffOpts): Promise<string> {
      const flags = ['--no-ext-diff', ...(opts?.ignoreWhitespace ? ['-w'] : [])]
      const mb = (await git(dir, 'merge-base', base, 'HEAD')).stdout.trim() || base
      const d = (await git(dir, 'diff', ...flags, mb)).stdout
      const untracked = (await git(dir, 'ls-files', '--others', '--exclude-standard')).stdout.trim()
      const out = d + (untracked ? `\nNew untracked files:\n${untracked}\n` : '')
      return capDiff(out, opts?.maxChars)
    },
    /** Changes on `branch` since it left `base` (for tasks whose worktree was removed). */
    diffBranch: async (repo: string, base: string, branch: string, opts?: DiffOpts) => {
      const flags = ['--no-ext-diff', ...(opts?.ignoreWhitespace ? ['-w'] : [])]
      return capDiff((await git(repo, 'diff', ...flags, `${base}...${branch}`)).stdout, opts?.maxChars)
    },
    isDirty: async (dir: string) => (await git(dir, 'status', '--porcelain')).stdout.trim() !== '',
    headSha: async (dir: string) => (await git(dir, 'rev-parse', 'HEAD')).stdout.trim(),
    /** SHA of local `branch` (the fully qualified ref keeps slashes and option-like names safe); '' if missing. */
    branchSha: async (repo: string, branch: string) =>
      (await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).stdout.trim(),
    async resetHard(dir: string, sha: string): Promise<void> {
      await git(dir, 'reset', '--hard', sha)
      await git(dir, 'clean', '-fd')
    },
    /** Commit everything in `dir` (used for a finished blocker's leftover uncommitted work). */
    async commitAll(dir: string, message: string): Promise<void> {
      await git(dir, 'add', '-A')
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
    /** `name`, or `name-2`, `name-3`… — the first that isn't an existing branch (never reuse someone else's work). */
    async freeBranch(repo: string, name: string): Promise<string> {
      let candidate = name
      for (let n = 2; (await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${candidate}`)).code === 0; n++) candidate = `${name}-${n}`
      return candidate
    },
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
    /** `git diff from to` (e.g. a merged task: from its recorded merge-base to its branch). */
    diffRange: async (repo: string, from: string, to: string, opts?: DiffOpts) => {
      const flags = ['--no-ext-diff', ...(opts?.ignoreWhitespace ? ['-w'] : [])]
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
    /** Delete a worktree folder (the branch is kept). */
    async removeWorktree(repo: string, dir: string): Promise<void> {
      const r = await git(repo, 'worktree', 'remove', '--force', dir)
      if (r.code !== 0 && existsSync(dir)) throw new Error(`git worktree remove failed: ${r.stderr.trim()}`)
      await git(repo, 'worktree', 'prune')
    },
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
      await git(repo, 'worktree', 'remove', '--force', dir)
      await git(repo, 'worktree', 'prune')
      const r = await git(repo, 'worktree', 'add', '--detach', dir, await startPoint(repo, base))
      if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`)
    },
    /**
     * Create the worktree at `dir` on `branch` unless it already exists. A new branch starts from the latest
     * `origin/<base>` (see startPoint); throws if that fetch fails.
     */
    async ensureWorktree(repo: string, base: string, branch: string, dir: string): Promise<void> {
      if (existsSync(dir)) return
      const branchExists = (await git(repo, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)).code === 0
      const r = branchExists
        ? await git(repo, 'worktree', 'add', dir, branch)
        : await git(repo, 'worktree', 'add', '-b', branch, dir, await startPoint(repo, base))
      if (r.code !== 0) throw new Error(`git worktree add failed: ${r.stderr.trim()}`)
    }
  }
}

export type Git = ReturnType<typeof createGit>
