import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildPrReviewAttribution,
  buildTicketChatAttribution,
  type TicketChatTrigger
} from '../shared/analytics'
import type { AgentRunnerConfig, Board, Column, NotifyKind, PushEvent, Run, SessionEvent, Task, TaskBlocker, VerificationRun } from '../shared/types'
import { STOCK_REVIEW_PROMPT } from '../shared/workflowTemplates'
import { bounded, collectReviewEvidence } from '../shared/reviewEvidence'
import { blockerKey, evidenceExcerpt, suggestedBlockerAction } from '../shared/blockers'
import { isFanout, runnerConfigs, validateTriggerShape } from '../shared/columns'
import { effectiveEffort, modelLabel } from '../shared/effort'
import { columnScript, formatScriptOutput, preflightScripts, regularScripts, resolveScriptSelection } from '../shared/verification'
import { dedupeAttachments, formatAttachmentsSection, formatEpicDocsSection, formatUserTurn, type Attachments } from './attachments'
import { LEGACY_STOCK_REVIEW_PROMPT, PREVIOUS_STOCK_REVIEW_PROMPT, type Db } from './db'
import { renderEpicBackground, renderEpicContext, REVIEW_SCOPE_CHECK, SCOPE_CHECK } from './epicContext'
import type { Git } from './git'
import { supportedEffort, type Harness, type HarnessAttachment } from './harnesses/types'
import { CONTINUE_PROMPT, protocol, type Marker, type SessionSpec, type Spawn } from './session'
import { startCardSession, type SessionBrowser } from './session-browser'
import { PR_COMMENTS_ARTIFACT, PR_RULES_REMINDER, parsePrCommentDrafts } from './prs'
import type { PrReviewEvidence } from './prs'
import type { Verifier } from './verify'

export interface RunnerDeps {
  db: Db
  harnesses: Harness[]
  browser?: SessionBrowser
  /** Runs the board's trusted scripts for script columns, preflights, and on demand. */
  verifier?: Pick<Verifier, 'run' | 'cancel'> & Partial<Pick<Verifier, 'runPreflight' | 'runRegular' | 'runScripts' | 'runAllScripts' | 'runScript'>>
  git: Pick<Git, 'ensureWorktree' | 'branchTaken' | 'diff' | 'merge' | 'abortMerge' | 'isDirty' | 'commitAll' | 'headSha' | 'branchSha' | 'independentCommits' | 'hasRef' | 'isAncestor' | 'logOneline' | 'diffStat'> & Partial<Pick<Git, 'remoteUrl'>>
  spawn: Spawn
  approve?: (taskTitle: string, ...args: Parameters<NonNullable<SessionSpec['approve']>>) => Promise<boolean>
  /** Absolute path of a harness binary, or null if not installed. */
  resolveBin: (harnessId: string) => string | null
  worktreeRoot: string
  /** Persistent attachment store (optional in unit tests). */
  attachments?: Attachments
  push: (e: PushEvent) => void
  /** Desktop notification (e.g. the agent asked a question). */
  notify?: (kind: NotifyKind, title: string, body: string) => void
  /** A card entered a done column: finish it. */
  onFinishColumn?: (taskId: number) => void
  /** True while a card's finish is running: its dependents wait for the outcome. */
  isFinishing?: (taskId: number) => boolean
  /** Hard cap on how long `waitForIdle` waits for a killed session to actually exit. */
  stopWaitMs?: number
  /** Read-only GitHub evidence collector. Optional for isolated runner tests. */
  collectPrReviewEvidence?: (repoPath: string, number: number) => Promise<PrReviewEvidence>
}

function needsCombinedCheckout(task: Task): boolean {
  return Boolean(task.uses_epic_context && !task.merge_base)
}

function isReviewStage(column: Column): boolean {
  return column.review_role === 'review' || column.review_role === 'pr-review'
}

/** Full-auto work outside Review. A one-off session in a read-only stage (say, a question in Plan) is not the build. */
function isBuildWork(column: Column, permission: 'read' | 'full'): boolean {
  return permission === 'full' && !isReviewStage(column) && column.trigger?.permission !== 'read'
}

function reviewPrompt(column: Column, prompt: string): string {
  return isReviewStage(column) && (prompt === LEGACY_STOCK_REVIEW_PROMPT || prompt === PREVIOUS_STOCK_REVIEW_PROMPT)
    ? STOCK_REVIEW_PROMPT : prompt
}

/** PR reviews are about someone's PR and combined cards about the whole epic, so neither is held to one card's scope. */
function scopeCheck(column: Column, task: Task): string {
  if (!column.trigger || column.review_role === 'pr-review' || task.uses_epic_context) return ''
  return isReviewStage(column) ? REVIEW_SCOPE_CHECK : SCOPE_CHECK
}

/** A PR review whose findings are its result. One with its own failure route still sends defects there. */
const isPrReport = (column: Column) => column.review_role === 'pr-review' && !column.trigger?.onFailure

const ASK_FOR_PR = 'Which pull request should I review? Reply with its number or its GitHub link.'

type PrReference = { number: number | null; repo: string | null; source: string; reason?: string }
/**
 * The PR a card is about, from its most authoritative source only: the linked PR, then PR URLs, then "PR 12", then
 * "#12", then a bare number. Weaker matches are ignored, so "Fix 2 bugs" never competes with the card's linked PR.
 */
