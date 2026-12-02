import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { existsSync } from 'node:fs'
import { normalizeGuidePath } from '../shared/reviewGuide'
import { NOTIFY_KINDS, type AddPrCommentInput, type Attachment, type AttachmentScope, type Column, type DraftTask, type FinishMode, type HarnessInfo, type PrCommentDraft, type Settings, type SubmitPrReviewInput, type Trigger, type UploadAttachmentInput } from '../shared/types'
import { ADHOC_PROMPT, isVerifyColumn } from '../shared/columns'
import type { AttachmentTarget, Attachments } from './attachments'
import { compactDraft, type Breakdowns } from './breakdown'
import type { Finisher } from './finish'
import type { Prs } from './prs'
import type { ReviewGuideOptions, ReviewGuides } from './reviewGuide'
import type { Db } from './db'
import type { Git } from './git'
import type { ExecResult, Harness } from './harnesses/types'
import type { Runner } from './runner'

export interface ApiDeps {
  db: Db
  runner: Runner
  breakdowns: Breakdowns
  finisher: Finisher
  prs: Prs
  reviewGuides?: ReviewGuides
  git: Git
  harnesses: Harness[]
  exec: (bin: string, args: string[]) => Promise<ExecResult>
  resolveBin: (harnessId: string) => string | null
  attachments?: Attachments
  pickAttachments?: () => Promise<string[]>
  pickDirectory: () => Promise<string | null>
  openPath: (path: string) => Promise<void>
  /** Open an http(s) URL in the browser. */
  openExternal: (url: string) => Promise<void>
  /** Run a command line in a visible terminal window. */
  openTerminal: (argv: string[]) => Promise<void>
}

export const NO_VERIFY_COLUMN = 'This board has no Ad-hoc ⚡ column for verify cards to wait in.'

/** What a verify card asks for; it shows as the card's description, so it can be edited per epic. */
export const VERIFY_DESCRIPTION = `Every task in this epic is done, and this worktree has all of their branches merged.

1. Run the project's build, type checks and tests. Fix anything broken by the combined work and commit the fixes.
2. Report what you ran and the results.
3. Ask the user to check the app by hand ([QUESTION]), listing what to look at.
4. Once they confirm, list the epic's pull requests in the order they should be merged. Do not merge them.`

/**
 * Everything the renderer can call. Each key becomes an IPC channel (see index.ts).
 * Methods starting with "list" or "get" are reads; every other call tells the renderer to refetch.
 */
