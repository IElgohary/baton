import { basename, extname, isAbsolute, relative, sep } from 'node:path'
import { realpath, stat } from 'node:fs/promises'
import { id, str, type Check } from '../platform/ipc-checks'
import type { Db } from './db'

/** Files an agent may link for review (reports, screenshots, videos, logs). Never scripts, apps or other executables. */
const VIEWABLE = new Set(['.html', '.htm', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.webm', '.mp4', '.mov', '.pdf', '.txt', '.md', '.log', '.json'])

const inside = (root: string, target: string) => {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
const hasNullByte = (v: string) => v.includes('\u0000')

export interface OpenDeps {
  db: Db
  attachments?: import('../attachments').Attachments
  /** Open a path with the OS (a folder or a file). */
  openPath: (path: string) => Promise<void>
  /** Open an http(s) URL in the browser. */
  openExternal: (url: string) => Promise<void>
}

/**
 * Opening things outside Baton: links, pull requests, worktree folders and files an agent produced. Renderer input
 * and agent text are untrusted, so every path and URL is checked here before anything reaches the OS.
 */
export function createOpenApi(d: OpenDeps) {
  return {
    openPr(id: number) {
      const url = d.db.getTask(id).pr_url
      if (!url || !/^https:\/\//.test(url)) throw new Error('This task has no pull request')
      return d.openExternal(url)
    },
    /** Renderer input is untrusted: only http(s) URLs may reach shell.openExternal. */
    openExternal(url: string) {
      let protocol: string
      try {
        protocol = new URL(url).protocol
      } catch {
        throw new Error('Only http(s) links can be opened')
      }
      if (protocol !== 'http:' && protocol !== 'https:') throw new Error('Only http(s) links can be opened')
      return d.openExternal(url)
    },
    /**
     * Open a local file linked in a task's artifact or result (e.g. a browser test report). The link is agent text, so
     * untrusted: the file must exist, be a viewable type, and resolve (symlinks included) inside the board's checkout
     * or the task's worktree.
     */
    async openTaskFile(taskId: number, path: string) {
      if (!isAbsolute(path) || hasNullByte(path)) throw new Error('Only absolute file paths can be opened')
      const t = d.db.getTask(taskId)
      if (!VIEWABLE.has(extname(path).toLowerCase())) throw new Error(`${basename(path)} can't be opened from Baton: only reports, images, videos, PDFs and text files`)
      let real: string
      try { real = await realpath(path) } catch { throw new Error(`${path} doesn't exist`) }
      const roots = await Promise.all([d.db.getBoard(t.board_id).board.repo_path, t.worktree_path, d.attachments?.dirForTask(taskId)]
        .filter((r): r is string => Boolean(r))
        .map((r) => realpath(r).catch(() => null)))
      if (!roots.some((r) => r && inside(r, real))) throw new Error('Only files inside this board\'s repository, the task\'s worktree or its files folder can be opened')
      if (!VIEWABLE.has(extname(real).toLowerCase())) throw new Error(`${basename(real)} can't be opened from Baton`)
      if (!(await stat(real)).isFile()) throw new Error(`${path} is not a file`)
      return d.openPath(real)
    },
    openWorktree(taskId: number) {
      const p = d.db.getTask(taskId).worktree_path
      if (!p) throw new Error('This task has no worktree yet')
      return d.openPath(p)
    },
    /** Open an epic's combined worktree (all finished task branches merged). */
    openEpicWorktree(epicId: number) {
      const p = d.db.getEpic(epicId)?.worktree_path
      if (!p) throw new Error('This epic has no combined worktree')
      return d.openPath(p)
    }
  }
}

export type OpenApi = ReturnType<typeof createOpenApi>

export const openArgs: { [K in keyof OpenApi]: Check[] } = {
  openPr: [id],
  openExternal: [str],
  openTaskFile: [id, str],
  openWorktree: [id],
  openEpicWorktree: [id]
}