function prReferences(task: Task): PrReference[] {
  const urls = (text: string, linked: boolean): PrReference[] => {
    const source = linked ? 'linked PR URL' : 'card PR URL'
    const m = text.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i)
    if (!m) return linked ? [{ repo: null, number: null, source, reason: 'The linked PR URL is not a supported GitHub pull request URL.' }] : []
    const number = Number(m[2])
    return Number.isSafeInteger(number) && number > 0
      ? [{ repo: m[1].toLowerCase().replace(/\.git$/, ''), number, source }]
      : [{ repo: null, number: null, source, reason: 'PR URL must contain a positive safe integer number.' }]
  }
  if (task.pr_number != null && !(Number.isSafeInteger(task.pr_number) && task.pr_number > 0)) {
    return [{ number: null, repo: null, source: 'linked PR number', reason: 'The linked PR number is not a positive safe integer.' }]
  }
  const text = `${task.title}\n${task.description}`
  const numbers = (source: string, value: string, pattern: RegExp): PrReference[] =>
    [...value.matchAll(pattern)].map((m) => Number(m[1])).filter((n) => Number.isSafeInteger(n) && n > 0).map((number) => ({ number, repo: null, source }))
  const tiers: (() => PrReference[])[] = [
    () => [
      ...(task.pr_number != null ? [{ number: task.pr_number, repo: null, source: 'linked PR number' }] : []),
      ...(task.pr_url ? urls(task.pr_url, true) : [])
    ],
    () => [...text.matchAll(/https?:\/\/github\.com\/[^\s<>"')\]]+/gi)].flatMap((m) => urls(m[0].replace(/[.,;]+$/, ''), false)),
    () => numbers('card PR number', text, /\b(?:PR|pull request)(?:[ \t]+number)?[ \t:#]*(\d+)\b/gi),
    () => numbers('card number', text, /(?:^|[\s([])#(\d+)\b/g),
    () => [
      ...numbers('card title number', task.title, /(?:^|\s)(\d+)(?=\s|$|[:.,])/g),
      ...numbers('card description number', task.description, /^\s*(\d+)\s*$/g)
    ]
  ]
  for (const tier of tiers) {
    const found = tier()
    if (found.length) return found
  }
  return []
}

function githubRepoFromRemote(remote: string): string | null {
  const match = remote.trim().match(/^(?:(?:https?|ssh):\/\/github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?\/?$/i)
  return match?.[1]?.toLowerCase() ?? null
}

function boundReviewText(value: string, max: number, label: string): string {
  if (value.length <= max) return value
  return `${value.slice(0, max)}\n\n[${label} truncated; ${value.length - max} characters omitted.]`
}

function renderPrEvidence(e: PrReviewEvidence): string {
  const part = <T,>(name: string, value: { available: true; value: T } | { available: false; reason: string }, render: (v: T) => string, cap = 8_000) =>
    value.available ? `### ${name}\n${boundReviewText(render(value.value), cap, `GitHub ${name.toLowerCase()}`)}` : `### ${name}\nUnavailable: ${value.reason}`
  return [
    `Source: GitHub PR #${e.requestedNumber}`,
    part('Identity', e.identity, (v) => `PR #${v.number}${v.url ? ` — ${v.url}` : ''}`),
    `### Metadata\n${(['title', 'description', 'headRefName', 'baseRefName'] as const).map((key) => {
      const labels = { title: 'Title', description: 'Description', headRefName: 'Head branch', baseRefName: 'Base branch' }
      const field = e.metadata[key]
      return field.available ? `${labels[key]}: ${boundReviewText(field.value || (key === 'description' ? '(empty)' : ''), key === 'description' ? 4_000 : 512, labels[key])}` : `${labels[key]} unavailable: ${bounded(field.reason, 512)}`
    }).join('\n')}`,
    part('Changed files', e.changedFiles, (v) => v.length ? v.map((f) => `- ${f}`).join('\n') : '(none)', 5_000),
    part('Checks', e.checks, (v) => v.length ? v.map((c) => `- ${c.name ?? '(unnamed)'}: ${c.conclusion ?? c.state ?? c.status ?? 'unknown'}${c.url ? ` — ${c.url}` : ''}`).join('\n') : '(no checks reported)', 5_000),
    part('Diff', e.diff, (v) => v || '(empty diff)', 18_000),
    `Head revision: ${e.revision.status}${e.revision.headRefOid ? ` (${e.revision.headRefOid})` : ''}${e.revision.observedHeadRefOid ? `; observed ${e.revision.observedHeadRefOid}` : ''}${e.revision.reason ? `; ${e.revision.reason}` : ''}`,
    `Freshness: ${e.revision.status === 'verified' ? 'head unchanged during evidence collection' : e.revision.status === 'changed' ? 'stale; head changed during evidence collection' : 'unknown; head revision could not be verified'}`,
    e.diffTruncated ? 'Notice: GitHub diff was truncated by the collector.' : ''
  ].filter(Boolean).join('\n\n')
}

/** Fills `{{a.b}}` placeholders; unknown ones become ''. */
export function render(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, k: string) => vars[k] ?? '')
}

export const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'task'

/** A compact handoff for a fresh builder: what the previous one did, not its transcript. */
function renderHandoff(summary: string, log: string, stat: string): string {
  return [
    '## Handoff from the previous builder',
    `### Previous builder summary\n\n${summary.trim() || '(no summary)'}`,
    `### Commits since the base branch\n\n${log.trim() || '(no commits)'}`,
    `### Changes since the base branch\n\n${stat.trim() || '(no changes)'}`
  ].join('\n\n')
}

const BLOCKER_SECTION_LIMIT = 8_000

/** Direct dependencies are context only. The session receives the snapshot path separately from the prompt. */
function renderBlockerReferences(db: Db, dependent: Task, snapshot: string): string {
  const sources = dependent.blocked_by.map((id) => {
    const source = db.getTask(id)
    if (!source) return { number: id, label: `Source card #${id}`, detail: 'Card is unavailable.' }
    const seenGroups = new Set<number>()
    let summary = ''
    for (const run of db.listRuns(id)) {
      if (!run.ended_at) continue
      if (run.fanout_group_id) {
        if (seenGroups.has(run.fanout_group_id)) continue
        seenGroups.add(run.fanout_group_id)
        const group = db.getFanoutGroup(run.fanout_group_id)
        if (!group || !['succeeded', 'failed'].includes(group.status)) continue
        summary = group.combined_summary?.trim() ?? ''
      } else summary = run.summary?.trim() ?? ''
      if (summary) break
    }
    const label = `Source card #${source.number}: ${source.title}`
    const summaryFile = `card-${id}-summary.txt`
    if (summary) writeFileSync(join(snapshot, summaryFile), summary, { mode: 0o600 })
    const entries = db.listArtifacts(id).map((artifact) => {
      const file = `card-${id}-artifact-${artifact.id}.txt`
      writeFileSync(join(snapshot, file), artifact.content, { mode: 0o600 })
      return { ...artifact, file }
    })
    const summaryRef = summary ? summaryFile : '(no completed summary available)'
    const inventory = entries.length
      ? entries.map((a) => `- Artifact from card #${source.number}, ${a.name}: ${a.file}
${bounded(a.content, 450)}`).join('\n')
      : '(no artifacts available)'
    const detail = [
      `Status: ${source.status}`,
      `Summary from card #${source.number}: ${summaryRef}`,
      ...(summary ? [bounded(summary, 850)] : []),
      `Artifacts (${entries.length}):\n${inventory}`
    ].join('\n')
    return { number: source.number, label, detail }
  })
  const index = join(snapshot, 'index.txt')
  writeFileSync(index, sources.map(({ label, detail }) => `### ${label}
${detail}`).join('\n\n'), { mode: 0o600 })
  const heading = `## Direct blocker references

Upstream reference material. Full file inventory and source attribution: ${index}`
  const ids = sources.map(({ number }) => String(number)).join(', #')
  const sourceList = `Source cards: #${ids}`
  const separatorCost = sources.length * 2
  const perSource = Math.floor((BLOCKER_SECTION_LIMIT - heading.length - separatorCost) / sources.length)
  // Reserve the source identities first. For exceptionally large dependency sets the index has the complete list.
  if (perSource < 160) return [heading, bounded(sourceList, BLOCKER_SECTION_LIMIT - heading.length - 2)].join('\n\n')
  return [heading, ...sources.map(({ label, detail }) =>
    `${bounded(`### ${label}`, Math.min(250, Math.floor(perSource / 2)))}
${bounded(detail, perSource - Math.min(250, Math.floor(perSource / 2)) - 1)}`
  )].join('\n\n')
}

interface BaseActive {
  columnId: number
  /** False when the user moved/deleted the card mid-session: don't touch or route it afterwards. */
  route: boolean
  /** False when killed for card move/delete/follow-up interruption: don't overwrite task status. */
  updateStatus: boolean
  /** True once the task is being deleted: record/onSessionId/onArtifact become no-ops. */
  detached: boolean
}

interface AgentActive extends BaseActive {
  kind: 'agent'
  /** Kills the session process; null until it has started. */
  stop: ((reason: string) => void) | null
  forceStop: (() => void) | null
  runId: number
  /** Set when we kill the session; becomes the failure summary unless the agent already finished. */
  killReason: string | null
  /** False after Stop: set the status but keep the card in its column. */
  move: boolean
  /** This session just combined its epic's branches. */
  combined?: boolean
}

interface VerificationActive extends BaseActive {
  kind: 'verification'
  cancelled: boolean
  reason: string | null
}

/** Checkout/preflight work before an agent run exists. It holds a concurrency slot and can be cancelled. */
interface PreflightActive extends BaseActive {
  kind: 'preflight'
  cancelled: boolean
  reason: string | null
  /** The block this Resume attempt is retrying; restored if the attempt is cancelled. */
  previousBlocker: TaskBlocker | null
}

/** Everything a fan-out child needs to render its prompt; prepared once for the whole group. */
interface FanoutContext {
  task: Task
  column: Column
  boardName: string
  baseBranch: string
  worktree: string
  branch: string
  notes: string[]
  epicTitle: string
  epicDescription: string
  epicContext: string
  epicAttachments: HarnessAttachment[]
  addDirs?: string[]
  filesDir: string
  artifacts: { name: string; content: string }[]
  diff: string
  prevSummary: string
  blockerReferences: string
  blockerDirs: string[]
  reviewEvidence: string
  scriptOutput: string
  maxTurns: number
  idleTimeoutMin: number
}

interface FanoutChild {
  index: number
  config: AgentRunnerConfig
  /** The effort this runner sends and records ('' = harness default or no effort setting). */
  effort: string
  label: string
  runId: number
  /** A process is running (or about to start) and holds a concurrency slot. */
  live: boolean
  /** This runner has a final done/failed result for the current fan-in. */
  terminal: boolean
  /** Paused on a question; the group waits until it is answered. */
  question: boolean
  stop: ((reason: string) => void) | null
  forceStop: (() => void) | null
  killReason: string | null
}

interface FanoutActive extends BaseActive {
  kind: 'fanout'
  /** False after Stop: set the status but keep the card in its column. */
  move: boolean
  groupId: number
  children: FanoutChild[]
  outcomes: Map<number, Marker>
  cancelled: boolean
  killReason: string | null
  context: FanoutContext | null
}

type Active = AgentActive | VerificationActive | PreflightActive | FanoutActive

export function createRunner(d: RunnerDeps) {
  type Queued = ReturnType<Db['queued']>[number] // the queue is the tasks table (status 'queued')
  const active = new Map<number, Active>() // taskId → session
  const idleWaiters = new Map<number, Set<(idle: boolean) => void>>() // taskId → waiters for its session to exit

  const changed = () => d.push({ type: 'changed' })

  /** Combined cards get the whole epic; every other epic card gets its background, minus what its prompts already show. */
  /** What a ticket can read from its epic: the documents its sessions saved, and the latest design. */
  function epicDocuments(epicId: number): { name: string; content: string }[] {
    const design = d.db.getEpicDesign(epicId)
    return [...(design ? [{ name: 'design.md', content: design.content }] : []), ...d.db.listEpicArtifacts(epicId)]
  }

  function epicContextFor(task: Task, prompts: string[]): string {
    const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
    if (!epic) return ''
    return task.uses_epic_context ? renderEpicContext(d.db, epic, task)
      : renderEpicBackground(d.db, epic, task, !prompts.every((p) => /{{\s*epic\.description\s*}}/.test(p)))
  }

  /** A column with its purpose worked out: a read-only step that sends failures back to a full-auto step is a Review. */
  function stageOf(columnId: number): Column | undefined {
    const col = d.db.getColumn(columnId)
    if (!col || isReviewStage(col) || col.trigger?.permission !== 'read' || col.trigger.onFailure == null) return col
    return d.db.getColumn(col.trigger.onFailure)?.trigger?.permission === 'full' ? { ...col, review_role: 'review' } : col
  }

  // Sessions delete their own copies when they end; anything here was left behind by a crash or a forced quit.
  const handoffRoot = join(d.worktreeRoot, '.handoffs')
  removeBlockerSnapshot(handoffRoot)

  function createBlockerSnapshot(task: Task) {
    if (!task.blocked_by.length) return undefined
    mkdirSync(handoffRoot, { recursive: true, mode: 0o700 })
    return mkdtempSync(join(handoffRoot, `card-${task.id}-`))
  }

  function removeBlockerSnapshot(path: string | undefined) {
    if (!path) return
    try { rmSync(path, { recursive: true, force: true }) }
    catch (error) { console.error('Could not remove blocker snapshot', error) }
  }

  /** Wake every `waitForIdle` caller once the task's session has actually finished. */
  function releaseIdle(taskId: number) {
    const waiters = idleWaiters.get(taskId)
    if (!waiters) return
    idleWaiters.delete(taskId)
    for (const resolve of waiters) resolve(true)
  }

  /** Resolve true once the task has no active session; false after `ms` (a harness that ignores SIGTERM cannot hang). */
  async function waitForIdle(taskId: number, ms = d.stopWaitMs ?? 15_000): Promise<boolean> {
    if (!active.has(taskId)) return true
    return new Promise<boolean>((resolve) => {
      const waiters = idleWaiters.get(taskId) ?? new Set()
      idleWaiters.set(taskId, waiters)
      let timer: NodeJS.Timeout
      const done = (idle: boolean) => {
        clearTimeout(timer)
        waiters.delete(done)
        resolve(idle)
      }
      timer = setTimeout(() => done(false), ms)
      waiters.add(done)
    })
  }

  /**
   * Run only the board's environment gates. The fallback keeps simple test doubles (which only implement `run`)
   * usable; the real verifier always provides the subset operation.
   */
  const scriptsOf = (board: Board) => board.scripts ?? board.verification_checks ?? []

  async function runPreflight(taskId: number, board: Board): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runPreflight) return d.verifier.runPreflight(taskId)
    const ids = new Set(preflightScripts(scriptsOf(board)).map((script) => script.id))
    return (await d.verifier.run(taskId)).filter((run) => ids.has(run.check_id))
  }

  /** Run only the ordinary scripts. */
  async function runRegular(taskId: number, board: Board): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runRegular) return d.verifier.runRegular(taskId)
    const ids = new Set(regularScripts(scriptsOf(board)).map((script) => script.id))
    return (await d.verifier.run(taskId)).filter((run) => ids.has(run.check_id))
  }

  /**
   * Run a script column's selected scripts. The real verifier owns preflight ordering and blocking; a simple test
   * double that only implements `run` is filtered down to the same selection.
   */
  async function runScriptSelection(taskId: number, board: Board, scriptIds?: string[]): Promise<VerificationRun[]> {
    if (!d.verifier) return []
    if (d.verifier.runScripts) return d.verifier.runScripts(taskId, scriptIds)
    const scripts = scriptsOf(board)
    const selected = resolveScriptSelection(scripts, scriptIds === undefined ? null : { scriptIds })
    const ids = new Set(selected.map((script) => script.id))
    const gateIds = new Set(preflightScripts(scripts).map((script) => script.id))
    // A double that implements the subset operations still gets the same preflight-before-work ordering.
    if (d.verifier.runPreflight || d.verifier.runRegular) {
      const preflight = await runPreflight(taskId, board)
      if (preflight.some((run) => run.outcome !== 'passed')) return preflight
      const regular = await runRegular(taskId, board)
      return [...preflight, ...regular.filter((run) => ids.has(run.check_id))]
    }
    const runs = await d.verifier.run(taskId)
    // Legacy doubles return only the runs for the configured board; keep them when no script ids are known.
    return ids.size || scripts.length ? runs.filter((run) => ids.has(run.check_id) || gateIds.has(run.check_id)) : runs
  }

  function kill(taskId: number, reason: string, route: boolean, updateStatus = route) {
    const a = active.get(taskId)
    if (!a) return
    a.route = route
    a.updateStatus = updateStatus
    if (a.kind === 'verification' || a.kind === 'preflight') {
      a.reason ??= reason
      a.cancelled = true
      d.verifier?.cancel(taskId)
      return
    }
    if (a.kind === 'fanout') {
      a.cancelled = true
      a.killReason ??= reason
      d.db.cancelFanoutGroup(a.groupId)
      d.db.closeOpenRuns(taskId, reason)
      for (const child of a.children) {
        if (!child.live) child.terminal = true
        child.killReason ??= reason
        child.stop?.(reason)
      }
      if (a.updateStatus) {
        const status = d.db.getTask(taskId).status
        if (status === 'running' || status === 'waiting') d.db.setStatus(taskId, 'failed')
      }
      maybeFinishCancelledFanout(taskId, a)
      changed()
      pump()
      return
    }
    a.killReason ??= reason
    a.stop?.(reason)
  }

  /**
   * Persist an environment block and notify once per distinct blocker key. Repeated equivalent blockers only
   * update the evidence/count: no second notification and no automatic attempt.
   */
  function recordBlocker(task: Task, col: Column, board: Board, runs: VerificationRun[]): TaskBlocker | null {
    const run = runs.find((r) => r.outcome === 'environment_blocked')
    if (!run) return null
    const check = scriptsOf(board).find((c) => c.id === run.check_id)
    const output = run.output_ref ? d.db.getVerificationOutput(run.output_ref)?.content : undefined
    const evidence = evidenceExcerpt(output) ||
      `${run.check_id}: environment_blocked${run.exit_code === null ? '' : ` (exit ${run.exit_code})`}`
    const current = d.db.getTask(task.id)
    const previous = current.blocker
    const base: TaskBlocker = {
      check_id: run.check_id,
      check_name: check?.name || run.check_id,
      outcome: run.outcome,
      commit_sha: run.commit_sha,
      exit_code: run.exit_code,
      verification_run_id: run.id,
      output_ref: run.output_ref,
      evidence,
      suggested_action: suggestedBlockerAction(check),
      detected_at: new Date().toISOString(),
      occurrence_count: 1,
      notified: true
    }
    const repeated = previous !== null && blockerKey(previous) === blockerKey(base)
    const blocker: TaskBlocker = repeated
      ? { ...base, detected_at: previous.detected_at, occurrence_count: previous.occurrence_count + 1, notified: true }
      : base
    if (current.status !== 'blocked') d.db.setStatus(task.id, 'blocked')
    d.db.setTaskState(task.id, { attention: 'blocked', blocker })
    if (!repeated) {
      const exit = run.exit_code === null ? '' : ` (exit ${run.exit_code})`
      const shortEvidence = evidence.length > 100 ? `…${evidence.slice(-99)}` : evidence
      d.notify?.('blocked', `Environment blocked: ${task.title}`,
        `${col.name}: ${blocker.check_name} failed${exit}. ${shortEvidence} Suggested: ${blocker.suggested_action}`)
    }
    return blocker
  }

  /** Stop/quit during checkout or preflight: a blocked Resume returns to its paused state without a new notification. */
  function cancelPreflight(taskId: number, a: PreflightActive) {
    if (!a.updateStatus) return
    if (a.previousBlocker) {
      d.db.setStatus(taskId, 'blocked')
      d.db.setTaskState(taskId, { attention: 'blocked', blocker: a.previousBlocker })
    } else {
      d.db.setStatus(taskId, 'failed')
    }
  }

  let closing = false // app quitting: start nothing new; queued tasks stay queued for the next launch
  let paused = 0 // boards being torn down: don't start queued work until they are gone (a count: deletes can overlap)

  function enter(taskId: number, resume: boolean, correction = false, origin: TicketChatTrigger = 'column_trigger') {
    kill(taskId, 'Card moved while running', false)
    const task = d.db.getTask(taskId)
    if (!resume) d.db.closeOpenRuns(taskId, 'Card moved before the question was answered')
    const col = d.db.getColumn(task.column_id)
    if (col?.is_done || col?.finish_on_enter) d.db.setTaskState(taskId, { failure_bounces: 0 })
    if (!resume && (col?.trigger || columnScript(col))) d.db.waitForGuidance(taskId)
    if (col && (col.trigger || columnScript(col) || (!col.is_done && needsCombinedCheckout(task)))) d.db.enqueue(taskId, resume, null, [], correction, origin)
    else if (['queued', 'running', 'waiting', 'blocked'].includes(task.status)) {
      if (task.status === 'blocked') d.db.setTaskState(taskId, { attention: null, blocker: null })
      d.db.setStatus(taskId, 'idle')
    }
    changed()
    if (col?.is_done && !col.trigger && !columnScript(col)) d.onFinishColumn?.(taskId) // entering Done finishes the card
    pump() // also advances/starts dependents this card may have just unblocked
  }

  /** A blocker in Done may still fail to finish; the finisher pumps again once it's settled. */
  const blockerFinishing = (taskId: number) => d.db.getTask(taskId).blocked_by.some((id) => d.isFinishing?.(id))

  let advancing = false
  /**
   * Move auto-start tasks whose blockers have all resolved (session succeeded, or in a done column) from their
   * parked column to the next ⚡ column, which starts them. Checked on every queue pump, so it also catches
   * blockers that resolved earlier (e.g. before a restart).
   */
  function advanceReady() {
    if (advancing) return
    advancing = true
    try {
      for (const id of d.db.readyToAdvance()) {
        const t = d.db.getTask(id)
        if (blockerFinishing(id)) continue
        const col = d.db.getColumn(t.column_id)!
        // A card parked in shared Backlog starts at its own workflow's entry, never at another lane's first stage.
        const entry = col.shared_role === 'backlog' && t.workflow_id != null ? d.db.workflowEntryColumn(t.workflow_id) : undefined
        const next = entry && (entry.trigger || columnScript(entry)) ? entry : d.db.nextTriggerColumn(t.board_id, col.position, t.workflow_id)
        d.db.setTaskState(id, { auto_start: 0 }) // once; dragging it back later leaves it alone
        if (!next) continue
        d.db.moveTask(id, next.id, Number.MAX_SAFE_INTEGER)
        enter(id, false)
      }
    } finally {
      advancing = false
    }
  }

  /** Live child processes across all tasks (a fan-out consumes one slot per runner). */
  function slotsUsed() {
    let n = 0
    for (const a of active.values()) {
      if (a.kind === 'fanout') n += a.children.filter((c) => c.live).length
      else n++
    }
    return n
  }

  /** Slots this queue entry needs before it can start; a resumed fan-out question needs only its one runner. */
  function neededSlots(q: Queued) {
    const task = d.db.getTask(q.taskId)
    const col = d.db.getColumn(task.column_id)
    if (!col?.trigger || needsCombinedCheckout(task)) return 1
    if (q.resume && d.db.pendingRun(q.taskId)?.fanout_group_id) return 1
    return Math.max(1, runnerConfigs(col.trigger).length)
  }

  function pump() {
    if (closing || paused) return
    for (const g of d.db.releaseFailedGuidance()) {
      d.notify?.('failed', `Continuing without: ${g.title}`, `${g.waiting} card${g.waiting === 1 ? '' : 's'} waiting for it will run without this guidance.`)
    }
    advanceReady()
    const max = Math.max(1, d.db.getSettings().maxConcurrency)
    // A group is admitted atomically: if all of its child slots don't fit, it stays queued as a whole.
    for (;;) {
      const q = d.db.queued().find((x) => !active.has(x.taskId) && !d.db.isBlocked(x.taskId) && !blockerFinishing(x.taskId)
        && slotsUsed() + neededSlots(x) <= max)
      if (!q) break
      d.db.setStatus(q.taskId, 'running') // off the queue now, even if start() throws early
      start(q).catch((e) => console.error('session start failed', e))
    }
  }

  /** Where `{{card.files}}` points: the card's own folder, created only for prompts that use it, deleted with the card. */
  function cardFilesDir(taskId: number, prompts: string[]): string {
    const dir = d.attachments?.dirForTask(taskId)
    if (!dir || !prompts.some((p) => /{{\s*card\.files\s*}}/.test(p))) return ''
    mkdirSync(dir, { recursive: true })
    return dir
  }

  /** The card has Build or Script results of its own, so a PR review has something to judge without a PR. */
  const hasRecordedWork = (taskId: number) => d.db.listTaskVerificationEvidence(taskId).length > 0
    || d.db.listRuns(taskId).some((run) => run.build_role === 'build' && run.ended_at)

  const lacksPr = (task: Task) => prReferences(task).length === 0 && !hasRecordedWork(task.id)

  /** A PR review without a PR asks for it before any reviewer starts; the answer is added to the card. */
  function askForPr(task: Task, col: Column) {
    const trigger = col.trigger!
    const runId = d.db.createRun({ task_id: task.id, column_id: col.id, harness: trigger.harness, model: trigger.model })
    d.db.setRunQuestion(runId, ASK_FOR_PR)
    d.db.setStatus(task.id, 'waiting')
    d.db.setTaskState(task.id, { attention: 'question' })
    d.notify?.('question', `Question: ${task.title}`, ASK_FOR_PR)
    changed()
  }

  async function start(q: Queued) {
    const asked = q.resume ? d.db.pendingRun(q.taskId) : undefined
    if (asked?.question === ASK_FOR_PR) {
      const task = d.db.getTask(q.taskId)
      if (q.message && lacksPr(task)) d.db.updateTask(task.id, { description: `${task.description}\n\nPR: ${q.message.trim()}`.trim() })
      if (q.message) d.db.appendEvent(asked.id, { kind: 'user', text: q.message })
      d.db.setRunQuestion(asked.id, null)
      d.db.finishRun(asked.id, true, ASK_FOR_PR)
      q = { taskId: q.taskId, resume: false, message: undefined }
    }
    // Verification columns run deterministic checks, never an agent session.
    const initial = d.db.getTask(q.taskId)
    const initialCol = d.db.getColumn(initial.column_id)
    if (needsCombinedCheckout(initial)) return startSingle(q)
    if (initialCol?.trigger && initialCol.review_role === 'pr-review' && q.message === undefined && !q.resume && lacksPr(initial)) return askForPr(initial, initialCol)
    if (initialCol && columnScript(initialCol)) return startScriptColumn(initial, initialCol)
    const fresh = q.message !== undefined && !q.resume
    const pending = q.resume ? d.db.pendingRun(q.taskId) : undefined
    if (!fresh && initialCol?.trigger && (isFanout(initialCol.trigger) || pending?.fanout_group_id)) {
      return startFanout(q)
    }
    return startSingle(q)
  }

  /** The bare title slug, or <slug>-<board number> once; both taken is a user-visible block, not another suffix. */
  async function pickBranch(repo: string, task: { title: string; number: number }): Promise<string> {
    const base = slug(task.title)
    if (!(await d.git.branchTaken(repo, base))) return base
    const numbered = `${base}-${task.number}`
    if (!(await d.git.branchTaken(repo, numbered))) return numbered
    throw new Error(
      `Cannot start this card: the branches "${base}" and "${numbered}" already exist. ` +
      `Rename the branch or delete the colliding one, then Run again.`
    )
  }

  /** The branch and board-local folder for a first session; later sessions reuse the recorded path. */
  async function prepareNames(task: Task, board: Board): Promise<{ branch: string; worktree: string }> {
    const branch = task.branch ?? await pickBranch(board.repo_path, task)
    const folder = String(task.number)
    let worktree = task.worktree_path ?? join(d.worktreeRoot, String(board.id), folder)
    for (let n = 2; !task.worktree_path && existsSync(worktree); n++) worktree = join(d.worktreeRoot, String(board.id), `${folder}-${n}`)
    return { branch, worktree }
  }

  async function startSingle({ taskId, resume, message, attachmentIds = [], correction = false, trigger: origin }: Queued) {
    let a: AgentActive | undefined // set once the session's run exists
    let blockerDir: string | undefined
    let resumeTurnCompleted = false
    const record = (event: SessionEvent) => {
      if (!a || a.detached) return
      if (event.kind === 'turn_end' && event.ok) resumeTurnCompleted = true
      if (d.db.appendEvent(a.runId, event)) d.push({ type: 'session', runId: a.runId, taskId, event })
    }

    try {
      const task = d.db.getTask(taskId)
      const col = stageOf(task.column_id)
      const combining = needsCombinedCheckout(task)
      const isPrSession = task.pr_number != null
      // The user's own message (an answer, a follow-up, or a new session's instruction) runs in any column.
      const fromUser = message !== undefined
      const fresh = fromUser && !resume // "New session": the message is the instruction, nothing is resumed
      if (!col || (!col.trigger && !isPrSession && !fromUser && !combining)) { // trigger removed while queued
        d.db.setStatus(taskId, 'idle')
        return changed()
      }
      // An automatic Review -> Build bounce resumes the original builder. The failed reviewer is the newest run;
      // capture it before creating the correction's run row so its summary can be part of the first turn.
      const correctionStart = !combining && correction && !resume && !fromUser && col.trigger?.permission === 'full'
      const priorRuns = correctionStart ? d.db.listRuns(taskId) : []
      const [failedReview, ...olderRuns] = priorRuns
      const builder = olderRuns.find((run) => run.column_id === col.id && run.ended_at && run.fanout_group_id === null)
      const reviewSummary = failedReview?.fanout_group_id
        ? d.db.getFanoutGroup(failedReview.fanout_group_id)?.combined_summary
        : failedReview?.summary
      let resumingCorrection = false
      let correctionReason = ''
      let handoff = ''
      // A new column gets a new session. Answers, "Run again", and PR follow-ups continue the last session.
      const last = resume ? (d.db.lastRun(taskId, col.id) ?? (isPrSession || fromUser ? d.db.listRuns(taskId)[0] : undefined)) : undefined
      // The card's harness/model wins. A model carries over from the column or last run only if the harness matches.
      const harnessId = task.harness || col.trigger?.harness || last?.harness ||
        (d.harnesses.find((h) => d.resolveBin(h.id)) ?? d.harnesses[0])?.id || ''
      const trigger = col.trigger && !fresh && !combining
        ? { ...col.trigger, harness: harnessId, model: task.model ?? (harnessId === col.trigger.harness ? col.trigger.model : '') }
        : { harness: harnessId, model: task.model ?? (harnessId === last?.harness ? last.model : harnessId === col.trigger?.harness ? col.trigger.model : ''), permission: 'full' as const, prompt: task.description, onSuccess: null, onFailure: null }
      // Effort follows the model rules, but is read here and never from `trigger` (the spread above carries the column's).
      const wantedEffort = col.trigger && !fresh && !combining
        ? effectiveEffort(task, col.trigger, harnessId)
        : task.effort || (harnessId === last?.harness ? last.effort ?? '' : harnessId === col.trigger?.harness ? col.trigger.effort ?? '' : '')
      const knownHarness = d.harnesses.find((h) => h.id === harnessId)
      const effort = knownHarness ? supportedEffort(knownHarness, wantedEffort) : ''
      const { board } = d.db.getBoard(task.board_id)
      const settings = d.db.getSettings()

      const prepareCorrection = async (worktree: string) => {
        if (!correctionStart) return
        // Check before blocker merges or preflight can move HEAD.
        correctionReason = await checkCorrectionCompatibility(task, builder, worktree, trigger.harness, trigger.model)
        resumingCorrection = !correctionReason
        const [log, stat] = await Promise.all([
          d.git.logOneline(worktree, board.base_branch).catch(() => ''),
          d.git.diffStat(worktree, board.base_branch).catch(() => '')
        ])
        handoff = renderHandoff(builder?.summary ?? '', log, stat)
      }

      // A write-enabled agent step must not spend tokens in a broken environment. Prepare the same checkout and
      // blocker merges a session would use, run only the environment gates, and create no run/session until they pass.
      const needsPreflight = trigger.permission === 'full' && !(combining && last?.session_id) && preflightScripts(scriptsOf(board)).length > 0
      const previousBlocker = task.blocker
      let preflight: PreflightActive | undefined
      let prepared: { branch: string; worktree: string; notes: string[]; conflicted: boolean; events: SessionEvent[] } | undefined
      if (needsPreflight) {
        preflight = {
          kind: 'preflight', columnId: col.id, route: Boolean(col.trigger), updateStatus: true, detached: false,
          cancelled: false, reason: null, previousBlocker
        }
        active.set(taskId, preflight) // holds a concurrency slot and is cancellable before any run exists
        changed()
        let branch: string
        let worktree: string
        try {
          ;({ branch, worktree } = await prepareNames(task, board))
        } catch (e) {
          preflight.route = false // a collision is not a step failure: don't bounce the card to onFailure
          throw e
        }
        await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
        d.db.setTaskState(taskId, { branch, worktree_path: worktree })
        await prepareCorrection(worktree)
        const events: SessionEvent[] = []
        const { notes, conflicted } = await mergeBlockers(task.uses_epic_context ? [] : task.blocked_by, worktree, true, (event) => events.push(event))
        if (preflight.cancelled) {
          active.delete(taskId)
          releaseIdle(taskId)
          if (!preflight.detached) cancelPreflight(taskId, preflight)
          changed()
          pump()
          return
        }
        const preflightRuns = await runPreflight(taskId, board)
        if (preflight.cancelled) {
          active.delete(taskId)
          releaseIdle(taskId)
          if (!preflight.detached) cancelPreflight(taskId, preflight)
          changed()
          pump()
          return
        }
        const current = d.db.getTask(taskId)
        if (current.column_id !== col.id || current.status !== 'running') { // moved while checking
          active.delete(taskId)
          releaseIdle(taskId)
          return changed()
        }
        const failed = preflightRuns.find((run) => run.outcome !== 'passed')
        if (failed) {
          active.delete(taskId)
          releaseIdle(taskId)
          if (failed.outcome === 'environment_blocked') {
            recordBlocker(task, col, board, preflightRuns)
          } else {
            if (previousBlocker) d.db.setTaskState(taskId, { blocker: null })
            d.db.setStatus(taskId, 'failed')
            d.db.setTaskState(taskId, { attention: 'failed' })
            d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: a preflight check failed.`)
          }
          changed()
          pump()
          return
        }
        active.delete(taskId) // the agent run below takes over the slot
        if (previousBlocker) d.db.setTaskState(taskId, { blocker: null }) // fresh preflight passed
        preflight = undefined
        prepared = { branch, worktree, notes, conflicted, events }
      } else if (previousBlocker) {
        // There is nothing to gate now (e.g. the board's preflights were removed): the fresh preflight passes.
        d.db.setTaskState(taskId, { blocker: null })
      }

      const reuse = last?.session_id && last.harness === trigger.harness ? last : undefined
      if (last && !reuse && last.ended_at === null) d.db.finishRun(last.id, false, 'Continued in a new session')
      const runId = reuse ? reuse.id : d.db.createRun({ task_id: taskId, column_id: col.id, harness: trigger.harness, model: trigger.model, effort, build_role: isBuildWork(col, trigger.permission) ? 'build' : null })
      // A new session the user started stays in its column; everything else routes like the column says.
      a = { kind: 'agent', stop: null, forceStop: null, runId, columnId: col.id, killReason: null, route: !combining && (Boolean(col.trigger) || fresh), updateStatus: true, move: !combining && Boolean(col.trigger) && !fresh, detached: false }
      active.set(taskId, a)
      if (reuse) { d.db.reopenRun(runId); d.db.setRunQuestion(runId, null); d.db.setRunEffort(runId, effort) }
      // New work isn't finished yet; auto-start has done its job once a session runs. The card's diff baseline
      // (`merge_base`) is deliberately kept: it is the immutable point its own changes are measured from.
      d.db.setTaskState(taskId, { finished_at: null, finish_error: null, auto_start: 0 })
      changed()

      const harness = d.harnesses.find((h) => h.id === trigger.harness)
      if (!harness) throw new Error(`Unknown harness "${trigger.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)

      // First session: the title's bare slug, or once as <slug>-<board number> if that branch is taken. If both are
      // taken, stop and tell the user: a third invented name would hide the collision. Later sessions reuse the branch.
      let branch: string
      let worktree: string
      let notes: string[]
      let conflicted: boolean
      if (prepared) {
        branch = prepared.branch
        worktree = prepared.worktree
        notes = prepared.notes
        conflicted = prepared.conflicted
        for (const event of prepared.events) record(event) // merge notes happened before the run existed
      } else {
        try {
          ;({ branch, worktree } = await prepareNames(task, board))
        } catch (e) {
          a.route = false // a collision is not a step failure: don't bounce the card to onFailure
          a.move = false
          throw e
        }
        await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
        d.db.setTaskState(taskId, { branch, worktree_path: worktree })
        await prepareCorrection(worktree)
        const merged = await mergeBlockers(task.uses_epic_context ? [] : task.blocked_by, worktree, trigger.permission === 'full', record)
        notes = merged.notes
        conflicted = merged.conflicted
      }
      if (resumingCorrection && builder?.session_id) d.db.setRunSession(runId, builder.session_id)
      if (a.killReason) throw new Error(a.killReason)
      // The card's immutable diff baseline: the worktree as prepared (base plus cleanly merged blocker context). It is
      // recorded once and kept, so the card's own changes accumulate across sessions while inherited blocker work
      // stays out. A baseline that no longer exists / no longer contains this worktree is replaced with the current
      // worktree state, never compared against a moving merge-base (which could expose unrelated changes).
      const combination = combining ? await prepareCombinedCheckout(task, board, worktree, record) : null
      if (a.killReason) throw new Error(a.killReason)
      const baseline = combining ? null : await ensureBaseline(taskId, board.repo_path, worktree, conflicted)
      const reviewBase = task.epic_base_sha ?? baseline

      const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
      const artifacts = d.db.listArtifacts(taskId)
      const reviewSnapshot = !combining && isReviewStage(col) ? await collectReviewSnapshot(taskId, task, col, worktree, board, reviewBase) : null
      const reviewEvidence = reviewSnapshot?.text ?? ''
      const taskAtts = d.attachments?.resolveTask(taskId) ?? []
      const epicAtts = task.epic_id ? (d.attachments?.resolveEpic(task.epic_id) ?? []) : []
      const msgAtts = attachmentIds.length ? (d.attachments?.resolveByIds(attachmentIds) ?? []) : []
      const contextAtts = dedupeAttachments(epicAtts, taskAtts)
      const epicContext = epicContextFor(task, [trigger.prompt])
      // For a resumed session, only task/epic attachments not yet sent in this run's transcript are new.
      const sentInReuse = reuse ? new Set(d.db.sentAttachmentIds(reuse.id)) : null
      const newContextAtts = sentInReuse ? contextAtts.filter((a) => !sentInReuse.has(a.id)) : contextAtts
      const taskAttSection = formatAttachmentsSection('Attached files for this task', taskAtts)
      const epicAttSection = formatAttachmentsSection('Attached files for this epic', epicAtts)
      const filesDir = cardFilesDir(taskId, [trigger.prompt])
      // The epic's documents go to disk, inside a folder the agent can read; the prompt lists them, never pastes them.
      const epicDocsSection = task.epic_id && d.attachments ? formatEpicDocsSection(d.attachments.writeEpicDocs(task.epic_id, epicDocuments(task.epic_id))) : ''
      const attachmentDirs = d.attachments?.readDirs(taskId, task.epic_id) ?? []
      const renderPrompt = async () => {
        const template = reviewPrompt(col, trigger.prompt)
        const usesDiff = /{{\s*diff\s*}}/.test(template)
        const diff = reviewSnapshot?.diff ?? (usesDiff || (!combining && task.epic_base_sha)
          ? await d.git.diff(worktree, board.base_branch, reviewBase ? { from: reviewBase } : undefined)
          : '')
        let prompt = render(template, {
          'task.title': task.title,
          'task.description': task.description,
          'task.attachments': taskAttSection,
          'epic.title': epic?.title ?? '',
          'epic.description': epic?.description ?? '',
          'epic.attachments': epicAttSection,
          'epic.artifacts': epicDocsSection,
          'prev.summary': d.db.lastSummary(taskId),
          'review.evidence': reviewEvidence ? `## Runtime review evidence\n\n${reviewEvidence}` : '',
          // Latest non-passing scripts for this card only; empty once they pass or when there is no evidence.
          'script.output': formatScriptOutput({
            checks: scriptsOf(board),
            evidence: d.db.listTaskVerificationEvidence(taskId)
          }),
          // Exact compatibility alias for custom prompts written before scripts were generalized.
          'verification.output': formatScriptOutput({
            checks: scriptsOf(board),
            evidence: d.db.listTaskVerificationEvidence(taskId)
          }),
          'column.name': col.name,
          'board.name': board.name,
          branch,
          base: board.base_branch,
          worktree,
          'card.files': filesDir,
          diff,
          artifacts: artifacts.map((x) => `### ${x.name}\n\n${x.content}`).join('\n\n'),
          ...Object.fromEntries(artifacts.map((x) => [`artifact.${x.name}`, x.content]))
        })
        if (taskAttSection && !trigger.prompt.includes('{{task.attachments}}')) prompt += `\n\n${taskAttSection}`
        if (epicAttSection && !trigger.prompt.includes('{{epic.attachments}}')) prompt += `\n\n${epicAttSection}`
        if (epicDocsSection && !trigger.prompt.includes('{{epic.artifacts}}')) prompt += `\n\n${epicDocsSection}`
        const combinedPatch = task.epic_base_sha && !combining && !reviewSnapshot && !usesDiff ? `## Combined epic changes\n\n${diff}` : ''
        return [prompt, epicContext, scopeCheck(col, task), combinedPatch].filter(Boolean).join('\n\n')
      }
      const singleReview = !combining && Boolean(col.trigger && (col.trigger.runners?.length ?? 1) <= 1 && isReviewStage(col))
      const rules = (notes.length ? `\n\n${notes.join('\n')}` : '') + protocol({ questions: true, inconclusive: singleReview, prReview: isPrReport(col) })
      // A resumed session already knows the rules; a fresh one (nothing to resume) needs them with the answer.
      // PR sessions always get a concise draft/approval rules reminder so the gate stays active.
      const prompt = correctionStart ? '' : await renderPrompt()
      const buildFreshBuilderTurn = async () => `${await renderPrompt()}${rules}\n\n${handoff}`
      const context = formatUserTurn([`Task: ${task.title}\n\n${task.description}`, epicContext].filter(Boolean).join('\n\n'), contextAtts)
      const newContextSection = reuse ? formatAttachmentsSection('Newly attached files', newContextAtts) : ''
      const rawUserTurnText = message !== undefined ? formatUserTurn(message, msgAtts) : ''
      const userTurnText = newContextSection
        ? (rawUserTurnText ? `${rawUserTurnText}\n\n${newContextSection}` : newContextSection)
        : rawUserTurnText
      let firstTurn: string
      if (resumingCorrection) {
        // The builder already knows the task and its instructions: send only the new findings and what changed.
        const review = artifacts.find((x) => x.name === 'review.md')
        const plan = artifacts.find((x) => x.name === 'plan.md')
        // SQLite timestamps have second precision: an equal `updated_at` is the builder's own plan unless the
        // artifact was written by a later run.
        const planIsNewer = plan && (!builder!.ended_at || plan.updated_at > builder!.ended_at ||
          (plan.updated_at === builder!.ended_at && plan.run_id > builder!.id))
        const findings: string[] = []
        if (review?.content.trim()) findings.push(`### review.md\n\n${review.content.trim()}`)
        if (reviewSummary) findings.push(`### Failed review summary\n\n${reviewSummary}`)
        const sections = [
          context,
          findings.length ? `Latest review findings:\n\n${findings.join('\n\n')}` : 'Latest review findings:\n\nNo findings were recorded.',
          ...(planIsNewer ? [`Plan (updated since the previous build):\n\n${plan!.content}`] : []),
          ...(notes.length ? [`Notes:\n\n${notes.join('\n')}`] : []),
          'Fix the findings listed above. Commit your changes with a clear message, then summarize what you changed.'
        ]
        firstTurn = sections.join('\n\n')
      } else if (correctionStart) {
        firstTurn = await buildFreshBuilderTurn()
      } else {
        firstTurn = fresh
          ? `${context}\n\nInstruction from the user:\n${userTurnText}${isPrSession ? `\n\n${PR_RULES_REMINDER}` : ''}${rules}`
          : message !== undefined
            ? (isPrSession
              ? (reuse ? `${userTurnText}\n\n${PR_RULES_REMINDER}` : `${prompt}\n\n${PR_RULES_REMINDER}${rules}\n\nFollow-up from user:\n${userTurnText}`)
              : reuse ? userTurnText
                : last?.question ? `${prompt}\n\nYou asked the user: ${last.question}\nTheir answer: ${userTurnText}${rules}`
                  : `${prompt}\n\nMessage from the user:\n${userTurnText}${rules}`)
            : (reuse ? `Run this step again on the current state of the worktree.\n\n${prompt}` : prompt + rules)
      }
      if (combination) firstTurn += `\n\n${combination.instructions}`
      const dependent = d.db.getTask(taskId)
      blockerDir = createBlockerSnapshot(dependent)
      const blockerReferences = blockerDir ? renderBlockerReferences(d.db, dependent, blockerDir) : ''
      const addDirs = [...new Set([...attachmentDirs, ...(reviewSnapshot?.dirs ?? []), ...(blockerDir ? [blockerDir] : [])])]
      if (blockerReferences) firstTurn += `\n\n${blockerReferences}`
      if (reviewEvidence && !firstTurn.includes(reviewEvidence)) firstTurn += `\n\n## Runtime review evidence\n\n${reviewEvidence}`
      const firstTurnAttachments: HarnessAttachment[] =
        reuse ? dedupeAttachments(newContextAtts, msgAtts) : dedupeAttachments(contextAtts, msgAtts)

      const originTrigger: TicketChatTrigger = origin ??
        (fresh ? 'new_session' : message !== undefined ? 'follow_up' : resume ? 'run_again' : 'column_trigger')
      const attribution = isPrSession
        ? buildPrReviewAttribution({
            boardId: task.board_id,
            taskId,
            prNumber: task.pr_number!,
            prUrl: task.pr_url
          })
        : buildTicketChatAttribution({
            boardId: task.board_id,
            taskId,
            epicId: task.epic_id,
            trigger: originTrigger
          })

      if (resumingCorrection) record({ kind: 'info', text: `Resumed builder session from run #${builder!.id}` })
      else if (correctionStart) record({ kind: 'info', text: `Started a fresh builder: ${correctionReason}` })
      record({ kind: 'info', text: `${reuse || resumingCorrection ? 'Resumed' : 'Started'} ${harness.name} session · ${modelLabel(trigger.model, effort)} · ${trigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })
      const session = startCardSession(d.browser, taskId, {
        harness, bin, cwd: worktree, model: trigger.model, permission: trigger.permission, effort: effort || undefined,
        resume: reuse?.session_id ?? (resumingCorrection ? builder!.session_id ?? undefined : undefined),
        addDirs,
        firstTurn,
        continuePrompt: singleReview ? `${CONTINUE_PROMPT} If you cannot reach a verdict because evidence is missing, end with [INCONCLUSIVE] followed by what evidence is missing and why it prevents a verdict.` : undefined,
        firstTurnAttachments,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        approve: d.approve?.bind(null, task.title),
        onEvent: record,
        onSessionId: (id) => { if (!a?.detached) d.db.setRunSession(runId, id) },
        onArtifact: (x) => {
          if (a?.detached) return
          d.db.saveArtifact({ task_id: taskId, run_id: runId, column_id: col.id, ...x })
          if (x.name === PR_COMMENTS_ARTIFACT) {
            const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
            if (parsed) d.db.setPrCommentDrafts(taskId, parsed)
          }
          changed()
        },
        usage: {
          attribution,
          runId,
          requestedModel: trigger.model,
          allocateAttempt: (sessionId) => d.db.allocateUsageAttempt(sessionId),
          onObservation: (observation) => { d.db.recordUsageObservation(observation) }
        }
      })
      a.stop = session.kill
      a.forceStop = session.forceKill
      if (a.killReason) session.kill(a.killReason) // killed while starting
      let result = await session.result
      if (combination && result.type === 'done' && !a.killReason && !a.detached) {
        const tip = await d.git.headSha(worktree)
        const includes = await Promise.all(combination.heads.map((sha) => d.git.isAncestor(worktree, sha, tip)))
        if (includes.some((included) => !included) || await d.git.isDirty(worktree)) {
          result = { type: 'failed', text: 'The combined checkout is incomplete. Finish merging the source commits and commit the resolution in this card before running it again.' }
        } else if (!a.killReason && !a.detached) {
          d.db.setTaskState(taskId, { merge_base: tip })
          a.combined = true
        }
      }

      // A correction resumes the builder's stored harness session. If that session is gone, the harness can fail
      // before completing a single turn. Finish that attempt quietly and try exactly one fresh builder instead.
      const missingSession = resumingCorrection && !resumeTurnCompleted && result.type === 'failed' && !a.killReason
      if (!missingSession) {
        await finish(taskId, a, result)
        return
      }
      const resumeError = result.text.trim() || 'the harness session is no longer available'
      const resumeSummary = `Could not resume builder session: ${resumeError}`
      let fallbackTurn: string
      try {
        fallbackTurn = await buildFreshBuilderTurn()
      } catch (e) {
        // Keep the original resume failure as the outcome; a prompt-building error must not create another run.
        record({ kind: 'info', text: e instanceof Error ? e.message : String(e) })
        await finish(taskId, a, result)
        return
      }
      // Stop/move/delete while the fallback prompt was prepared must win over the retry.
      const resumeActive = a
      const inColumn = () => {
        try { return d.db.getTask(taskId).column_id === resumeActive.columnId } catch { return false } // deleted
      }
      const identity = !resumeActive.killReason && inColumn() ? await checkoutIdentity(taskId) : null
      if (resumeActive.killReason || !inColumn()) {
        await finish(taskId, resumeActive, result)
        return
      }
      // The failed resume belongs to the same step: record it without routing the card or counting a bounce.
      d.db.finishRun(resumeActive.runId, false, resumeSummary, identity ?? undefined)
      // One fresh builder, never a resume, so it cannot trigger this fallback again. Its own failure routes normally.
      const freshRunId = d.db.createRun({ task_id: taskId, column_id: col.id, harness: trigger.harness, model: trigger.model, effort, build_role: isBuildWork(col, trigger.permission) ? 'build' : null })
      a = { kind: 'agent', detached: false, stop: null, forceStop: null, runId: freshRunId, columnId: col.id, killReason: null, route: Boolean(col.trigger), updateStatus: true, move: Boolean(col.trigger) }
      active.set(taskId, a)
      record({ kind: 'info', text: `${resumeSummary}. Started a fresh builder instead.` })
      record({ kind: 'info', text: `Started ${harness.name} session · ${modelLabel(trigger.model, effort)} · ${trigger.permission === 'read' ? 'read-only' : 'full-auto'} · ${worktree}` })
      const fallbackSession = startCardSession(d.browser, taskId, {
        harness, bin, cwd: worktree, model: trigger.model, permission: trigger.permission, effort: effort || undefined,
        firstTurn: blockerReferences ? `${fallbackTurn}\n\n${blockerReferences}` : fallbackTurn,
        addDirs,
        firstTurnAttachments,
        maxTurns: settings.maxTurns,
        idleTimeoutMin: settings.idleTimeoutMin,
        spawn: d.spawn,
        approve: d.approve?.bind(null, task.title),
        onEvent: record,
        onSessionId: (id) => { if (!a?.detached) d.db.setRunSession(freshRunId, id) },
        onArtifact: (x) => {
          if (a?.detached) return
          d.db.saveArtifact({ task_id: taskId, run_id: freshRunId, column_id: col.id, ...x })
          if (x.name === PR_COMMENTS_ARTIFACT) {
            const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
            if (parsed) d.db.setPrCommentDrafts(taskId, parsed)
          }
          changed()
        },
        usage: { attribution, runId: freshRunId, requestedModel: trigger.model,
          allocateAttempt: (sessionId) => d.db.allocateUsageAttempt(sessionId),
          onObservation: (observation) => { d.db.recordUsageObservation(observation) } }
      })
      a.stop = fallbackSession.kill
      a.forceStop = fallbackSession.forceKill
      if (a.killReason) fallbackSession.kill(a.killReason)
      await finish(taskId, a, await fallbackSession.result)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!a) { // failed before the session existed: don't leave the card 'running' with nothing behind it
        console.error('session start failed', e)
        const pending = active.get(taskId)
        if (pending?.kind === 'preflight') {
          active.delete(taskId)
          if (pending.cancelled) cancelPreflight(taskId, pending)
          else if (pending.previousBlocker) {
            d.db.setStatus(taskId, 'blocked')
            d.db.setTaskState(taskId, { attention: 'blocked', blocker: pending.previousBlocker })
          } else d.db.setStatus(taskId, 'failed')
          changed()
          pump()
          return
        }
        d.db.setStatus(taskId, 'failed')
        return changed()
      }
      record({ kind: 'info', text: msg })
      await finish(taskId, a, { type: 'failed', text: msg })
    } finally {
      removeBlockerSnapshot(blockerDir)
    }
  }


  const fanoutLabel = (index: number, harness: string, model: string, effort: string) =>
    `Runner ${index + 1} — ${harness} · ${modelLabel(model, effort)}`

  const recordFanout = (taskId: number, child: FanoutChild, event: SessionEvent) => {
    if (!child.runId) return
    d.db.appendEvent(child.runId, event)
    d.push({ type: 'session', runId: child.runId, taskId, event })
  }

  function abortFanoutStart(taskId: number, a: FanoutActive) {
    for (const child of a.children) {
      child.live = false
      child.terminal = true
      child.stop = null
      child.forceStop = null
    }
    d.db.closeOpenRuns(taskId, a.killReason ?? 'Stopped')
    maybeFinishCancelledFanout(taskId, a)
  }

  /**
   * Start a read-only fan-out: prepare the card's worktree once, render each runner's prompt against the same
   * context, launch all child sessions together, then route only from the group's fan-in.
   */
  async function startFanout({ taskId, resume, message }: Queued) {
    let a: FanoutActive | undefined
    let blockerDir: string | undefined
    try {
      const task = d.db.getTask(taskId)
      const col = stageOf(task.column_id)
      if (!col?.trigger) {
        d.db.setStatus(taskId, 'idle')
        return changed()
      }
      const trigger = validateTriggerShape(col.trigger)
      const configs = runnerConfigs(trigger)
      const pending = resume ? d.db.pendingRun(taskId) : undefined
      const pendingGroup = pending?.fanout_group_id ? d.db.getFanoutGroup(pending.fanout_group_id) : undefined
      const resuming = !!pendingGroup && pendingGroup.status === 'waiting'
        && pendingGroup.task_id === taskId && pendingGroup.column_id === col.id
      if (!resuming && configs.length <= 1) return startSingle({ taskId, resume, message })
      if (trigger.permission !== 'read' && configs.length > 1) {
        throw new Error('A full-auto column can only run one agent')
      }

      const groupRuns = resuming ? d.db.listFanoutRuns(pendingGroup!.id) : []
      const effective = resuming
        ? Array.from({ length: pendingGroup!.expected_count }, (_, i) => {
          const saved = groupRuns.find((r) => r.runner_index === i)
          return configs[i] ?? {
            harness: saved?.harness ?? trigger.harness, model: saved?.model ?? trigger.model,
            effort: saved?.effort ?? trigger.effort, prompt: trigger.prompt
          }
        })
        : configs
      const groupId = resuming
        ? pendingGroup!.id
        : d.db.createFanoutGroup({ task_id: taskId, column_id: col.id, expected_count: effective.length })
      const children: FanoutChild[] = effective.map((config, index) => {
        const harness = d.harnesses.find((h) => h.id === config.harness)
        // Each runner sends its own effort; a card's effort never applies here (matching models).
        const effort = harness ? supportedEffort(harness, config.effort) : ''
        return {
          index, config, effort, label: fanoutLabel(index, harness?.name ?? config.harness, config.model, effort),
          runId: 0, live: true, terminal: false, question: false, stop: null, forceStop: null, killReason: null
        }
      })
      a = {
        kind: 'fanout', columnId: col.id, route: true, updateStatus: true, detached: false, move: true,
        groupId, children, outcomes: new Map(), cancelled: false, killReason: null, context: null
      }
      active.set(taskId, a)
      d.db.setTaskState(taskId, { finished_at: null, finish_error: null, auto_start: 0, attention: null })
      changed()

      if (resuming) {
        d.db.setFanoutGroup(groupId, { status: 'running' })
        for (const child of children) {
          const run = groupRuns.find((r) => r.runner_index === child.index)
          if (!run) continue
          child.runId = run.id
          if (run.question) {
            child.question = true
            child.live = false
          } else if (run.ended_at !== null) {
            child.live = false
            child.terminal = true
            a!.outcomes.set(child.index, { type: run.outcome === 'inconclusive' ? 'inconclusive' : (run.outcome === 'failed' || run.outcome === 'done' ? run.outcome : run.ok ? 'done' : 'failed'), text: run.summary ?? '' })
          } else {
            child.live = false
          }
        }
      } else {
        for (const child of children) {
          child.runId = d.db.createRun({
            task_id: taskId, column_id: col.id, harness: child.config.harness, model: child.config.model, effort: child.effort,
            fanout_group_id: groupId, runner_index: child.index, runner_label: child.label
          })
        }
      }
      if (a!.cancelled) return abortFanoutStart(taskId, a!)

      const { board } = d.db.getBoard(task.board_id)
      const settings = d.db.getSettings()
      let branch: string
      let worktree: string
      try {
        ;({ branch, worktree } = await prepareNames(task, board))
      } catch (e) {
        a!.route = false // a collision is not a step failure: don't bounce the card to onFailure
        a!.move = false
        throw e
      }
      await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
      d.db.setTaskState(taskId, { branch, worktree_path: worktree })
      if (a!.cancelled) return abortFanoutStart(taskId, a!)

      const { notes, conflicted } = await mergeBlockers(task.uses_epic_context ? [] : task.blocked_by, worktree, false, (e) => {
        for (const child of a!.children) recordFanout(taskId, child, e)
      })
      if (a!.cancelled) return abortFanoutStart(taskId, a!)
      const baseline = await ensureBaseline(taskId, board.repo_path, worktree, conflicted)
      const reviewBase = task.epic_base_sha ?? baseline

      const epic = task.epic_id ? d.db.getEpic(task.epic_id) : undefined
      const artifacts = d.db.listArtifacts(taskId)
      const prevSummary = d.db.lastSummary(taskId)
      const reviewSnapshot = isReviewStage(col) ? await collectReviewSnapshot(taskId, d.db.getTask(taskId), col, worktree, board, reviewBase) : null
      const diff = reviewSnapshot?.diff ?? (task.epic_base_sha || effective.some((c) => /{{\s*diff\s*}}/.test(c.prompt))
        ? await d.git.diff(worktree, board.base_branch, reviewBase ? { from: reviewBase } : undefined)
        : '')
      if (a!.cancelled) return abortFanoutStart(taskId, a!)

      const dependent = d.db.getTask(taskId)
      blockerDir = createBlockerSnapshot(dependent)
      const blockerReferences = blockerDir ? renderBlockerReferences(d.db, dependent, blockerDir) : ''
      a!.context = {
        task: d.db.getTask(taskId), column: col, boardName: board.name, baseBranch: board.base_branch,
        worktree, branch, notes, epicTitle: epic?.title ?? '', epicDescription: epic?.description ?? '',
        epicContext: [epicContextFor(task, effective.map((c) => c.prompt)), scopeCheck(col, task)].filter(Boolean).join('\n\n'),
        epicAttachments: task.uses_epic_context && epic ? (d.attachments?.resolveEpic(epic.id) ?? []) : [],
        addDirs: [...(reviewSnapshot?.dirs ?? []), ...(task.uses_epic_context && epic ? d.attachments?.readDirs(task.id, epic.id) ?? [] : [])],
        filesDir: cardFilesDir(taskId, effective.map((c) => c.prompt)),
        artifacts: artifacts.map((x) => ({ name: x.name, content: x.content })),
        diff, prevSummary, blockerReferences, blockerDirs: blockerDir ? [blockerDir] : [],
        reviewEvidence: reviewSnapshot?.text ?? '',
        scriptOutput: formatScriptOutput({ checks: scriptsOf(board), evidence: d.db.listTaskVerificationEvidence(taskId) }),
        maxTurns: settings.maxTurns, idleTimeoutMin: settings.idleTimeoutMin
      }

      const toStart = resuming
        ? children.filter((child) => child.runId === pending!.id)
        : children
      if (!toStart.length) throw new Error('The paused runner session could not be found')
      await Promise.all(toStart.map((child) => launchFanoutChild(taskId, a!, child, resuming ? message : undefined)))
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (!a) {
        console.error('fan-out start failed', e)
        d.db.setStatus(taskId, 'failed')
        return changed()
      }
      if (a!.cancelled) return abortFanoutStart(taskId, a!)
      for (const child of a.children) {
        if (child.terminal) continue
        child.live = false
        child.terminal = true
        child.killReason = msg
        if (child.runId) {
          recordFanout(taskId, child, { kind: 'info', text: msg })
          if (d.db.getRun(child.runId)?.ended_at === null) d.db.finishRun(child.runId, false, msg)
        }
        a.outcomes.set(child.index, { type: 'failed', text: msg })
      }
      maybeFinishFanout(taskId, a)
    } finally {
      removeBlockerSnapshot(blockerDir)
    }
  }

  async function launchFanoutChild(taskId: number, a: FanoutActive, child: FanoutChild, answer?: string, refresh = false) {
    let ctx = a.context
    let blockerDir: string | undefined
    if (!ctx) return
    const run = child.runId ? d.db.getRun(child.runId) : undefined
    const reuse = run?.session_id && run.harness === child.config.harness ? run : undefined
    const asked = run?.question ?? null
    // An answer resumes the paused run; "Run again" also resumes it, just without an answer to send.
    const resuming = answer !== undefined || asked !== null
    if (resuming && run) {
      d.db.reopenRun(run.id)
      d.db.setRunQuestion(run.id, null)
    }
    child.live = true
    child.terminal = false
    child.question = false
    child.killReason = null
    a.outcomes.delete(child.index)

    try {
      if (refresh) {
        const task = d.db.getTask(taskId)
        const board = d.db.getBoard(task.board_id).board
        const review = isReviewStage(ctx.column)
          ? await collectReviewSnapshot(taskId, task, ctx.column, ctx.worktree, board, task.epic_base_sha ?? task.merge_base)
          : null
        if (a.cancelled) throw new Error(a.killReason ?? 'Review cancelled')
        blockerDir = createBlockerSnapshot(task)
        ctx = {
          ...ctx, task, addDirs: [...(ctx.addDirs ?? []), ...(review?.dirs ?? [])], diff: review?.diff ?? ctx.diff, reviewEvidence: review?.text ?? ctx.reviewEvidence,
          blockerReferences: blockerDir ? renderBlockerReferences(d.db, task, blockerDir) : '',
          blockerDirs: blockerDir ? [blockerDir] : []
        }
      }

      const harness = d.harnesses.find((h) => h.id === child.config.harness)
      if (!harness) throw new Error(`Unknown harness "${child.config.harness}"`)
      const bin = d.resolveBin(harness.id)
      if (!bin) throw new Error(`${harness.name} CLI (${harness.bin}) not found. Check Settings.`)
      // Effort applies when this process starts or resumes; a reused run records the level it continues with.
      d.db.setRunEffort(child.runId, child.effort)

      const basePrompt = render(reviewPrompt(ctx.column, child.config.prompt), {
        'task.title': ctx.task.title,
        'task.description': ctx.task.description,
        'epic.title': ctx.epicTitle,
        'epic.description': ctx.epicDescription,
        'prev.summary': ctx.prevSummary,
        'review.evidence': ctx.reviewEvidence ? `## Runtime review evidence\n\n${ctx.reviewEvidence}` : '',
        'script.output': ctx.scriptOutput,
        'verification.output': ctx.scriptOutput,
        'column.name': ctx.column.name,
        'board.name': ctx.boardName,
        branch: ctx.branch,
        base: ctx.baseBranch,
        worktree: ctx.worktree,
        'card.files': ctx.filesDir,
        diff: ctx.diff,
        artifacts: ctx.artifacts.map((x) => `### ${x.name}\n\n${x.content}`).join('\n\n'),
        ...Object.fromEntries(ctx.artifacts.map((x) => [`artifact.${x.name}`, x.content]))
      })
      const combinedPatch = ctx.task.epic_base_sha && !isReviewStage(ctx.column) && !/{{\s*diff\s*}}/.test(child.config.prompt) ? `## Combined epic changes\n\n${ctx.diff}` : ''
      const prompt = [basePrompt, ctx.epicContext, combinedPatch, formatAttachmentsSection('Attached files for this epic', ctx.epicAttachments)].filter(Boolean).join('\n\n')
      const reviewGroup = isReviewStage(ctx.column)
      const rules = (ctx.notes.length ? `\n\n${ctx.notes.join('\n')}` : '') + protocol({ questions: true, inconclusive: reviewGroup, prReview: isPrReport(ctx.column) })
      const firstTurn = answer !== undefined
        ? (reuse ? answer : `${prompt}\n\nYou asked the user: ${asked ?? ''}\nTheir answer: ${answer}${rules}`)
        : resuming && reuse
          ? `Run this step again on the current state of the worktree.\n\n${prompt}`
          : prompt + rules
      const withBlockerReferences = ctx.blockerReferences
        ? `${firstTurn}\n\n${ctx.blockerReferences}`
        : firstTurn
      const withEvidence = ctx.reviewEvidence && !withBlockerReferences.includes(ctx.reviewEvidence)
        ? `${withBlockerReferences}\n\n## Runtime review evidence\n\n${ctx.reviewEvidence}`
        : withBlockerReferences

      recordFanout(taskId, child, {
        kind: 'info',
        text: `${resuming ? 'Resumed' : 'Started'} ${harness.name} session · ${modelLabel(child.config.model, child.effort)} · read-only · ${ctx.worktree}`
      })
      const session = startCardSession(d.browser, taskId, {
        harness, bin, cwd: ctx.worktree, model: child.config.model, permission: 'read', effort: child.effort || undefined,
        resume: reuse?.session_id ?? undefined,
        addDirs: [...new Set([...(ctx.addDirs ?? []), ...ctx.blockerDirs])],
        firstTurnAttachments: ctx.epicAttachments,
        firstTurn: withEvidence,
        maxTurns: ctx.maxTurns,
        idleTimeoutMin: ctx.idleTimeoutMin,
        continuePrompt: reviewGroup ? `${CONTINUE_PROMPT} If you cannot reach a verdict because evidence is missing, end with [INCONCLUSIVE] followed by what evidence is missing and why it prevents a verdict.` : undefined,
        spawn: d.spawn,
        onEvent: (e) => recordFanout(taskId, child, e),
        onSessionId: (id) => d.db.setRunSession(child.runId, id),
        onArtifact: (x) => {
          d.db.saveArtifact({ task_id: taskId, run_id: child.runId, column_id: a.columnId, ...x })
          if (x.name === PR_COMMENTS_ARTIFACT) {
            const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
            if (parsed) d.db.setPrCommentDrafts(taskId, parsed)
          }
          changed()
        },
        usage: {
          attribution: ctx.task.pr_number != null
            ? buildPrReviewAttribution({ boardId: ctx.task.board_id, taskId, prNumber: ctx.task.pr_number, prUrl: ctx.task.pr_url })
            : buildTicketChatAttribution({ boardId: ctx.task.board_id, taskId, epicId: ctx.task.epic_id, trigger: answer !== undefined ? 'answer' : resuming ? 'run_again' : 'column_trigger' }),
          runId: child.runId, requestedModel: child.config.model,
          allocateAttempt: (sessionId) => d.db.allocateUsageAttempt(sessionId),
          onObservation: (observation) => { d.db.recordUsageObservation(observation) }
        }
      })
      child.stop = session.kill
      child.forceStop = session.forceKill
      if (a.killReason) session.kill(a.killReason)
      finishFanoutChild(taskId, a, child, await session.result)
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      recordFanout(taskId, child, { kind: 'info', text: msg })
      finishFanoutChild(taskId, a, child, { type: 'failed', text: msg })
    } finally {
      removeBlockerSnapshot(blockerDir)
    }
  }

  function finishFanoutChild(taskId: number, a: FanoutActive, child: FanoutChild, o: Marker) {
    child.live = false
    child.stop = null
    child.forceStop = null
    if (a.cancelled) {
      if (!child.terminal) {
        child.terminal = true
        const run = d.db.getRun(child.runId)
        if (run?.ended_at === null) d.db.finishRun(child.runId, false, a.killReason ?? child.killReason ?? 'Stopped')
        d.db.setRunQuestion(child.runId, null)
      }
      maybeFinishCancelledFanout(taskId, a)
      return
    }
    if (o.type === 'question') {
      child.question = true
      child.terminal = false
      a.outcomes.delete(child.index)
      d.db.setRunQuestion(child.runId, o.text)
      d.db.setFanoutGroup(a.groupId, { status: 'waiting' })
      const task = d.db.getTask(taskId)
      if (a.updateStatus) {
        if (task.status === 'running' || task.status === 'queued') d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
      }
      d.notify?.('question', `Question: ${task.title}`, `${child.label}: ${o.text}`)
      changed()
      pump()
      return
    }
    child.question = false
    child.terminal = true
    const ok = o.type === 'done'
    d.db.setRunQuestion(child.runId, null) // a retried question must not leave a stale prompt behind
    d.db.finishRun(child.runId, ok, o.text, undefined, o.type === 'inconclusive' ? 'inconclusive' : undefined)
    if (o.type === 'inconclusive') {
      const event = { kind: 'info' as const, text: `Inconclusive: ${o.text}` }
      if (d.db.appendEvent(child.runId, event)) d.push({ type: 'session', runId: child.runId, taskId, event })
    }
    a.outcomes.set(child.index, o)
    maybeFinishFanout(taskId, a)
  }

  function maybeFinishFanout(taskId: number, a: FanoutActive) {
    if (a.cancelled) return maybeFinishCancelledFanout(taskId, a)
    // A question is a pause, not a terminal result: wait for every live sibling, then pause again for the
    // oldest unanswered runner instead of routing.
    const waiting = a.children.some((c) => c.question)
    if (a.children.some((c) => !c.terminal && !c.question)) return
    if (waiting) {
      d.db.setFanoutGroup(a.groupId, { status: 'waiting' })
      if (a.updateStatus) {
        const task = d.db.getTask(taskId)
        const wasRunning = task.status === 'running' || task.status === 'queued'
        if (wasRunning) d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
        if (wasRunning) {
          const asking = a.children.find((c) => c.question)
          if (asking) {
            const question = d.db.getRun(asking.runId)?.question ?? ''
            d.notify?.('question', `Question: ${task.title}`, `${asking.label}: ${question}`)
          }
        }
      }
      changed()
      return
    }

    const failed = a.children.some((c) => a.outcomes.get(c.index)?.type === 'failed')
    // One reviewer's gap doesn't hold up a PR review the others finished: the summary carries it to the next step.
    const partial = d.db.getColumn(a.columnId)?.review_role === 'pr-review' && a.children.some((c) => a.outcomes.get(c.index)?.type === 'done')
    const inconclusive = !failed && !partial && a.children.some((c) => a.outcomes.get(c.index)?.type === 'inconclusive')
    const summary = a.children.map((c) => {
      const o = a.outcomes.get(c.index)
      return `## ${c.label}${o?.type === 'inconclusive' ? ' — Inconclusive' : ''}\n${o?.text || (o?.type === 'failed' ? 'Agent reported failure' : o?.type === 'inconclusive' ? 'Evidence missing; no verdict' : 'Done')}`
    }).join('\n\n')
    const claimed = d.db.finalizeFanoutGroup(a.groupId, {
      status: failed || inconclusive ? 'failed' : 'succeeded',
      outcome: failed ? 'failed' : inconclusive ? 'inconclusive' : 'done',
      combined_summary: summary
    })
    if (!claimed) {
      if (active.get(taskId) === a) active.delete(taskId)
      changed()
      pump()
      return
    }
    routeFanout(taskId, a, failed ? 'failed' : inconclusive ? 'inconclusive' : 'done', summary)
  }

  function maybeFinishCancelledFanout(taskId: number, a: FanoutActive) {
    if (!a.children.every((c) => c.terminal)) return
    if (active.get(taskId) === a) active.delete(taskId)
    changed()
    pump()
  }

  function routeFanout(taskId: number, a: FanoutActive, outcome: 'done' | 'failed' | 'inconclusive', summary: string) {
    if (active.get(taskId) === a) active.delete(taskId)
    try {
      if (!a.updateStatus) return
      const task = d.db.getTask(taskId)
      const ok = outcome === 'done'
      d.db.setStatus(taskId, ok ? 'succeeded' : 'failed')
      const trigger = a.route ? d.db.getColumn(a.columnId)?.trigger : undefined
      const next = outcome === 'inconclusive' ? undefined : ok ? trigger?.onSuccess : trigger?.onFailure
      const nextCol = next && a.move && task.column_id === a.columnId ? d.db.getColumn(next) : undefined
      let to = nextCol?.board_id === task.board_id ? nextCol : undefined
      if (!ok && to) {
        const { maxFailureBounces } = d.db.getSettings()
        if (task.failure_bounces < maxFailureBounces) {
          d.db.setTaskState(taskId, { failure_bounces: task.failure_bounces + 1 })
        } else {
          to = undefined
          const limitMsg = `Stopped: reached failure-bounce limit (${maxFailureBounces}).`
          const runs = d.db.listFanoutRuns(a.groupId)
          const lastRun = runs[runs.length - 1]
          if (lastRun) {
            const event = { kind: 'info' as const, text: limitMsg }
            d.db.appendEvent(lastRun.id, event)
            d.push({ type: 'session', runId: lastRun.id, taskId, event })
          }
          summary = summary ? `${summary}\n${limitMsg}` : limitMsg
          d.db.setFanoutGroup(a.groupId, { combined_summary: summary })
        }
      }
      if (outcome === 'inconclusive') {
        d.db.setTaskState(taskId, { attention: 'failed' })
        d.notify?.('failed', `Failed: ${task.title}`, `${d.db.getColumn(a.columnId)?.name ?? ''}: Inconclusive review\n${summary}`)
      }
      if (ok && (!to || (!to.trigger && !columnScript(to)) || to.is_done || to.finish_on_enter)) {
        d.db.setTaskState(taskId, { failure_bounces: 0 })
      }
      if (to) {
        d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
        enter(taskId, false, !ok && to.trigger?.permission === 'full' && Boolean(d.db.lastRun(taskId, to.id)))
      }
      if (outcome !== 'inconclusive' && !to?.trigger && !columnScript(to) && !to?.is_done) {
        d.db.setTaskState(taskId, { attention: ok ? 'done' : 'failed' })
        d.notify?.(ok ? 'done' : 'failed', `${ok ? 'Done' : 'Failed'}: ${task.title}`,
          `${d.db.getColumn(a.columnId)?.name ?? ''}: ${summary}`)
      }
    } catch (e) {
      console.error('fan-out finish failed', e)
    } finally {
      changed()
      pump()
    }
  }

  async function resumeFanoutChild(taskId: number, a: FanoutActive, child: FanoutChild, text: string) {
    if (!a.context) {
      d.db.enqueue(taskId, true, text)
      changed()
      return pump()
    }
    await launchFanoutChild(taskId, a, child, text, true)
  }

  /**
   * The card's immutable diff baseline (`tasks.merge_base`): the worktree commit its own changes are measured from.
   * Recorded on the first session, after blocker branches were merged; later sessions never replace it. A merge left
   * in progress by a conflict is not a baseline yet (its content would be blamed on the card), and a baseline that
   * is gone or no longer an ancestor of the worktree (branch recreated) is re-established from the current state.
   */
  async function ensureBaseline(taskId: number, repo: string, worktree: string, conflicted: boolean): Promise<string | null> {
    const head = await d.git.headSha(worktree)
    const current = d.db.getTask(taskId).merge_base
    if (current && (await d.git.isAncestor(repo, current, head).catch(() => false))) return current
    // A merge left in progress is not a baseline yet: the conflict (and the blocker behind it) would be attributed
    // to the card. The diff falls back to the legacy range until the merge is resolved and committed.
    if (conflicted) return null
    d.db.setTaskState(taskId, { merge_base: head })
    return head
  }

  async function prepareCombinedCheckout(task: Task, board: Board, worktree: string, record: (e: SessionEvent) => void) {
    const base = task.epic_base_sha ?? await d.git.headSha(worktree)
    if (!base) throw new Error('Could not read the combined card’s base revision.')
    if (!task.epic_base_sha) d.db.setTaskState(task.id, { epic_base_sha: base })
    const sources = new Map<string, Task>()
    for (const id of task.blocked_by) {
      const card = d.db.getTask(id)
      if (!card.branch) continue // completed manual card with no code
      if (card.worktree_path && existsSync(card.worktree_path) && await d.git.isDirty(card.worktree_path)) {
        if (active.has(card.id)) throw new Error(`Card #${card.number} is still being worked on. Let it finish before combining its branch.`)
        await d.git.commitAll(card.worktree_path, `Baton: uncommitted work from "${card.title}"`)
      }
      let sha = await d.git.branchSha(board.repo_path, card.branch)
      if (!sha) { // merged and deleted, usually: its last commit is then already in base
        sha = d.db.lastHeadSha(card.id, card.branch) ?? ''
        if (!sha || !(await d.git.hasRef(board.repo_path, `${sha}^{commit}`))) {
          throw new Error(`Card #${card.number}'s branch ${card.branch} is gone and its commits can't be found. Restore the branch, or remove the card from this card's blockers if its work is already in ${board.base_branch}.`)
        }
        record({ kind: 'info', text: `Branch ${card.branch} is gone: using card #${card.number}'s last recorded commit ${sha.slice(0, 12)}.` })
      }
      if (!sources.has(sha)) sources.set(sha, card)
    }
    const independent = await d.git.independentCommits(board.repo_path, [base, ...sources.keys()])
    const head = await d.git.headSha(worktree)
    let mergeInProgress = await d.git.hasRef(worktree, 'MERGE_HEAD')
    const remaining: string[] = []
    for (const [sha, card] of sources) {
      if (!independent.has(sha) || await d.git.isAncestor(worktree, sha, head)) continue
      if (mergeInProgress) {
        if (await d.git.isAncestor(worktree, sha, 'MERGE_HEAD')) continue
        remaining.push(`- Card #${card.number}, commit ${sha}`)
        continue
      }
      const merged = await d.git.merge(worktree, sha)
      if (merged.ok) continue
      if (!merged.conflicts.length) throw new Error(`Could not merge card #${card.number}: ${merged.error}`)
      mergeInProgress = true
      record({ kind: 'info', text: `Merging card #${card.number} conflicted in ${merged.conflicts.join(', ')}.` })
    }
    const instructions = [
      '## Combine the epic branches',
      'Work in this card’s checkout. Preserve the intended changes from each source card. Ask the user if the resolution depends on a product decision.',
      mergeInProgress ? 'Resolve the merge in progress and commit it before starting another merge.' : '',
      remaining.length ? `Then merge these commits in order and resolve any conflicts:\n${remaining.join('\n')}` : '',
      'Run checks relevant to the combined changes. Leave a clean, committed worktree and report the results.'
    ].filter(Boolean).join('\n\n')
    return { heads: [...independent, base], instructions }
  }

  /** `b` is a workflow's AGENTS.md card and this worktree already holds the section it adds. */
  function hasGuidance(b: Task, worktree: string): boolean {
    const heading = b.description.match(/^## .+$/m)?.[0]
    return heading !== undefined && d.db.isGuidance(b.id) && ['AGENTS.md', 'CLAUDE.md'].some((f) => {
      try { return readFileSync(join(worktree, f), 'utf8').includes(heading) } catch { return false }
    })
  }

  /**
   * Bring blockers' work into this task's worktree: merge each blocker branch (committing a blocker's leftover
   * uncommitted work first). Runs at every session start; already-merged branches are a no-op. Returns notes for
   * the agent about anything that didn't merge cleanly, and `conflicted` when a merge is left in progress.
   */
  async function mergeBlockers(blockerIds: number[], worktree: string, canResolve: boolean, record: (e: SessionEvent) => void) {
    const notes: string[] = []
    let conflicted = false
    for (const b of blockerIds.map((id) => d.db.getTask(id))) {
      if (!b.branch) continue // never ran: nothing to merge
      if (b.worktree_path && !active.has(b.id) && await d.git.isDirty(b.worktree_path).catch(() => false)) {
        await d.git.commitAll(b.worktree_path, `Baton: uncommitted work from "${b.title}"`)
          .catch((e) => record({ kind: 'info', text: `Could not commit ${b.branch}'s leftover changes: ${e.message}` }))
      }
      let r = await d.git.merge(worktree, b.branch)
      if (!r.ok && !r.conflicts.length) { // the user may have merged and deleted the branch
        const sha = d.db.lastHeadSha(b.id, b.branch)
        if (sha) r = await d.git.merge(worktree, sha)
      }
      if (!r.ok && hasGuidance(b, worktree)) { // squash-merged into the base: the worktree already has it
        if (r.conflicts.length) await d.git.abortMerge(worktree)
        continue
      }
      if (r.ok) {
        if (r.changed) record({ kind: 'info', text: `Merged blocker branch ${b.branch} ("${b.title}")` })
      } else if (r.conflicts.length && canResolve) {
        conflicted = true
        record({ kind: 'info', text: `Merging ${b.branch} conflicted in: ${r.conflicts.join(', ')}` })
        notes.push(`Merging the branch ${b.branch} (from the finished task "${b.title}") into this worktree produced conflicts in: ${r.conflicts.join(', ')}. Resolve them and commit the merge before anything else.`)
      } else {
        if (r.conflicts.length) await d.git.abortMerge(worktree) // a read-only step can't resolve it
        record({ kind: 'info', text: `Could not merge ${b.branch}: ${r.conflicts.length ? `conflicts in ${r.conflicts.join(', ')}` : r.error}` })
        notes.push(`Note: the changes from the finished task "${b.title}" (branch ${b.branch}) could not be merged into this worktree${r.conflicts.length ? ' because they conflict' : ''}, so they are missing here.`)
      }
    }
    return { notes, conflicted }
  }

  /** Record an app note on the task's latest session, when it has one. */
  function appendTaskInfo(taskId: number, text: string) {
    const [run] = d.db.listRuns(taskId)
    if (!run) return
    const event = { kind: 'info' as const, text }
    d.db.appendEvent(run.id, event)
    d.push({ type: 'session', runId: run.id, taskId, event })
  }

  /**
   * Run a script column: prepare the task's own checkout, merge blocker work without an agent resolving conflicts,
   * then run the column's selected board scripts (preflights first). Deterministic; routes only when not cancelled.
   */
  async function startScriptColumn(task: Task, col: Column) {
    const taskId = task.id
    if (!d.verifier) {
      d.db.setStatus(taskId, 'failed')
      d.db.setTaskState(taskId, { attention: 'failed' })
      return changed()
    }
    const a: VerificationActive = {
      kind: 'verification', columnId: col.id, route: true, updateStatus: true, detached: false, cancelled: false, reason: null
    }
    active.set(taskId, a) // before any checkout work, so stop/quit can cancel it
    changed()

    try {
      const { board } = d.db.getBoard(task.board_id)
      // Same collision-safe branch/folder naming as an agent session: this task's first run may be a script column.
      const { branch, worktree } = await prepareNames(task, board)
      await d.git.ensureWorktree(board.repo_path, board.base_branch, branch, worktree)
      d.db.setTaskState(taskId, { branch, worktree_path: worktree })
      if (a.cancelled) return finishVerification(taskId, a, { runs: [], error: a.reason ?? 'Script column cancelled' })

      const fresh = d.db.getTask(taskId)
      // A deterministic step cannot ask an agent to resolve conflicts, so a conflicting blocker merge is aborted.
      await mergeBlockers(fresh.uses_epic_context ? [] : fresh.blocked_by, worktree, false, () => {})
      if (a.cancelled) return finishVerification(taskId, a, { runs: [], error: a.reason ?? 'Script column cancelled' })

      const script = columnScript(col)
      if (!script) return finishVerification(taskId, a, { runs: [], error: 'This column has no script step' })
      // Keep any previous blocker until this run produces evidence: an equivalent environment block then increments
      // its occurrence count instead of notifying again, and a pass/failure clears it in finishVerification below.
      const pending = runScriptSelection(taskId, board, script.scriptIds)
      if (a.cancelled) d.verifier.cancel(taskId) // stopped between the last script and the verifier registering
      const runs = await pending
      finishVerification(taskId, a, { runs })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      finishVerification(taskId, a, { runs: [], error: a.cancelled ? (a.reason ?? msg) : msg })
    }
  }

  /** Classify a script column's persisted evidence and route exactly once. Environment problems never bounce. */
  function finishVerification(taskId: number, a: VerificationActive, o: { runs: VerificationRun[]; error?: string }) {
    const wasActive = active.get(taskId) === a
    if (wasActive) {
      active.delete(taskId)
      releaseIdle(taskId)
    }
    if (a.detached) {
      changed()
      pump()
      return
    }
    try {
      const task = d.db.getTask(taskId)
      if (a.cancelled) {
        // Stop marks it failed in place; a blocked Resume returns to its paused state; a card move/quit must not
        // overwrite its new stage.
        if (a.updateStatus && task.status === 'running') {
          if (task.blocker) {
            d.db.setStatus(taskId, 'blocked')
            d.db.setTaskState(taskId, { attention: 'blocked' })
          } else d.db.setStatus(taskId, 'failed')
        }
        return
      }
      const col = d.db.getColumn(a.columnId)
      if (!col || task.column_id !== a.columnId) return // moved away without a cancellation: never route the old stage
      if (o.error) {
        if (task.blocker) {
          // A Resume attempt that could not complete (checkout/verifier error) stays paused, with its evidence.
          d.db.setStatus(taskId, 'blocked')
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else {
          d.db.setStatus(taskId, 'failed')
          d.db.setTaskState(taskId, { attention: 'failed' })
          d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: ${o.error}`)
        }
        return
      }

      const board = d.db.getBoard(task.board_id).board
      const scripts = scriptsOf(board)
      const script = columnScript(col) ?? { onSuccess: null, onFailure: null }
      const selected = resolveScriptSelection(scripts, script)
      const selectedIds = new Set(selected.map((item) => item.id))
      const latest = new Map<string, VerificationRun>()
      for (const run of o.runs) latest.set(run.check_id, run)
      // Only an explicit environment_blocked outcome is an environment block. A regular failed script stays a failure.
      const environmentBlocked = o.runs.some((run) => run.outcome === 'environment_blocked')
      // A legacy verify column (no scriptIds) runs every non-preflight script, exactly as before. An explicit
      // subset is judged only on its own scripts; unrelated board-wide required scripts are the finish gate's job.
      const passed = selectedIds.size > 0
        ? selected.every((item) => latest.get(item.id)?.outcome === 'passed')
        : script.scriptIds !== undefined
          ? true // an explicit empty selection is vacuously complete
          : o.runs.length > 0
            ? o.runs.every((run) => run.outcome === 'passed')
            : true

      if (environmentBlocked) {
        // The scripts could not run here at all: this is not a code failure and must not consume a bounce.
        recordBlocker(task, col, board, o.runs)
      } else if (passed) {
        if (task.blocker) d.db.setTaskState(taskId, { blocker: null })
        d.db.setStatus(taskId, 'succeeded')
        const next = script.onSuccess ? d.db.getColumn(script.onSuccess) : undefined
        const to = next?.board_id === task.board_id ? next : undefined
        if (!to || (!to.trigger && !columnScript(to)) || to.is_done || to.finish_on_enter) {
          d.db.setTaskState(taskId, { failure_bounces: 0 })
        }
        if (to) {
          d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
          enter(taskId, false)
        }
        if (!to || (!to.trigger && !columnScript(to) && !to.is_done)) {
          d.db.setTaskState(taskId, { attention: 'done' })
          d.notify?.('done', `Done: ${task.title}`, `${col.name}: all selected scripts passed.`)
        }
      } else {
        if (task.blocker) d.db.setTaskState(taskId, { blocker: null })
        d.db.setStatus(taskId, 'failed')
        const next = script.onFailure ? d.db.getColumn(script.onFailure) : undefined
        let to = next?.board_id === task.board_id ? next : undefined
        if (to) {
          const { maxFailureBounces } = d.db.getSettings()
          if (task.failure_bounces < maxFailureBounces) {
            d.db.setTaskState(taskId, { failure_bounces: task.failure_bounces + 1 })
          } else {
            to = undefined
            appendTaskInfo(taskId, `Stopped: reached failure-bounce limit (${maxFailureBounces}).`)
          }
        }
        if (to) {
          d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
          enter(taskId, false)
        }
        if (!to || (!to.trigger && !columnScript(to) && !to.is_done)) {
          d.db.setTaskState(taskId, { attention: 'failed' })
          d.notify?.('failed', `Failed: ${task.title}`, `${col.name}: scripts failed.`)
        }
      }
    } catch (e) {
      console.error('script column finish failed', e) // e.g. task deleted mid-run
    } finally {
      changed()
      pump()
    }
  }

  /** The task's checkout at finish time. A missing task or unreadable HEAD becomes null; it must not block finishing. */
  async function checkoutIdentity(taskId: number): Promise<Pick<Run, 'worktree' | 'branch' | 'head_sha'>> {
    const identity = { worktree: null as string | null, branch: null as string | null, head_sha: null as string | null }
    try {
      const task = d.db.getTask(taskId)
      identity.worktree = task.worktree_path
      identity.branch = task.branch
      if (task.worktree_path) {
        try { identity.head_sha = (await d.git.headSha(task.worktree_path)) || null } catch { /* HEAD lookup is best effort */ }
      }
    } catch { /* task deleted mid-run */ }
    return identity
  }

  function reviewEvidenceFor(taskId: number, board: Board, currentSha: string, isDirty: boolean | null): string {
    const gaps: string[] = []
    let scripts = [] as ReturnType<typeof scriptsOf>
    let evidence = [] as ReturnType<Db['listTaskVerificationEvidence']>
    let buildRuns: Run[] = []
    let buildArtifacts: ReturnType<Db['listArtifacts']> = []
    try { scripts = scriptsOf(board) } catch (e) { gaps.push(`Script definitions unavailable: ${String(e)}`) }
    try { evidence = d.db.listTaskVerificationEvidence(taskId) } catch (e) { gaps.push(`Recorded Script results unavailable: ${String(e)}`) }
    try {
      buildRuns = d.db.listRuns(taskId).filter((run) => run.build_role === 'build')
    } catch (e) { gaps.push(`Build run summaries unavailable: ${String(e)}`) }
    try { buildArtifacts = d.db.listArtifacts(taskId) } catch (e) { gaps.push(`Build artifacts unavailable: ${String(e)}`) }
    return [collectReviewEvidence({ scripts, evidence, currentSha, isDirty, buildRuns, buildArtifacts }), ...gaps].join('\n\n')
  }

  async function collectReviewSnapshot(taskId: number, task: Task, column: Column, worktree: string, board: Board, baseline: string | null): Promise<{ text: string; diff: string; dirs: string[] }> {
    const activeRun = active.get(taskId)
    if (activeRun && ('cancelled' in activeRun && activeRun.cancelled || 'killReason' in activeRun && activeRun.killReason)) throw new Error('Review evidence collection cancelled')
    const sections: string[] = []
    const dirs: string[] = []
    let reviewDiff = ''
    const refs = column.review_role === 'pr-review' || task.pr_number != null || task.pr_url ? prReferences(task) : []
    const invalidRefs = refs.filter((r) => r.reason)
    const numbers = [...new Set(refs.map((r) => r.number).filter((n): n is number => n !== null))]
    const repos = [...new Set(refs.map((r) => r.repo).filter((r): r is string => !!r))]
    if (invalidRefs.length) {
      sections.push(`## GitHub PR evidence\nUnavailable: ${invalidRefs.map((r) => r.reason).join(' ')}`)
    } else if (numbers.length > 1) {
      sections.push(`## GitHub PR evidence\nUnavailable: conflicting PR references were found (${numbers.map((n) => `#${n}`).join(', ')}).`)
    } else if (repos.length > 1) {
      sections.push(`## GitHub PR evidence\nUnavailable: PR URLs refer to different repositories (${repos.join(', ')}).`)
    } else if (numbers.length === 1 && d.collectPrReviewEvidence) {
      const num = numbers[0]
      try {
        let canLookup = true
        if (repos.length === 1) {
          const remote = await d.git.remoteUrl?.(board.repo_path)
          const boardRepo = remote ? githubRepoFromRemote(remote) : null
          if (!boardRepo) {
            sections.push(`## GitHub PR evidence\nUnavailable: could not verify that PR URL repository ${repos[0]} matches this board's GitHub remote; no PR lookup was made.`)
            canLookup = false
          } else if (boardRepo !== repos[0]) {
            sections.push(`## GitHub PR evidence\nUnavailable: PR URL repository ${repos[0]} does not match this board's repository ${boardRepo}; no PR lookup was made.`)
            canLookup = false
          }
        }
        if (canLookup) {
          const evidence = await d.collectPrReviewEvidence(board.repo_path, num)
          if (activeRun && ('cancelled' in activeRun && activeRun.cancelled || 'killReason' in activeRun && activeRun.killReason)) throw new Error('Review evidence collection cancelled')
          const identity = evidence.identity.available ? evidence.identity.value : null
          const responseRepo = identity?.url?.match(/^https?:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i)
          const mismatch = identity !== null && (identity.number !== num || (responseRepo != null && Number(responseRepo[2]) !== num))
          const repoMismatch = repos.length === 1 && identity?.url &&
            (!responseRepo || repos[0] !== responseRepo[1].toLowerCase().replace(/\.git$/, ''))
          if (mismatch) {
            sections.push(`## GitHub PR evidence\nUnavailable: GitHub returned PR identity ${identity?.number ?? '(missing)'} for requested #${num}.`)
          } else if (repoMismatch) {
            sections.push(`## GitHub PR evidence\nUnavailable: GitHub returned a URL that does not match requested ${repos[0]}.`)
          } else {
            if (evidence.diff.available) reviewDiff = boundReviewText(evidence.diff.value, 18_000, 'GitHub diff')
            sections.push(`## GitHub PR evidence\n${renderPrEvidence(evidence)}`)
            if (evidence.diff.available && reviewDiff !== evidence.diff.value) {
              mkdirSync(handoffRoot, { recursive: true, mode: 0o700 })
              const dir = mkdtempSync(join(handoffRoot, `review-${taskId}-`))
              const file = join(dir, 'changes.diff')
              writeFileSync(file, evidence.diff.value, { mode: 0o600 })
              dirs.push(dir)
              sections.push(`Read the saved patch before judging. Full diff saved to ${file}`)
              if (evidence.diffTruncated) sections.push('The collector reached its limit; the file holds only the start of the diff.')
            }
          }
        }
      } catch (error) {
        if (activeRun && ('cancelled' in activeRun && activeRun.cancelled || 'killReason' in activeRun && activeRun.killReason)) throw error
        sections.push(`## GitHub PR evidence\nUnavailable: retrieval failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    } else if (numbers.length === 1 && !d.collectPrReviewEvidence) {
      sections.push('## GitHub PR evidence\nUnavailable: the GitHub PR evidence collector is not configured.')
    } else if (column.review_role === 'pr-review') {
      sections.push(`## GitHub PR evidence\nUnavailable: no unambiguous PR identity was found. Add a GitHub PR URL or a positive PR number to the card title or description, or link the card to a PR.`)
    }

    // A PR review judges the PR's diff, not the checkout's, but still gets what this card's own Build and Scripts recorded.
    const prOnly = column.review_role === 'pr-review'
    const recorded = !prOnly || hasRecordedWork(taskId)
    if (recorded) {
      try {
        let currentSha = ''
        let dirty: boolean | null = null
        try { currentSha = await d.git.headSha(worktree) } catch { /* revision is unknown */ }
        try { dirty = await d.git.isDirty(worktree) } catch { /* cleanliness is unknown */ }
        const localEvidence = reviewEvidenceFor(taskId, board, currentSha, dirty)
        let diffSection = ''
        if (prOnly) { /* the PR diff above is the one under review */ }
        else if (!baseline) diffSection = '### Baseline-scoped diff\nUnavailable: no valid checkout baseline was recorded; an unrelated base-branch diff was not substituted.'
        else {
          try {
            const diff = await d.git.diff(worktree, board.base_branch, { from: baseline })
            reviewDiff = diff
            const boundedDiff = boundReviewText(diff, 18_000, 'Local diff')
            reviewDiff = boundedDiff
            // A cut-off excerpt is not missing evidence: the reviewer runs in this checkout and can read the rest.
            let readMore = ''
            if (boundedDiff !== diff || /diff truncated/i.test(diff)) {
              let stat = ''
              try { stat = await d.git.diffStat(worktree, baseline) } catch { /* the file list is a convenience */ }
              readMore = `Notice: this diff excerpt is truncated. Your working directory is this checkout: read the full change there (git diff ${baseline}, or open the changed files) before judging.\n${stat ? `Changed files:\n${stat}\n` : ''}`
            }
            diffSection = `### Baseline-scoped diff\nSource: local checkout\nBaseline: ${baseline}\nCurrent revision: ${currentSha || 'unknown'}\nFreshness: ${dirty === true ? 'dirty worktree; diff may include uncommitted changes' : dirty === false ? 'checkout clean' : 'unknown (worktree cleanliness unavailable)'}\n${readMore}${boundedDiff || '(no changes since baseline)'}`
          } catch (error) { diffSection = `### Baseline-scoped diff\nUnavailable: ${error instanceof Error ? error.message : String(error)}` }
        }
        sections.push(`## Local checkout evidence\nCheckout revision: ${currentSha || 'unknown'}\nWorktree: ${dirty === true ? 'dirty' : dirty === false ? 'clean' : 'unknown (cleanliness unavailable)'}\n\n${[diffSection, localEvidence].filter(Boolean).join('\n\n')}`)
      } catch (error) {
        sections.push(`## Local checkout evidence\nUnavailable: local evidence retrieval failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return { ...finishReviewSnapshot(sections, reviewDiff), dirs }
  }

  function finishReviewSnapshot(sections: string[], diff: string): { text: string; diff: string } {
    const body = sections.length ? sections.join('\n\n') : 'No review evidence sources were available.'
    const cap = 75_000
    return { text: body.length <= cap ? body : `${body.slice(0, cap)}\n\n[Review evidence truncated: remaining content omitted to fit the prompt limit.]`, diff }
  }

  async function checkCorrectionCompatibility(
    task: Task, builder: Run | undefined, worktree: string, harness: string, model: string
  ): Promise<string> {
    const shown = (v: string | null) => v || '(default)'
    if (!builder) return 'no previous builder run found'
    if (builder.harness !== harness) return `harness changed from ${shown(builder.harness)} to ${shown(harness)}`
    if (builder.model !== model) return `model changed from ${shown(builder.model)} to ${shown(model)}`
    if (!builder.session_id) return 'previous builder has no session id'
    if (builder.worktree !== task.worktree_path) return `worktree changed from ${builder.worktree ?? '(none)'} to ${task.worktree_path ?? '(none)'}`
    if (builder.branch !== task.branch) return `branch changed from ${builder.branch ?? '(none)'} to ${task.branch ?? '(none)'}`
    if (!builder.head_sha) return 'previous builder has no recorded HEAD'
    let head: string
    try { head = await d.git.headSha(worktree) } catch { return 'could not read the current HEAD' }
    if (!head) return 'could not read the current HEAD'
    if (head !== builder.head_sha) return `HEAD changed from ${builder.head_sha} to ${head}`
    return ''
  }

  async function finish(taskId: number, a: AgentActive, o: Marker) {
    try {
      if (a.detached) return
      const current = (() => {
        try { return d.db.getTask(taskId) } catch { return undefined } // deleted mid-run
      })()
      if (o.type === 'question' && a.updateStatus && !a.killReason && current && current.column_id === a.columnId) {
        // Session stays open (ended_at NULL) until the user answers; it doesn't hold a concurrency slot.
        d.db.setRunQuestion(a.runId, o.text)
        d.db.setStatus(taskId, 'waiting')
        d.db.setTaskState(taskId, { attention: 'question' })
        d.notify?.('question', `Question: ${current.title}`, o.text)
      } else {
        // Keep the active slot while reading Git so Stop, a move, or a new session can cancel routing.
        const identity = await checkoutIdentity(taskId)
        if (a.detached) return
        const ok = o.type === 'done' && !a.killReason
        const inconclusive = o.type === 'inconclusive' && !a.killReason
        let summary = a.killReason ?? (o.type === 'question' ? 'Stopped' : o.text)
        // Re-read after the await: the card may have moved or been deleted while we were finishing. Never write a
        // status or route for a task that is gone or no longer sits in the session's column.
        const task = (() => {
          try { return d.db.getTask(taskId) } catch { return undefined }
        })()
        if (a.updateStatus && task && task.column_id === a.columnId) {
          d.db.setStatus(taskId, ok ? 'succeeded' : 'failed')
          const trigger = a.route ? d.db.getColumn(a.columnId)?.trigger : undefined
          const next = inconclusive ? undefined : ok ? trigger?.onSuccess : trigger?.onFailure
          const nextCol = next && a.move && task.column_id === a.columnId ? d.db.getColumn(next) : undefined
          let to = nextCol?.board_id === task.board_id ? nextCol : undefined
          if (!ok && to) {
            const { maxFailureBounces } = d.db.getSettings()
            if (task.failure_bounces < maxFailureBounces) {
              d.db.setTaskState(taskId, { failure_bounces: task.failure_bounces + 1 })
            } else {
              to = undefined
              const limitMsg = `Stopped: reached failure-bounce limit (${maxFailureBounces}).`
              const event = { kind: 'info' as const, text: limitMsg }
              if (d.db.appendEvent(a.runId, event)) d.push({ type: 'session', runId: a.runId, taskId, event })
              summary = summary ? `${summary}\n${limitMsg}` : limitMsg
            }
          }
          if (ok && (!to || (!to.trigger && !columnScript(to)) || to.is_done || to.finish_on_enter)) {
            d.db.setTaskState(taskId, { failure_bounces: 0 })
          }
          d.db.finishRun(a.runId, ok, summary, identity, inconclusive ? 'inconclusive' : undefined)
          if (inconclusive) {
            const event = { kind: 'info' as const, text: `Inconclusive: ${summary}` }
            if (d.db.appendEvent(a.runId, event)) d.push({ type: 'session', runId: a.runId, taskId, event })
          }
          if (to) {
            // An automatic failed step bouncing into a full-auto column resumes that column's earlier session
            // (the builder), never the failing step's own session.
            const builder = !ok && to.trigger?.permission === 'full' ? d.db.lastRun(taskId, to.id) : undefined
            // Enter the correction path even without a session id: the compatibility check then starts a fresh builder.
            const correction = Boolean(builder && builder.id < a.runId)
            d.db.moveTask(taskId, to.id, Number.MAX_SAFE_INTEGER)
            if (active.get(taskId) === a) {
              active.delete(taskId)
              releaseIdle(taskId)
            }
            enter(taskId, false, correction)
          }
          // The card stops here and waits for the user, unless it moved on to another step or to a finish
          // column (the finisher notifies). Stopped by the user: they know.
          if (!a.killReason && !to?.trigger && !columnScript(to) && !to?.is_done) {
            d.db.setTaskState(taskId, { attention: inconclusive ? 'failed' : ok ? 'done' : 'failed' })
            const epic = a.combined && task.epic_id !== null ? d.db.getEpic(task.epic_id) : undefined
            if (epic) d.notify?.('epic', `Epic ready: ${epic.title}`, `All its work is on ${task.branch}. ${summary}`)
            else d.notify?.(ok ? 'done' : 'failed', `${ok ? 'Done' : 'Failed'}: ${task.title}`, `${d.db.getColumn(a.columnId)?.name ?? ''}: ${summary}`)
          }
        } else {
          d.db.finishRun(a.runId, ok, summary, identity)
        }
      }
    } catch (e) {
      console.error('session finish failed', e) // e.g. task deleted mid-run
    } finally {
      if (active.get(taskId) === a) {
        active.delete(taskId)
        releaseIdle(taskId)
      }
      changed()
      pump()
    }
  }

  return {
    /** A task landed in a column (moved or created): start a new session if it has a trigger. */
    onEnter: (taskId: number) => enter(taskId, false),
    /**
     * Start a PR card's first session (the PRs view's "Start session"). It goes through the queue like any other
     * session, so it respects the concurrency limit and a board teardown; `start` runs it with the card's
     * harness/model, full-auto, on the card's description (the PR seed prompt), in its existing worktree.
     */
    startAdhoc(taskId: number) {
      if (active.has(taskId)) return
      d.db.enqueue(taskId, false)
      changed()
      pump()
    },
    /** "Run again": continue the task's last session in its current column. Never a way out of a block. */
    retry: (taskId: number) => {
      if (d.db.getTask(taskId).status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      d.db.setTaskState(taskId, { failure_bounces: 0 })
      enter(taskId, true, false, 'run_again')
    },
    /**
     * Explicitly resume a blocked card: queue it normally (dependencies and concurrency still apply) and let the
     * normal start path rerun preflight from scratch. The blocker and bounce count are preserved until it passes.
     */
    resumeBlocked(taskId: number) {
      const task = d.db.getTask(taskId)
      if (task.status !== 'blocked') throw new Error('This card is not environment-blocked')
      d.db.enqueue(taskId, true)
      changed()
      pump()
    },
    /** Send the user's answer to the session paused on a question (oldest pending runner first). */
    answer(taskId: number, text: string, attachmentIds: number[] = []) {
      const pending = d.db.pendingRun(taskId)
      if (!pending) throw new Error('This task is not waiting for an answer')
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      const a = active.get(taskId)
      if (a?.kind === 'fanout' && pending.fanout_group_id === a.groupId) {
        const child = a.children.find((c) => c.runId === pending.id)
        if (!child) throw new Error('This task is not waiting for an answer')
        if (d.db.getTask(taskId).status === 'waiting') d.db.setStatus(taskId, 'queued')
        if (d.db.getTask(taskId).status === 'queued') d.db.setStatus(taskId, 'running')
        d.db.setTaskState(taskId, { attention: null })
        d.db.setFanoutGroup(a.groupId, { status: 'running' })
        changed()
        void resumeFanoutChild(taskId, a, child, text)
        return
      }
      d.db.enqueue(taskId, true, text, attachmentIds, false, 'answer')
      changed()
      pump()
    },
    /**
     * Send a message to a card's latest session, resuming it; a running session is interrupted first (steering).
     * Works on any card that has had a session, in any column.
     */
    followUp(taskId: number, text: string, attachmentIds: number[] = []) {
      const task = d.db.getTask(taskId)
      if (task.status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      if (task.pr_number == null && !task.worktree_path && d.db.listRuns(taskId).length === 0) {
        throw new Error('This task has no session to follow up on')
      }
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      if (active.has(taskId)) kill(taskId, 'Interrupted by follow-up', false)
      d.db.enqueue(taskId, true, text, attachmentIds, false, 'follow_up')
      changed()
      pump()
    },
    /** Start a fresh session on any card with the user's instruction; one still running is stopped first. */
    newSession(taskId: number, text: string, attachmentIds: number[] = []) {
      if (d.db.getTask(taskId).status === 'blocked') {
        throw new Error('This card is environment-blocked. Use Resume to rerun preflight first.')
      }
      if (attachmentIds.length && d.attachments) d.attachments.promote(attachmentIds, { kind: 'task', id: taskId })
      if (active.has(taskId)) kill(taskId, 'Replaced by a new session', false)
      d.db.closeOpenRuns(taskId, 'Replaced by a new session')
      d.db.enqueue(taskId, false, text, attachmentIds, false, 'new_session')
      changed()
      pump()
    },
    /** Re-check blocked tasks (e.g. after dependencies changed). */
    pump,
    /** Stop the queue while a board is torn down so queued tasks on it can't start mid-delete. */
    pause: () => { paused++ },
    resume: () => { paused-- },
    /** True once the task has no active session; bounded by `stopWaitMs` so a stuck harness can't hang a delete. */
    waitForIdle,
    /** Stop a running, queued or waiting task; it stays in its column, marked failed (or blocked on a Resume). */
    stop(taskId: number) {
      const task = d.db.getTask(taskId)
      const { status } = task
      const a = active.get(taskId)
      if ((status === 'running' || status === 'waiting') && a?.kind === 'fanout') {
        a.move = false
        return kill(taskId, 'Stopped by user', true, true)
      }
      if (status === 'running' && a) {
        if (a.kind === 'agent') {
          a.move = false
          return kill(taskId, 'Stopped by user', true) // the session's end marks it failed
        }
        return kill(taskId, 'Stopped by user', false, true) // cancel checks/preflight, mark in place
      }
      // Queued (maybe behind its previous session, which was already told to exit and won't route it) or waiting.
      d.db.closeOpenRuns(taskId, 'Stopped by user')
      if (status === 'queued') {
        if (task.blocker) {
          d.db.setStatus(taskId, 'blocked') // stopping a queued Resume returns to the paused state
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else d.db.cancelQueued(taskId)
      } else if (status === 'waiting') d.db.setStatus(taskId, 'failed')
      else if (status === 'running') {
        if (task.blocker) {
          d.db.setStatus(taskId, 'blocked')
          d.db.setTaskState(taskId, { attention: 'blocked' })
        } else d.db.setStatus(taskId, 'failed') // running: start() died early
      }
      changed()
    },
    /** Before deleting a task: detach its session from the database, then kill it without routing. */
    forget(taskId: number) {
      const a = active.get(taskId)
      if (a) a.detached = true // stop every DB write before any row is cascade-deleted
      // A queued follow-up would otherwise start a fresh, undetached session as soon as this one exits.
      if (d.db.getTask(taskId).status === 'queued') d.db.setStatus(taskId, 'idle')
      kill(taskId, 'Task deleted', false)
    },
    /** App quitting: SIGTERM every session; `force` = SIGKILL whatever is still alive. */
    killAll({ force = false } = {}) {
      closing = true
      for (const [id, a] of active) {
        if (a.kind === 'verification' || a.kind === 'preflight') kill(id, 'Interrupted (app closed)', false)
        else if (a.kind === 'fanout') {
          if (force) {
            a.cancelled = true
            d.db.cancelFanoutGroup(a.groupId)
            for (const child of a.children) child.forceStop?.()
          } else kill(id, 'Interrupted (app closed)', false)
        } else if (force) a.forceStop?.()
        else kill(id, 'Interrupted (app closed)', false)
      }
    },
    activeCount: () => slotsUsed(),
    isActive: (taskId: number) => {
      const a = active.get(taskId)
      return !!a && (a.kind !== 'fanout' || a.children.some((c) => c.live))
    }
  }
}

export type Runner = ReturnType<typeof createRunner>