export function createApi(d: ApiDeps) {
  let harnessCache: HarnessInfo[] | null = null
  const { resolveBin } = d

  /** The ⚡ column an epic's verify card waits in; an error the renderer turns into "create one?" if there is none. */
  const verifyColumn = (epicId: number) => {
    const epic = d.db.getEpic(epicId)
    if (!epic) throw new Error(`Epic ${epicId} not found`)
    const column = d.db.getBoard(epic.board_id).columns.find(isVerifyColumn)
    if (!column) throw new Error(`${NO_VERIFY_COLUMN} Add one (Ad-hoc, with a ⚡ trigger) first.`)
    return column
  }

  const requireAttachments = () => {
    if (!d.attachments) throw new Error('Attachments are not configured')
    return d.attachments
  }
  async function pickAttachmentsInto(target: AttachmentTarget, scope: AttachmentScope): Promise<Attachment[]> {
    const store = requireAttachments()
    if (!d.pickAttachments) throw new Error('File picker is not configured')
    if (target.kind === 'task') d.db.getTask(target.id)
    else if (!d.db.getEpic(target.id)) throw new Error(`Epic ${target.id} not found`)
    const paths = await d.pickAttachments()
    return paths.map((p) => store.saveFromPath(target, scope, p))
  }

  /** Renderer input is untrusted: check the whole trigger, and only an explicit 'full' may run unrestricted. */
  const validTrigger = (t: Trigger | null) => {
    if (t === null) return t
    const route = (v: unknown) => v === null || Number.isInteger(v)
    if (typeof t !== 'object' || typeof t.prompt !== 'string' || typeof t.model !== 'string' || !route(t.onSuccess) || !route(t.onFailure)) {
      throw new Error('Invalid trigger')
    }
    if (t.permission !== 'read' && t.permission !== 'full') throw new Error(`Invalid permission "${String(t.permission)}"`)
    if (!d.harnesses.some((h) => h.id === t.harness)) throw new Error(`Unknown harness "${t.harness}"`)
    if (!t.prompt.trim()) throw new Error('Trigger prompt is empty')
    return t
  }

  const api = {
    // boards
    listBoards: () => d.db.listBoards(),
    getBoard: (id: number) => d.db.getBoard(id),
    listPrs: (boardId: number, opts?: { includeClosed?: boolean }) =>
      d.prs.list(d.db.getBoard(boardId).board.repo_path, opts),
    getPrContext: (boardId: number, number: number) => d.prs.getPrContext(boardId, number),
    async openPrSession(boardId: number, number: number, harness: string, model: string) {
      if (!d.harnesses.some((h) => h.id === harness)) throw new Error(`Unknown harness "${harness}"`)
      const res = await d.prs.getPrContext(boardId, number)
      if (!res.reused) {
        d.db.updateTask(res.task.id, { harness, model: model || null })
        d.runner.startAdhoc(res.task.id)
      }
      return { task: d.db.getTask(res.task.id), reused: res.reused }
    },
    startReviewGuide: (boardId: number, number: number, opts: ReviewGuideOptions) => {
      if (!d.reviewGuides) throw new Error('Review guides are not configured')
      return d.reviewGuides.start(boardId, number, opts)
    },
    addPrCommentDraft(taskId: number, input: AddPrCommentInput): PrCommentDraft {
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      if (task.pr_number == null) throw new Error(`Task ${taskId} is not linked to a PR`)
      const body = input.body.trim()
      if (!body) throw new Error('PR comment body cannot be empty')
      if (input.kind !== 'general' && input.kind !== 'inline') {
        throw new Error(`Invalid PR comment kind "${String(input.kind)}"`)
      }
      let path: string | undefined
      let line: number | undefined
      let side: 'LEFT' | 'RIGHT' | undefined
      if (input.kind === 'inline') {
        path = typeof input.path === 'string' ? normalizeGuidePath(input.path) : ''
        line = typeof input.line === 'number' && Number.isInteger(input.line) && input.line > 0 ? input.line : undefined
        if (!path || line === undefined) throw new Error('Inline PR comment requires path and positive line number')
        side = input.side === 'LEFT' ? 'LEFT' : 'RIGHT'
      }
      const status = input.status === 'draft' ? 'draft' : 'approved'
      const draft: PrCommentDraft = {
        id: randomUUID(),
        kind: input.kind,
        ...(path !== undefined ? { path } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(side !== undefined ? { side } : {}),
        body,
        status
      }
      const next = [...(task.pr_comment_drafts ?? []), draft]
      d.db.setPrCommentDrafts(taskId, next)
      return draft
    },
    updatePrCommentDraft(
      taskId: number,
      draftId: string,
      patch: { body?: string; status?: import('../shared/types').PrCommentDraftStatus }
    ) {
      return d.db.updatePrCommentDraft(taskId, draftId, patch)
    },
    async postPrComment(taskId: number, draftId: string): Promise<void> {
      if (!d.prs) throw new Error('PRs not configured')
      await d.prs.postTaskComment(taskId, draftId)
    },
    async postAllPrComments(taskId: number): Promise<void> {
      if (!d.prs) throw new Error('PRs not configured')
      const task = d.db.getTask(taskId)
      if (!task) throw new Error(`Task ${taskId} not found`)
      const approved = (task.pr_comment_drafts ?? []).filter((draft) => draft.status === 'approved')
      for (const draft of approved) {
        await d.prs.postTaskComment(taskId, draft.id)
      }
    },
    async submitPrReview(taskId: number, input: SubmitPrReviewInput) {
      if (!d.prs) throw new Error('PRs not configured')
      return d.prs.submitTaskReview(taskId, input)
    },
    async newBoard(): Promise<number | null> {
      const dir = await d.pickDirectory()
      if (!dir) return null
      const root = await d.git.root(dir)
      if (!root) throw new Error(`${dir} is not inside a git repository`)
      // PRs need a remote: default to them when there is one, local merges otherwise.
      const mode: FinishMode = (await d.git.hasRemote(root)) ? 'pr' : 'merge'
      return d.db.createBoard(basename(root), root, await d.git.defaultBranch(root), d.harnesses[0]?.id ?? '', mode)
    },
    listBranches: (id: number) => d.git.branches(d.db.getBoard(id).board.repo_path),
    renameBoard: (id: number, name: string) => d.db.renameBoard(id, name.trim() || 'Untitled'),
    async updateBaseBranch(id: number, branch: string) {
      const name = String(branch).trim()
      await d.git.assertBranch(d.db.getBoard(id).board.repo_path, name) // passed to git later: must be a real branch
      d.db.updateBoardBase(id, name)
    },
    setFinishMode(id: number, mode: FinishMode) {
      if (!['merge', 'pr', 'publish', 'notify'].includes(mode)) throw new Error(`Unknown finish mode "${mode}"`)
      d.db.setFinishMode(id, mode)
    },
    /** Removes the board's worktree folders too (leftover work is committed; branches stay in the repo). */
    async deleteBoard(id: number) {
      const { tasks, epics } = d.db.getBoard(id)
      d.runner.pause() // don't start a queued task on the board that is being torn down
      try {
        epics.forEach((e) => d.breakdowns.stop(e.id))
        tasks.forEach((t) => { d.runner.forget(t.id); d.reviewGuides?.forget(t.id) }) // detach + kill every session before any row is deleted
        await Promise.all(tasks.map((t) => d.runner.waitForIdle(t.id))) // bounded: a stuck harness can't hang the delete
        await Promise.all(tasks.map((t) => d.finisher.cleanup(t.id).catch(() => {}))) // best-effort; refuses fast if still active
        await Promise.all(epics.map((e) => d.finisher.removeEpicWorktree(e.id).catch(() => {}))) // notify-mode combined epic worktrees
        tasks.forEach((t) => d.attachments?.removeTaskFiles(t.id))
        epics.forEach((e) => d.attachments?.removeEpicFiles(e.id))
        d.db.deleteBoard(id)
      } finally {
        d.runner.resume()
      }
      d.runner.pump()
    },

    // columns
    addColumn: (boardId: number, name: string) => d.db.addColumn(boardId, name.trim() || 'New column'),
    updateColumn(id: number, patch: Partial<Pick<Column, 'name' | 'is_done' | 'finish_on_enter' | 'trigger'>>) {
      if (patch.trigger !== undefined) validTrigger(patch.trigger)
      d.db.updateColumn(id, patch)
      d.runner.pump() // marking a column done can unblock tasks
    },
    deleteColumn: (id: number) => d.db.deleteColumn(id),
    moveColumn: (id: number, toIndex: number) => d.db.moveColumn(id, toIndex),

    // tasks
    createTask(boardId: number, columnId: number, title: string, description = '', epicId: number | null = null) {
      const epic = epicId ? d.db.getEpic(epicId) : undefined // ignore a stale/foreign epic rather than half-create the task
      const id = d.db.createTask(boardId, columnId, title.trim() || 'Untitled', description)
      if (epic?.board_id === boardId) d.db.updateTask(id, { epic_id: epic.id })
      d.runner.onEnter(id)
      return id
    },
    updateTask: (id: number, patch: { title?: string; description?: string; epic_id?: number | null; harness?: string | null; model?: string | null }) => {
      if (patch.harness != null && !d.harnesses.some((h) => h.id === patch.harness)) throw new Error(`Unknown harness "${patch.harness}"`)
      d.db.updateTask(id, patch)
    },
    setBlockers(id: number, blockerIds: number[]) {
      d.db.setBlockers(id, blockerIds)
      d.runner.pump() // may have unblocked it
    },
    /** Removes the task's worktree too (leftover work is committed; the branch stays in the repo). */
    async deleteTask(id: number) {
      d.runner.forget(id) // detach + kill before anything is cascade-deleted
      d.reviewGuides?.forget(id)
      await d.runner.waitForIdle(id) // wait for the process to actually exit (bounded), not just activeWaitMs
      await d.finisher.cleanup(id).catch(() => {}) // best-effort; a missing/broken worktree mustn't block deleting
      d.attachments?.removeTaskFiles(id)
      d.db.deleteTask(id)
      d.runner.pump() // its dependents may be unblocked now
    },
    moveTask(id: number, columnId: number, index: number) {
      const from = d.db.moveTask(id, columnId, index)
      if (from !== columnId) {
        d.db.setTaskState(id, { auto_start: 0, failure_bounces: 0 }) // you moved it yourself: no auto-start (a blocked card in a ⚡ column still waits there)
        d.runner.onEnter(id)
      }
    },
    retryTask: (id: number) => d.runner.retry(id),
    /** The user opened the card: clear its attention mark. */
    seenTask(id: number) {
      if (d.db.getTask(id).attention) d.db.setTaskState(id, { attention: null })
    },
    archiveDone: (columnId: number) => d.db.archiveDone(columnId),
    answerQuestion(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Answer is empty')
      d.runner.answer(id, text.trim(), attachmentIds)
    },
    /** A fresh session on the card with the user's instruction (any column; the card stays where it is). */
    newTaskSession(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Write an instruction for the new session')
      d.runner.newSession(id, text.trim(), attachmentIds)
    },
    followUpTask(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Follow-up message is empty')
      d.runner.followUp(id, text.trim(), attachmentIds)
    },
    // attachments
    listTaskAttachments: (taskId: number) => requireAttachments().listTask(taskId),
    listEpicAttachments: (epicId: number) => requireAttachments().listEpic(epicId),
    pickTaskAttachments: (taskId: number) => pickAttachmentsInto({ kind: 'task', id: taskId }, 'task'),
    pickEpicAttachments: (epicId: number) => pickAttachmentsInto({ kind: 'epic', id: epicId }, 'epic'),
    addTaskAttachment: (taskId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind: 'task', id: taskId }, 'task', file),
    addEpicAttachment: (epicId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind: 'epic', id: epicId }, 'epic', file),
    pickStagedAttachments: (kind: 'task' | 'epic', targetId: number) =>
      pickAttachmentsInto({ kind, id: targetId }, 'staged'),
    stageAttachment: (kind: 'task' | 'epic', targetId: number, file: UploadAttachmentInput) =>
      requireAttachments().saveFromBase64({ kind, id: targetId }, 'staged', file),
    deleteAttachment: (id: number) => requireAttachments().remove(id),
    getAttachmentPreview: (id: number) => requireAttachments().getPreviewDataUrl(id),
    openAttachment: (id: number) => d.openPath(requireAttachments().getFilePath(id)),
    listArtifacts: (taskId: number) => d.db.listArtifacts(taskId),
    stopTask: (id: number) => d.runner.stop(id),
    listRuns: (taskId: number) => d.db.listRuns(taskId),
    getRunEvents: (runId: number) => d.db.runEvents(runId),
    finishTask: (id: number) => d.finisher.finish(id),
    /** Notify mode only: mark the task finished and delete its worktree (leftover work is committed to the branch). */
    finishTaskAndRemoveWorktree: (id: number) => d.finisher.finishAndCleanup(id),
    removeWorktree: (id: number) => d.finisher.cleanup(id),
    /** The task's changes vs the base branch (or PR base ref for PR cards). */
    async getChanges(id: number, ignoreWhitespace = false): Promise<string> {
      const opts = { ignoreWhitespace, maxChars: 1_000_000 }
      const t = d.db.getTask(id)
      const { board } = d.db.getBoard(t.board_id)
      let base = board.base_branch
      if (t.pr_number != null) {
        const prBase = d.prs?.resolvePrBaseRef
          ? await d.prs.resolvePrBaseRef(board.repo_path, t.pr_number).catch(() => null)
          : null
        if (prBase) {
          base = prBase
        } else if (d.prs?.getPrDiff) {
          const ghDiff = await d.prs.getPrDiff(board.repo_path, t.pr_number, opts.maxChars).catch(() => null)
          if (ghDiff) return ghDiff
        }
      }
      let diff: string
      if (t.worktree_path && existsSync(t.worktree_path)) {
        diff = await d.git.diff(t.worktree_path, base, opts)
      } else if (!t.branch) {
        return '(no branch yet)'
      } else {
        // After a local merge base...branch is empty: diff from where the branch left base instead.
        diff = t.merge_base
          ? await d.git.diffRange(board.repo_path, t.merge_base, t.branch, opts)
          : await d.git.diffBranch(board.repo_path, base, t.branch, opts)
      }
      if (t.pr_number != null && diff === '(no changes)' && d.prs?.getPrDiff) {
        const ghDiff = await d.prs.getPrDiff(board.repo_path, t.pr_number, opts.maxChars).catch(() => null)
        if (ghDiff) return ghDiff
      }
      return diff
    },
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
    openWorktree(taskId: number) {
      const p = d.db.getTask(taskId).worktree_path
      if (!p) throw new Error('This task has no worktree yet')
      return d.openPath(p)
    },

    // epics
    createEpic: (boardId: number, title: string, description = '', color = '#6366f1') =>
      d.db.createEpic(boardId, title.trim() || 'Untitled epic', description, color),
    updateEpic: (id: number, patch: { title?: string; description?: string; color?: string }) => d.db.updateEpic(id, patch),
    /** Open a notify-mode epic's combined worktree (all finished task branches merged). */
    openEpicWorktree(epicId: number) {
      const p = d.db.getEpic(epicId)?.worktree_path
      if (!p) throw new Error('This epic has no combined worktree')
      return d.openPath(p)
    },
    removeEpicWorktree: (epicId: number) => d.finisher.removeEpicWorktree(epicId),
    async deleteEpic(id: number) {
      d.breakdowns.stop(id)
      d.attachments?.removeEpicFiles(id)
      await d.finisher.removeEpicWorktree(id).catch(() => {}) // a missing/broken worktree mustn't block deleting
      d.db.deleteEpic(id)
    },
    /** Everything waiting on the user, across boards. An epic's question lives with its (in-memory) session. */
    listInbox: () => d.db.inbox().map((i) =>
      i.kind === 'epic' && i.attention === 'question' ? { ...i, detail: d.breakdowns.get(i.id).question } : i),
    /** The user opened or viewed the epic: clear its attention mark. */
    seenEpic(id: number) {
      if (d.db.getEpic(id)?.attention) d.db.setEpicState(id, { attention: null })
    },
    getBreakdown: (epicId: number) => d.breakdowns.get(epicId),
    startBreakdown: (epicId: number, harness: string, model: string) => d.breakdowns.start(epicId, harness, model),
    startBrainstorm: (epicId: number, harness: string, model: string) => d.breakdowns.startBrainstorm(epicId, harness, model),
    answerBreakdown(epicId: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Answer is empty')
      d.breakdowns.answer(epicId, text.trim(), attachmentIds)
    },
    stopBreakdown: (epicId: number) => d.breakdowns.stop(epicId),
    discardDraft(epicId: number) {
      d.db.setEpicDraft(epicId, null)
      d.db.setEpicState(epicId, { attention: null })
    },
    /** Create the (possibly edited) draft's tasks in the first column, plus a verify card if asked. */
    approveDraft(epicId: number, draft: DraftTask[], verify = false) {
      const clean = compactDraft(draft) // drops blank rows, keeping dependencies on the right tasks
      if (!clean.length) throw new Error('The draft has no tasks')
      if (verify) verifyColumn(epicId) // refuse before creating anything
      d.db.setEpicState(epicId, { attention: null })
      const ids = d.db.createTasksFromDraft(epicId, clean)
      ids.forEach((id) => d.runner.onEnter(id))
      return verify ? [...ids, api.addVerifyTask(epicId)] : ids
    },
    /**
     * A "Verify: <epic>" card blocked by every task in the epic. It waits in the Verify / Ad-hoc ⚡ column and runs
     * once the whole epic is done, in a worktree with all of the epic's branches merged. Without such a column it is
     * refused (the renderer offers addAdhocColumn first).
     */
    /** Add the default Ad-hoc ⚡ column (with the agent the board's ⚡ columns use), unless one already exists. */
    addAdhocColumn(boardId: number) {
      const { columns } = d.db.getBoard(boardId)
      const existing = columns.find(isVerifyColumn)
      if (existing) return existing.id
      const harness = columns.find((c) => c.trigger)?.trigger?.harness ?? d.harnesses[0]?.id ?? ''
      const id = d.db.addColumn(boardId, 'Ad-hoc')
      d.db.updateColumn(id, { trigger: { harness, model: '', permission: 'full', prompt: ADHOC_PROMPT, onSuccess: null, onFailure: null } })
      return id
    },
    addVerifyTask(epicId: number) {
      const epic = d.db.getEpic(epicId)
      if (!epic) throw new Error(`Epic ${epicId} not found`)
      const { tasks } = d.db.getBoard(epic.board_id)
      const blockers = tasks.filter((t) => t.epic_id === epicId).map((t) => t.id)
      if (!blockers.length) throw new Error('This epic has no tasks to verify yet')
      const column = verifyColumn(epicId)
      const id = d.db.createTask(epic.board_id, column.id, `Verify: ${epic.title}`, VERIFY_DESCRIPTION)
      d.db.updateTask(id, { epic_id: epicId })
      d.db.setBlockers(id, blockers)
      d.runner.onEnter(id)
      return id
    },

    // settings & harnesses
    getSettings: () => d.db.getSettings(),
    saveSettings(s: Settings) {
      const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
      if (!s || !int(s.maxConcurrency, 1, 16) || !int(s.idleTimeoutMin, 1, 1440) || !int(s.maxTurns, 1, 100)
        || !int(s.maxFailureBounces, 0, 50)
        || typeof s.binPaths !== 'object' || s.binPaths === null || Object.values(s.binPaths).some((v) => typeof v !== 'string')
        || typeof s.notifications !== 'object' || s.notifications === null || NOTIFY_KINDS.some((k) => typeof s.notifications[k] !== 'boolean')) {
        throw new Error('Invalid settings')
      }
      const notifications = Object.fromEntries(NOTIFY_KINDS.map((k) => [k, s.notifications[k]])) as Settings['notifications']
      d.db.saveSettings({
        maxConcurrency: s.maxConcurrency, idleTimeoutMin: s.idleTimeoutMin, maxTurns: s.maxTurns,
        maxFailureBounces: s.maxFailureBounces, binPaths: s.binPaths, notifications
      })
      harnessCache = null
    },
    async listHarnesses(refresh = false): Promise<HarnessInfo[]> {
      if (harnessCache && !refresh) return harnessCache
      harnessCache = await Promise.all(d.harnesses.map(async (h): Promise<HarnessInfo> => {
        const path = resolveBin(h.id)
        const base = { id: h.id, name: h.name, bin: h.bin, path }
        if (!path) return { ...base, version: null, loggedIn: false, authDetail: 'Not installed', models: [] }
        const p = await h.probe((args) => d.exec(path, args))
        return { ...base, version: p.version, loggedIn: p.loggedIn, authDetail: p.detail, models: p.models }
      }))
      return harnessCache
    },
    async loginHarness(id: string) {
      const h = d.harnesses.find((x) => x.id === id)
      const path = resolveBin(id)
      if (!h || !path) throw new Error('Harness is not installed')
      await d.openTerminal([path, ...h.loginArgs])
    }
  }
  return api
}

export type Api = ReturnType<typeof createApi>
