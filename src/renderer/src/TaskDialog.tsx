import { BrowserTab } from './BrowserTab'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AnalyticsResult, AnalyticsRollup } from '../../shared/analytics'
import { parseUnifiedDiff, type DiffLine, type ParsedFileDiff } from '../../shared/diff'
import { countComments, findReviewGuideArtifacts, parseReviewGuide } from '../../shared/reviewGuide'
import { effectiveEffort, modelLabel } from '../../shared/effort'
import { EPIC_TASKS_ARTIFACT } from '../../shared/types'
import type {
  Artifact,
  Attachment,
  Board,
  Column,
  Epic,
  HarnessInfo,
  PrDetails,
  PrInlineComment,
  Run,
  SessionEvent,
  Task,
  TaskVerification,
  Workflow
} from '../../shared/types'
import { call, onPush, type Act } from './api'
import { AttachmentList, pastedFiles, uploadFiles, useFileDrop } from './Attachments'
import { EffortSelect } from './EffortSelect'
import { Pill, StatusBadge } from './StatusBadge'
import { Transcript } from './Transcript'
import { DiffViewer, type DiffLayout, type DiffNavigationTarget, type DiffViewerEntry } from './DiffViewer'
import type { PrDiffLocation } from './prDiffLocation'
import { Markdown } from './Markdown'
import { PrCommentDraftsPanel } from './PrCommentDraftsPanel'
import { EMPTY_USAGE_FILTERS, usageQuery, formatMoney, formatTokens } from './UsageAnalytics'
import { UsageAtGlance } from './UsageAtGlance'
import { VerificationPanel, VerificationOutputViewer } from './VerificationPanel'
import { verificationGate } from './status'
import { useMobileLayout } from './useMobileLayout'

interface Props {
  task: Task
  board: Board
  /** All tasks on the board (for picking blockers). */
  tasks: Task[]
  columns: Column[]
  workflows?: Workflow[]
  epics: Epic[]
  /** For the card's own harness/model picker. */
  harnesses?: HarnessInfo[]
  /** Optional initial attachments/artifacts/runs for synchronous rendering in tests. */
  attachments?: Attachment[]
  artifacts?: Artifact[]
  runs?: Run[]
  /** Optional initial diff state for synchronous rendering in tests. */
  initialDiff?: string
  initialDiffError?: string
  initialDiffLayout?: DiffLayout
  /** Optional initial PR details for synchronous rendering in tests. */
  initialPrDetails?: PrDetailsState
  ticketUsage?: AnalyticsResult
  chatUsage?: AnalyticsResult
  busy?: boolean
  /** Deep-link target from search: initial tab, specific session run, or artifact to expand. */
  initialTab?: Tab
  focusRunId?: number | null
  focusArtifactName?: string | null
  focusNonce?: number
  act: Act
  onOpenEpic?: (id: number) => void
  onOpenReviewGuide?: (artifactName: string) => void
  onMoveColumn?: (columnId: number) => void
  onClose: () => void
}

type Tab = 'overview' | 'activity' | 'artifacts' | 'changes' | 'browser'

/** Whether a press on `target` should close the panel: not inside it, not on a card, not in a dialog on top. */
export function closesPanel(target: Element | null, panel: Pick<Node, 'contains'> | null): boolean {
  if (!target || panel?.contains(target)) return false
  return !target.closest('[data-card], [aria-modal="true"]')
}

/** Statuses where the latest session is what you want to see first. */
const ACTIVITY_FIRST: Task['status'][] = ['queued', 'running', 'waiting', 'failed']

export type DiffState =
  | { status: 'loading' }
  | { status: 'loaded'; rawDiff: string }
  | { status: 'error'; message: string }

export type PrDetailsState =
  | { status: 'loading' }
  | { status: 'loaded'; details: PrDetails }
  | { status: 'error'; message: string }

/** PR context belongs to the Changes tab and only exists for cards linked to a PR. */
export function shouldLoadPrDetails(tab: Tab, prNumber: number | null | undefined): boolean {
  return tab === 'changes' && prNumber != null
}

/** Shared with ReviewGuideViewer so both diff surfaces remember the same layout preference. */
export const CHANGES_DIFF_LAYOUT_KEY = 'reviewGuide:diffLayout'

export function parseDiffLayout(value: string | null | undefined): DiffLayout {
  return value === 'split' || value === 'unified' ? value : 'unified'
}

export function readDiffLayout(): DiffLayout {
  if (typeof window === 'undefined') return 'unified'
  try {
    return parseDiffLayout(window.localStorage.getItem(CHANGES_DIFF_LAYOUT_KEY))
  } catch {
    return 'unified'
  }
}

export function writeDiffLayout(layout: DiffLayout): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(CHANGES_DIFF_LAYOUT_KEY, layout)
  } catch {
    // ignore storage quota or sandbox errors
  }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

const EMPTY_HIGHLIGHTED_LINES: ReadonlySet<DiffLine> = new Set<DiffLine>()

/** Map parsed diff files to the entries DiffViewer renders. */
export function buildChangesEntries(rawDiff: string): DiffViewerEntry[] {
  return parseUnifiedDiff(rawDiff).map((fileDiff: ParsedFileDiff) => ({
    file: fileDiff.path,
    fileDiff,
    visibleHunks: fileDiff.hunks,
    hiddenHunkCount: 0,
    highlightedLines: EMPTY_HIGHLIGHTED_LINES,
    comments: [],
    defaultCollapsed: false
  }))
}

/**
 * A card's details, in a panel beside the board: a header with the one action that matters now, then tabs.
 * Title and description save on blur; everything else saves as you change it.
 */
export function TaskDialog({
  task,
  board,
  tasks,
  columns,
  workflows = [],
  epics,
  harnesses = [],
  attachments: initialAttachments,
  artifacts: initialArtifacts,
  runs: initialRuns,
  ticketUsage: initialTicketUsage,
  initialDiff,
  initialDiffError,
  initialDiffLayout,
  initialPrDetails,
  initialTab,
  focusRunId = null,
  focusArtifactName = null,
  focusNonce = 0,
  act,
  onOpenEpic,
  onOpenReviewGuide,
  onMoveColumn,
  onClose
}: Props) {
  const mobile = useMobileLayout()
  const [moving, setMoving] = useState(false)
  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description)
  const [branch, setBranch] = useState(task.branch ?? '')
  const [runs, setRuns] = useState<Run[]>(initialRuns ?? [])
  const [artifacts, setArtifacts] = useState<Artifact[]>(initialArtifacts ?? [])
  const [ticketUsage, setTicketUsage] = useState<AnalyticsResult | null>(initialTicketUsage ?? null)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageError, setUsageError] = useState<string | null>(null)
  const usageRequest = useRef(0)
  const usageTask = useRef(task.id)
  const activeUsageTask = useRef(task.id)
  activeUsageTask.current = task.id
  const usageReload = useRef<() => void>(() => {})
  const [attachments, setAttachments] = useState<Attachment[]>(initialAttachments ?? [])
  const [tab, setTab] = useState<Tab>(initialTab ?? (ACTIVITY_FIRST.includes(task.status) ? 'activity' : 'overview'))

  useEffect(() => {
    if (initialTab) setTab(initialTab)
  }, [initialTab, focusNonce])
  const [wide, setWide] = useState(false)
  const [verification, setVerification] = useState<TaskVerification | null>(null)
  const [diff, setDiff] = useState<DiffState>(() =>
    initialDiffError !== undefined
      ? { status: 'error', message: initialDiffError }
      : initialDiff !== undefined
        ? { status: 'loaded', rawDiff: initialDiff }
        : { status: 'loading' }
  )
  const [diffLayout, setDiffLayout] = useState<DiffLayout>(() => initialDiffLayout ?? readDiffLayout())
  const [viewedFiles, setViewedFiles] = useState<Set<string>>(() => new Set())
  const [navigationTarget, setNavigationTarget] = useState<DiffNavigationTarget | null>(null)
  const navigationRequest = useRef(0)
  const [prDetails, setPrDetails] = useState<PrDetailsState>(() => initialPrDetails ?? { status: 'loading' })
  const [generatingGuide, setGeneratingGuide] = useState(false)
  const [guideError, setGuideError] = useState<string | null>(null)
  const guideArtifacts = useMemo(() => findReviewGuideArtifacts(artifacts), [artifacts])
  const primaryGuide = guideArtifacts[0] ?? null
  const column = columns.find((c) => c.id === task.column_id)
  const defaultGuideHarness = task.harness || column?.trigger?.harness || harnesses.find((h) => h.path)?.id || harnesses[0]?.id || ''
  const defaultGuideModel = task.model ?? column?.trigger?.model ?? ''
  const defaultGuideEffort = effectiveEffort(task, column?.trigger, defaultGuideHarness)

  const generateGuide = async () => {
    if (task.pr_number == null || generatingGuide) return
    if (!defaultGuideHarness) {
      setGuideError('No agent is installed. Check Settings.')
      return
    }
    setGeneratingGuide(true)
    setGuideError(null)
    try {
      await call('startReviewGuide', board.id, task.pr_number, { harness: defaultGuideHarness, model: defaultGuideModel, effort: defaultGuideEffort })
      const updated = await act(call('listArtifacts', task.id))
      if (updated) setArtifacts(updated)
    } catch (err) {
      setGuideError(errorMessage(err))
    } finally {
      setGeneratingGuide(false)
    }
  }
  const busy = task.status === 'queued' || task.status === 'running' || task.status === 'waiting'
  // Several fan-out runners may ask at once: answer them oldest first, each labelled by its runner.
  const questionRun = task.status === 'waiting'
    ? [...runs].filter((r) => r.question).sort((a, b) => a.id - b.id)[0] ?? null
    : null
  const question = questionRun?.question ?? null
  const runsRef = useRef(runs)
  runsRef.current = runs

  /** Load both scopes with the same filters. A late reply from an older task/filter must never overwrite this one. */
  function loadUsage() {
    const request = ++usageRequest.current
    const taskId = task.id
    setUsageLoading(true)
    setUsageError(null)
    const query = { ...usageQuery(EMPTY_USAGE_FILTERS), groupBy: ['resolved_model', 'run'] as const }
    act(call('getTicketAnalytics', task.id, query)).then((ticket) => {
      if (request !== usageRequest.current || taskId !== activeUsageTask.current) return
      if (!ticket) {
        setUsageError('Usage could not be loaded.')
        return
      }
      setTicketUsage(ticket)
    }).catch((e: unknown) => {
      if (request !== usageRequest.current || taskId !== activeUsageTask.current) return
      setUsageError(e instanceof Error ? e.message : String(e))
    }).finally(() => {
      if (request === usageRequest.current && taskId === activeUsageTask.current) setUsageLoading(false)
    })
  }
  usageReload.current = loadUsage

  useEffect(() => {
    if (usageTask.current !== task.id) {
      usageTask.current = task.id
      setTicketUsage(initialTicketUsage ?? null)
      setUsageError(null)
    }
    usageReload.current()
  }, [task.id, act])

  useEffect(() => { if (task.attention) act(call('seenTask', task.id)) }, [task.id, task.attention, act]) // opened: it's been seen

  useEffect(() => {
    const load = () => {
      act(call('listRuns', task.id)).then((r) => r && setRuns(r))
      act(call('listArtifacts', task.id)).then((a) => a && setArtifacts(a))
      act(call('listTaskAttachments', task.id)).then((a) => a && setAttachments(a))
    }
    load()
    // Runs are listed without transcripts, so reloading them is cheap; each SessionView loads and streams its own.
    return onPush((e) => {
      if (e.type === 'changed') { load(); usageReload.current() }
      if (e.type === 'session' && e.taskId === task.id && !runsRef.current.some((r) => r.id === e.runId)) load() // a new session
    })
  }, [task.id, act])

  const uploadTaskFiles = async (files: File[]) => {
    const added = await uploadFiles(act, files, (f) => call('addTaskAttachment', task.id, f))
    if (added.length) setAttachments((cur) => [...cur, ...added])
  }
  const pickTaskFiles = async () => {
    const added = await act(call('pickTaskAttachments', task.id))
    if (added?.length) setAttachments((cur) => [...cur, ...added])
  }
  const removeTaskAttachment = async (id: number) => {
    const ok = await act(call('deleteAttachment', id).then(() => true))
    if (ok) setAttachments((cur) => cur.filter((x) => x.id !== id))
  }
  const overviewDrop = useFileDrop(uploadTaskFiles)

  const diffRequest = useRef(0)
  const loadDiff = () => {
    const request = ++diffRequest.current
    setDiff({ status: 'loading' })
    act(call('getChanges', task.id)).then(
      (d) => {
        if (request !== diffRequest.current) return
        // `act` resolves undefined when the IPC call failed; keep that distinct from an empty diff.
        if (d === undefined) setDiff({ status: 'error', message: 'The changes request failed.' })
        else setDiff({ status: 'loaded', rawDiff: d })
      },
      (err) => {
        if (request !== diffRequest.current) return
        setDiff({ status: 'error', message: errorMessage(err) })
      }
    )
  }
  useEffect(() => {
    if (tab !== 'changes' || !task.branch) return
    loadDiff()
    return () => { diffRequest.current++ } // ignore a response that arrives after the tab or task changed
  }, [tab, task.id, task.branch])

  const prDetailsRequest = useRef(0)
  useEffect(() => {
    if (!shouldLoadPrDetails(tab, task.pr_number)) return
    const request = ++prDetailsRequest.current
    setPrDetails({ status: 'loading' })
    act(call('getPrDetails', task.id)).then(
      (details) => {
        if (request !== prDetailsRequest.current) return
        // `act` resolves undefined when the IPC call failed; keep that distinct from missing details.
        if (details === undefined) setPrDetails({ status: 'error', message: 'The PR details request failed.' })
        else setPrDetails({ status: 'loaded', details })
      },
      (err) => {
        if (request !== prDetailsRequest.current) return
        setPrDetails({ status: 'error', message: errorMessage(err) })
      }
    )
    return () => { prDetailsRequest.current++ } // ignore a response that arrives after the tab or task changed
  }, [tab, task.id, task.pr_number, act])

  useEffect(() => { setViewedFiles(new Set()) }, [task.id])

  const changeDiffLayout = (next: DiffLayout) => {
    setDiffLayout(next)
    writeDiffLayout(next)
  }
  const toggleFileViewed = (file: string) => {
    setViewedFiles((prev) => {
      const next = new Set(prev)
      if (next.has(file)) next.delete(file)
      else next.add(file)
      return next
    })
  }

  /** Jump to an inline draft's line in the Changes tab, expanding and highlighting it there. */
  const goToFile = (location: PrDiffLocation) => {
    navigationRequest.current += 1
    setNavigationTarget({ ...location, requestId: navigationRequest.current })
    setTab('changes')
  }

  // Verification evidence is reloaded after every app change (a run, a commit, a moved card, an override).
  const configuredChecks = (board.scripts ?? board.verification_checks)?.length ?? 0
  useEffect(() => {
    if (!configuredChecks) return
    const load = () => { act(call('getTaskVerification', task.id)).then((v) => v && setVerification(v)) }
    load()
    return onPush((e) => { if (e.type === 'changed') load() })
  }, [task.id, act, configuredChecks])
  const reloadVerification = () => act(call('getTaskVerification', task.id)).then((v) => v && setVerification(v))

  const saveTitle = () => {
    const t = title.trim()
    if (!t) return setTitle(task.title)
    if (t !== task.title) act(call('updateTask', task.id, { title: t }))
  }
  const saveDescription = () => { if (description !== task.description) act(call('updateTask', task.id, { description })) }
  const saveBranch = () => {
    const b = branch.trim()
    if (task.branch !== null || !b || b === task.branch) return
    act(call('updateTask', task.id, { branch: b }))
  }
  const close = () => { saveTitle(); saveDescription(); saveBranch(); onClose() }

  // Escape leaves a field first (which saves it), and closes the panel from anywhere else.
  const panel = useRef<HTMLElement>(null)
  const closeRef = useRef(close)
  closeRef.current = close
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || document.querySelector('[aria-modal="true"]')) return // a dialog on top handles it
      const el = document.activeElement
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) el.blur()
      else closeRef.current()
    }
    // A press anywhere else closes it too, except on a card (that switches the panel) or in a dialog on top.
    const onDown = (e: PointerEvent) => { if (closesPanel(e.target as Element | null, panel.current)) closeRef.current() }
    window.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onDown)
    return () => {
      window.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onDown)
    }
  }, [])

  async function remove() {
    if (!confirm(`Delete task "${task.title}"?`)) return
    if (await act(call('deleteTask', task.id).then(() => true))) onClose()
  }

  const columnTasks = tasks.filter((t) => t.column_id === task.column_id && !t.archived_at).sort((a, b) => a.position - b.position)
  const taskIndex = columnTasks.findIndex((t) => t.id === task.id)
  async function move(columnId: number, index: number) {
    setMoving(true)
    const moved = await act(call('moveTask', task.id, columnId, index).then(() => true))
    if (moved) onMoveColumn?.(columnId)
    setMoving(false)
  }

  const hasPrReviewSection = task.pr_number != null || (task.pr_comment_drafts?.length ?? 0) > 0
  const hasChangesTab = Boolean(task.branch || hasPrReviewSection || primaryGuide)
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'activity', label: 'Activity', count: runs.length },
    { id: 'artifacts', label: 'Artifacts', count: artifacts.length },
    ...(hasChangesTab ? [{ id: 'changes' as const, label: 'Changes' }] : []),
    { id: 'browser', label: 'Browser' }
  ]

  return (
    <aside ref={panel} role="dialog" aria-label={task.title}
      className={`mobile-task-panel flex h-full shrink-0 flex-col border-l border-neutral-200 bg-white dark:border-neutral-800 dark:bg-neutral-900 ${wide ? 'w-[min(960px,70vw)]' : 'w-[min(600px,50vw)]'}`}>
      <header className="flex flex-col gap-3 border-b border-neutral-200 px-4 pt-3 pb-0 dark:border-neutral-800">
        <div className="flex items-start gap-2">
          <input aria-label="Title" className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 text-base font-semibold outline-none hover:bg-neutral-100 focus:bg-neutral-100 dark:hover:bg-neutral-800 dark:focus:bg-neutral-800"
            value={title} onChange={(e) => setTitle(e.target.value)} onBlur={saveTitle}
            onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
          <button className="btn-ghost hidden px-1.5 md:block" title={wide ? 'Narrower' : 'Wider'} onClick={() => setWide(!wide)}>{wide ? '⇥' : '⇤'}</button>
          <button className="btn-ghost px-1.5" aria-label="Close" title="Close (Esc)" onClick={close}>✕</button>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-1 text-xs text-neutral-500">
          <StatusBadge status={task.status} />
          {task.archived_at && <Pill tone="neutral" label="Archived" />}
          {task.number != null && <span className="font-medium text-neutral-600 dark:text-neutral-300" title={`${board.name} #${task.number}`}>#{task.number}</span>}
          <span>{column?.name ?? 'Deleted column'}</span>
          {task.branch && <><span>·</span><code className="truncate">{task.branch}</code></>}
          {task.pr_number != null && <>
            <span>·</span>
            {task.pr_url
              ? <button className="font-medium text-indigo-600 hover:underline dark:text-indigo-400" onClick={() => act(call('openPr', task.id))}>PR #{task.pr_number}</button>
              : <span>PR #{task.pr_number}</span>}
          </>}
        </div>

        {mobile && columns.length > 0 && (
          <div className="flex items-center gap-2">
            <label className="min-w-0 flex-1">
              <span className="sr-only">Move task to column</span>
              <select className="input" value="" disabled={moving} onChange={(e) => {
                const id = Number(e.target.value)
                if (id) void move(id, tasks.filter((t) => t.column_id === id && !t.archived_at && t.id !== task.id).length)
              }}>
                <option value="" disabled>Move to…</option>
                {columns.filter((c) => c.id !== task.column_id || task.archived_at).map((c) => <option key={c.id} value={c.id}>{workflows.length > 1 && c.workflow_id != null ? `${workflows.find((w) => w.id === c.workflow_id)?.name ?? ''} · ` : ''}{c.name}</option>)}
              </select>
            </label>
            {!task.archived_at && <>
              <button className="btn min-w-11" aria-label="Move task up" disabled={moving || taskIndex <= 0} onClick={() => void move(task.column_id, taskIndex - 1)}>↑</button>
              <button className="btn min-w-11" aria-label="Move task down" disabled={moving || taskIndex < 0 || taskIndex >= columnTasks.length - 1} onClick={() => void move(task.column_id, taskIndex + 1)}>↓</button>
            </>}
          </div>
        )}
        <PrimaryAction task={task} board={board} column={column} busy={busy} act={act} verification={verification}
          guide={task.pr_number != null ? {
            exists: primaryGuide !== null,
            harness: defaultGuideHarness,
            effort: defaultGuideEffort,
            onStarted: () => setTab('activity')
          } : undefined} />

        <nav className="-mb-px flex gap-4 overflow-x-auto text-sm" role="tablist">
          {tabs.map((t) => (
            <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
              className={`shrink-0 border-b-2 pb-2 ${tab === t.id ? 'border-indigo-500 font-medium text-neutral-900 dark:text-neutral-100' : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}>
              {t.label}{t.count ? <span className="ml-1 text-xs text-neutral-400">{t.count}</span> : null}
            </button>
          ))}
        </nav>
      </header>

      <div hidden={tab === 'browser'} className="min-h-0 flex-1 overflow-y-auto p-4">
        <div role="tabpanel" hidden={tab !== 'overview'} className="flex flex-col gap-4">
          <div {...overviewDrop.dropProps}
            className={`flex flex-col gap-2 rounded-md transition-colors ${overviewDrop.dragging ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30' : ''}`}>
            <label>
              <span className="label">Description</span>
              <textarea className="input h-40" value={description} placeholder="What should the agents do?"
                onChange={(e) => setDescription(e.target.value)} onBlur={saveDescription}
                onPaste={(e) => { const files = pastedFiles(e); if (files) void uploadTaskFiles(files) }} />
            </label>
            {task.branch === null && (
              <label>
                <span className="label">Branch</span>
                <input aria-label="Branch" className="input" value={branch} placeholder="Named from the title if empty (e.g. fix-login-bug)"
                  onChange={(e) => setBranch(e.target.value)} onBlur={saveBranch}
                  onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }} />
                <span className="mt-1 block text-xs text-neutral-500">Must be a free local branch name. It can contain “/”.</span>
              </label>
            )}
            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <span className="label mb-0">Attachments {attachments.length > 0 ? `(${attachments.length})` : ''}</span>
                <button type="button" className="btn px-2 py-0.5 text-xs" onClick={() => void pickTaskFiles()}>📎 Attach photo or doc</button>
              </div>
              {attachments.length > 0
                ? <AttachmentList attachments={attachments} onRemove={(id) => void removeTaskAttachment(id)} act={act} />
                : <p className="text-xs text-neutral-400">Drop files here or paste screenshots into Description.</p>}
            </div>
          </div>
          <BlockerPanel task={task} act={act} />
          <div className="flex flex-wrap gap-3">
            <label className="w-56">
              <span className="label">Epic</span>
              <select className="input" value={task.epic_id ?? ''}
                onChange={(e) => act(call('updateTask', task.id, { epic_id: e.target.value ? Number(e.target.value) : null }))}>
                <option value="">No epic</option>
                {epics.map((e) => <option key={e.id} value={e.id}>{e.title}</option>)}
              </select>
            </label>
            <Blockers task={task} tasks={tasks} act={act} />
          </div>
          <AgentPicker task={task} column={column} harnesses={harnesses} act={act} />
          {task.uses_epic_context && task.epic_id !== null && (
            <p className="text-xs text-neutral-500">
              {task.epic_base_sha
                ? 'This worktree contains the combined epic changes from when you created the card. Move it into QA or Review to check the whole epic.'
                : 'New sessions include the epic’s latest description, attachments, and cards.'}
            </p>
          )}

          <div className="border-t border-neutral-200 pt-3 dark:border-neutral-800">
            <h2 className="mb-2 text-sm font-semibold">Usage and cost</h2>
            <UsageAtGlance rollup={ticketUsage?.totals ?? null} loading={usageLoading} error={usageError} />
          </div>

          <VerificationPanel taskId={task.id} board={board} verification={verification} act={act} reload={reloadVerification} />

          {task.worktree_path && (
            <div>
              <span className="label">Worktree</span>
              <div className="flex flex-wrap items-center gap-2 text-sm">
                <code className="min-w-0 flex-1 truncate text-xs text-neutral-500" title={task.worktree_path}>{task.worktree_path}</code>
                <button className="btn" onClick={() => act(call('openWorktree', task.id))}>Open worktree</button>
                <button className="btn" onClick={() => navigator.clipboard.writeText(task.worktree_path!)}>Copy path</button>
              </div>
            </div>
          )}
          <div className="border-t border-neutral-200 pt-3 dark:border-neutral-800">
            <button className="btn-danger" onClick={remove}>Delete task</button>
          </div>
        </div>

        <div role="tabpanel" hidden={tab !== 'activity'} className="flex flex-col gap-3">
          <div>
            {runs.length === 0 && <p className="text-sm text-neutral-500">No sessions yet. Move the card into a ⚡ column to start one.</p>}
            {runs.map((r, i) => (
              <SessionView
                harnesses={harnesses}
                key={r.id}
                usage={ticketUsage?.groups.find((g) => g.groupBy === 'run' && g.key === String(r.id))?.totals}
                run={r}
                column={columns.find((c) => c.id === r.column_id)}
                cwd={task.worktree_path}
                open={focusRunId != null ? r.id === focusRunId : i === 0}
                focused={focusRunId === r.id}
                focusNonce={focusNonce}
                act={act}
              />
            ))}
          </div>
        </div>

        <div role="tabpanel" hidden={tab !== 'artifacts'}>
          {primaryGuide && <div className="mb-3"><GuideBanner guide={primaryGuide} onOpen={onOpenReviewGuide} /></div>}
          {task.uses_epic_context && task.epic_id !== null && onOpenEpic && artifacts.some((artifact) => artifact.name === EPIC_TASKS_ARTIFACT) && (
            <button className="btn mb-3" disabled={busy} onClick={async () => {
              const epicId = await act(call('reviewEpicTasksFromCard', task.id))
              if (epicId !== undefined) onOpenEpic(epicId)
            }}>Review proposed epic tasks</button>
          )}
          {artifacts.length === 0 && <p className="text-sm text-neutral-500">No artifacts yet. Agents save plans, reviews and other documents here.</p>}
          {artifacts.map((x) => (
            <ArtifactView
              key={x.id}
              artifact={x}
              column={columns.find((c) => c.id === x.column_id)}
              focused={focusArtifactName === x.name}
              focusNonce={focusNonce}
              onOpenReviewGuide={onOpenReviewGuide}
              openFile={(path) => void act(call('openTaskFile', task.id, path))}
            />
          ))}
        </div>

        {hasChangesTab && (
          <div role="tabpanel" hidden={tab !== 'changes'} className="flex flex-col gap-3">
            <VerificationPanel taskId={task.id} board={board} verification={verification} act={act} reload={reloadVerification} heading="Verification before finishing" />
            {primaryGuide ? (
              <GuideBanner
                guide={primaryGuide}
                onOpen={onOpenReviewGuide}
                onGenerate={task.pr_number != null ? () => void generateGuide() : undefined}
                generating={generatingGuide}
                error={guideError}
              />
            ) : task.pr_number != null ? (
              <GenerateGuideBanner
                prNumber={task.pr_number}
                generating={generatingGuide}
                error={guideError}
                onGenerate={() => void generateGuide()}
              />
            ) : null}
            {hasPrReviewSection && (
              <PrCommentDraftsPanel taskId={task.id} prNumber={task.pr_number} prUrl={task.pr_url} drafts={task.pr_comment_drafts ?? []} act={act} onGoToFile={goToFile} />
            )}
            {task.pr_number != null && <PrDetailsSections state={prDetails} />}
            {task.branch && (
              <ChangesTab
                task={task}
                board={board}
                busy={busy}
                act={act}
                verification={verification}
                diff={diff}
                layout={mobile ? 'unified' : diffLayout}
                onLayoutChange={changeDiffLayout}
                viewedFiles={viewedFiles}
                onToggleViewed={toggleFileViewed}
                onRetry={loadDiff}
                onGoToFile={goToFile}
                navigationTarget={navigationTarget}
                prInlineComments={prDetails.status === 'loaded' ? prDetails.details.inlineComments : []}
              />
            )}
          </div>
        )}
      </div>

      {tab === 'browser' && (
        <div role="tabpanel" aria-label="Browser" className="flex min-h-0 flex-1 flex-col">
          <BrowserTab taskId={task.id} archived={Boolean(task.archived_at)} act={act} />
        </div>
      )}

      <footer className="mobile-task-footer border-t border-neutral-200 p-3 dark:border-neutral-800">
        {task.status === 'blocked'
          ? <p className="text-xs text-amber-700 dark:text-amber-300">This card is environment-blocked. Resolve the blocker, then press Resume above; Resume reruns preflight before continuing.</p>
          : <Composer task={task} question={question} questionLabel={questionRun?.runner_label ?? null} hasSession={runs.length > 0}
            agent={harnesses.find((h) => h.id === (task.harness || column?.trigger?.harness))?.name ?? 'the default agent'}
            act={act} onSent={() => setTab('activity')} />}
      </footer>
    </aside>
  )
}

/** The buttons that matter for the card right now, under its title. Messages go through the composer below. */
function PrimaryAction({ task, board, column, busy, act, verification, guide }: {
  task: Task; board: Board; column?: Column; busy: boolean; act: Act; verification?: TaskVerification | null
  /** PR cards: generate (or redo) the review guide with this agent. */
  guide?: { exists: boolean; harness: string; effort: string; onStarted: () => void }
}) {
  const [working, setWorking] = useState(false)
  const [guiding, setGuiding] = useState(false)
  async function startGuide() {
    setGuiding(true)
    const ok = await act(call('startReviewGuide', board.id, task.pr_number!, { harness: guide!.harness, model: task.model ?? '', effort: guide!.effort }).then(() => true))
    setGuiding(false)
    if (ok) guide!.onStarted()
  }
  // A PR-review card follows someone's PR: pushing to it is deliberate (Changes tab), not the headline action.
  const gate = verificationGate(board, verification)
  const blocked = task.status === 'blocked'
  const combining = task.uses_epic_context && !task.merge_base
  const finishCandidate = !busy && !blocked && !combining && task.branch && canFinishAgain(task)
  const canRun = !busy && !blocked && (combining ? !column?.is_done : column?.trigger)
  if (!busy && !finishCandidate && !canRun && !guide && !task.finish_error && !blocked) return null
  const queueMessage = combining && task.blocked ? 'Waiting for the epic tasks to finish…' : 'Waiting for a free slot…'
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        {busy && <span className="flex-1 text-sm text-neutral-500">{task.status === 'queued' ? queueMessage : task.status === 'waiting' ? 'Waiting for your answer below' : `Working in ${column?.name ?? 'this column'}…`}</span>}
        {busy && <button className="btn" onClick={() => act(call('stopTask', task.id))}>■ Stop</button>}
        {guide && (
          <button className="btn" disabled={guiding || !guide.harness} title="A read-only session in its own checkout of the PR head; your card's session is not touched"
            onClick={() => void startGuide()}>{guiding ? 'Starting…' : guide.exists ? '↻ Regenerate review guide' : '🧭 Generate review guide'}</button>
        )}
        {blocked && (
          <>
            <span className="flex-1 text-sm text-amber-700 dark:text-amber-300">Environment blocked: the step is paused, not failed.</span>
            <button className="btn-primary" onClick={() => act(call('resumeBlockedTask', task.id))}
              title="Rerun preflight first, then continue this step">Resume</button>
          </>
        )}
        {canRun && <button className="btn" title="Continue on the current worktree" onClick={() => act(call('retryTask', task.id))}>{combining ? 'Resume combining' : `↻ Run ${column!.name} again`}</button>}
        {finishCandidate && (
          <button className="btn-primary" disabled={working || !gate.allowed}
            title={gate.allowed ? undefined : gate.blockedReason ?? undefined}
            onClick={async () => { setWorking(true); await act(call('finishTask', task.id)); setWorking(false) }}>
            {working ? 'Finishing…' : '✓ Finish'}
          </button>
        )}
      </div>
      {finishCandidate && !gate.allowed && gate.blockedReason && (
        <div className="rounded bg-amber-50 p-2 text-xs whitespace-pre-wrap text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">{gate.blockedReason}</div>
      )}
      {task.finish_error && <div className="rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{task.finish_error}</div>}
    </div>
  )
}

/** A paused environment block: the failing check, bounded evidence, the full persisted output, and Resume. */
export function BlockerPanel({ task, act }: { task: Task; act: Act }) {
  const blocker = task.blocker
  if (!blocker) return null
  return (
    <section data-task-blocker={blocker.check_id} className="flex flex-col gap-2 rounded-md border border-amber-300 bg-amber-50/70 p-3 dark:border-amber-800 dark:bg-amber-950/30">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Environment blocked</span>
        <Pill tone="attention" label={blocker.check_name || blocker.check_id} />
        <span className="text-xs text-neutral-500">{blocker.outcome}{blocker.exit_code === null ? '' : ` · exit ${blocker.exit_code}`}</span>
        {blocker.commit_sha && <code className="text-xs text-neutral-500">{blocker.commit_sha.slice(0, 12)}</code>}
        <span className="text-xs text-neutral-500">seen {blocker.occurrence_count}×</span>
        <div className="flex-1" />
        <button type="button" className="btn-primary" onClick={() => act(call('resumeBlockedTask', task.id))}
          title="Rerun preflight first, then continue this step">Resume</button>
      </div>
      {blocker.evidence && <pre className="max-h-40 overflow-auto rounded bg-white/70 p-2 text-xs whitespace-pre-wrap dark:bg-neutral-950/60">{blocker.evidence}</pre>}
      <p className="text-xs"><span className="font-medium">Suggested action:</span> {blocker.suggested_action}</p>
      <VerificationOutputViewer key={blocker.output_ref ?? blocker.check_id} outputRef={blocker.output_ref} act={act} />
    </section>
  )
}

function GuideBanner({
  guide,
  onOpen,
  onGenerate,
  generating = false,
  error = null
}: {
  guide: NonNullable<ReturnType<typeof findReviewGuideArtifacts>[number]>
  onOpen?: (artifactName: string) => void
  onGenerate?: () => void
  generating?: boolean
  error?: string | null
}) {
  const stats = countComments(guide.guide.steps.flatMap((s) => s.comments))
  const steps = guide.guide.steps.length
  return (
    <div className="flex flex-col gap-2 rounded-md border border-indigo-200 bg-indigo-50/70 p-3 dark:border-indigo-900/80 dark:bg-indigo-950/35">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2 text-sm font-semibold">
            <span>Review Guide</span>
            <Pill tone="neutral" label={`${steps} step${steps === 1 ? '' : 's'}`} />
            {stats.errors > 0 && <Pill tone="danger" label={`✕ ${stats.errors} issue${stats.errors === 1 ? '' : 's'}`} />}
            {stats.warnings > 0 && <Pill tone="attention" label={`⚠ ${stats.warnings} warning${stats.warnings === 1 ? '' : 's'}`} />}
            {stats.infos > 0 && <span className="text-xs font-normal text-neutral-500">{stats.infos} note{stats.infos === 1 ? '' : 's'}</span>}
          </div>
          <div className="mt-0.5 truncate text-xs text-neutral-500">{guide.artifact.name}: a step-by-step walkthrough with inline comments</div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onGenerate && (
            <button type="button" className="btn" disabled={generating} onClick={onGenerate}>
              {generating ? 'Generating…' : 'Regenerate'}
            </button>
          )}
          {onOpen && <button type="button" className="btn-primary" onClick={() => onOpen(guide.artifact.name)}>Open Review Guide</button>}
        </div>
      </div>
      {error && <div className="rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{error}</div>}
    </div>
  )
}

function GenerateGuideBanner({
  prNumber,
  generating,
  error,
  onGenerate
}: {
  prNumber: number
  generating: boolean
  error: string | null
  onGenerate: () => void
}) {
  return (
    <div className="flex flex-col gap-2 rounded-md border border-neutral-200 bg-neutral-50/80 p-3 dark:border-neutral-800 dark:bg-neutral-900/60">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold">Review Guide</div>
          <div className="mt-0.5 text-xs text-neutral-500">Generate a step-by-step walkthrough with inline comments for PR #{prNumber}.</div>
        </div>
        <button type="button" className="btn-primary shrink-0" disabled={generating} onClick={onGenerate}>
          {generating ? 'Generating…' : 'Generate review guide'}
        </button>
      </div>
      {error && <div className="rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{error}</div>}
    </div>
  )
}

/** One session. Its transcript is fetched the first time it's expanded, then streamed events are appended. */
function SessionView({ run, column, harnesses = [], cwd, open, focused = false, focusNonce = 0, act, usage }: {
  usage?: AnalyticsRollup; run: Run; column?: Column; harnesses?: readonly HarnessInfo[]; cwd: string | null; open: boolean; focused?: boolean; focusNonce?: number; act: Act
}) {
  const live = run.ended_at === null
  const [shown, setShown] = useState(open)
  const [events, setEvents] = useState<SessionEvent[] | null>(null)
  const boxRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (focused) {
      setShown(true)
      boxRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [focused, focusNonce])
  // Pushes before the fetch returns are dropped: replies and pushes arrive in the order the main process sent
  // them, so the fetched transcript already holds those events.
  useEffect(() => onPush((e) => {
    if (e.type === 'session' && e.runId === run.id) setEvents((ev) => ev && [...ev, e.event])
  }), [run.id])
  useEffect(() => { // fetch once, when first expanded
    if (shown && !events) act(call('getRunEvents', run.id)).then((ev) => ev && setEvents(ev))
  }, [shown, run.id])
  return (
    <details ref={boxRef} open={shown} onToggle={(e) => setShown(e.currentTarget.open)}
      className={`mb-2 overflow-hidden rounded-md border ${focused ? 'border-indigo-400 ring-1 ring-indigo-400/50 dark:border-indigo-600' : 'border-neutral-200 dark:border-neutral-800'}`}>
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-2 text-sm">
        <b>{column?.name ?? 'Deleted column'}</b>
        {run.runner_label && <span data-runner-label className="truncate text-xs font-medium text-indigo-700 dark:text-indigo-300">{run.runner_label}</span>}
        <span className="truncate text-xs text-neutral-500">{harnesses.find((h) => h.id === run.harness)?.name ?? run.harness} · {modelLabel(run.model, run.effort)}</span>
        <span className="flex-1" />
        {live ? <Pill tone="running" label="Live" /> : run.outcome === 'inconclusive' ? <Pill tone="attention" label="Inconclusive" /> : run.ok ? <Pill tone="success" label="Done" /> : <Pill tone="danger" label="Failed" />}
        <span className="text-xs text-neutral-500">{run.started_at} UTC</span>
      </summary>
      <div className="border-t border-neutral-200 px-3 py-2 text-xs text-neutral-600 dark:border-neutral-800 dark:text-neutral-300">
        {usage ? <>
          <span>Usage: {Object.entries(usage.tokens).map(([name, value]) => `${name.replace('_', ' ')} ${usage.tokenCoverage[name as keyof typeof usage.tokenCoverage].observations ? formatTokens(value) : 'not reported'}`).join(' · ')}</span>
          <span> · Verified API charge: {usage.verifiedCharges.length ? usage.verifiedCharges.map(formatMoney).join(', ') : 'not available'}</span>
          <span> · Harness-reported cost: {usage.reportedCharges.length ? usage.reportedCharges.map(formatMoney).join(', ') : 'not reported'}</span>
          {usage.piReportedCosts.length > 0 && <span> · Pi-reported cost (included above): {usage.piReportedCosts.map(formatMoney).join(', ')}</span>}
          {usage.googleApiEstimates.length > 0 && <span> · Google API-rate estimate (not verified): {usage.googleApiEstimates.map(formatMoney).join(', ')}</span>}
          <span> · Subscription API-equivalent: {usage.estimates.length ? usage.estimates.map(formatMoney).join(', ') : 'unavailable'}</span>
        </> : 'Usage and cost not reported for this session.'}
      </div>
      {run.summary && !live && (
        <div className="border-t border-neutral-200 px-3 py-2 text-sm dark:border-neutral-800">
          <span className="label">Result</span>
          <Markdown text={run.summary} openFile={(path) => void act(call('openTaskFile', run.task_id, path))} />
        </div>
      )}
      <div className="border-t border-neutral-200 dark:border-neutral-800">{events ? <Transcript events={events} live={live} cwd={cwd} /> : <p className="p-3 text-xs text-neutral-500">Loading…</p>}</div>
    </details>
  )
}

export function ArtifactView({
  artifact,
  column,
  focused = false,
  focusNonce = 0,
  onOpenReviewGuide,
  openFile
}: {
  artifact: Artifact
  column?: Column
  focused?: boolean
  focusNonce?: number
  onOpenReviewGuide?: (artifactName: string) => void
  /** Opens a local file linked in the artifact (e.g. a test report). */
  openFile?: (path: string) => void
}) {
  const html = /\.html?$/i.test(artifact.name)
  const markdown = /\.(md|markdown)$/i.test(artifact.name)
  const guide = useMemo(() => (html ? null : parseReviewGuide(artifact.content)), [html, artifact.content])
  const [raw, setRaw] = useState(false)
  const [shown, setShown] = useState(focused)
  const boxRef = useRef<HTMLDetailsElement>(null)
  useEffect(() => {
    if (focused) {
      setShown(true)
      boxRef.current?.scrollIntoView({ block: 'nearest' })
    }
  }, [focused, focusNonce])
  const guideStats = useMemo(
    () => (guide ? countComments(guide.steps.flatMap((s) => s.comments)) : null),
    [guide]
  )
  return (
    <details ref={boxRef} open={shown} onToggle={(e) => setShown(e.currentTarget.open)}
      className={`mb-2 overflow-hidden rounded-md border ${focused ? 'border-indigo-400 ring-1 ring-indigo-400/50 dark:border-indigo-600' : 'border-neutral-200 dark:border-neutral-800'}`}>
      <summary className="cursor-pointer px-3 py-2 text-sm">
        📎 <b>{artifact.name}</b>
        {guide && guideStats && (
          <span className="ml-2 rounded bg-indigo-100 px-1.5 py-0.5 text-[11px] font-medium text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300">
            {guide.steps.length} step{guide.steps.length === 1 ? '' : 's'} · {guideStats.total} comment{guideStats.total === 1 ? '' : 's'}
          </span>
        )}
        <span className="ml-2 text-xs text-neutral-500">{column?.name ?? ''} · {artifact.updated_at} UTC</span>
        {guide && onOpenReviewGuide && (
          <button
            type="button"
            className="ml-3 text-xs font-medium text-indigo-600 underline dark:text-indigo-400"
            onClick={(e) => {
              e.preventDefault()
              onOpenReviewGuide(artifact.name)
            }}
          >
            Open in Review Viewer
          </button>
        )}
        <button className="ml-3 text-xs underline" onClick={(e) => { e.preventDefault(); navigator.clipboard.writeText(artifact.content) }}>Copy</button>
        {(markdown || guide) && (
          <button className="ml-3 text-xs underline" onClick={(e) => { e.preventDefault(); setRaw((r) => !r) }}>
            {raw ? 'Preview' : 'Raw'}
          </button>
        )}
      </summary>
      {html
        ? <iframe sandbox="" srcDoc={artifact.content} className="h-96 w-full border-t border-neutral-200 bg-white dark:border-neutral-800" />
        : guide && !raw
          ? (
            <div className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-900 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100">
              {guide.summary && <Markdown text={guide.summary} className="mb-2 text-xs" />}
              {guide.steps.length > 0 && (
                <ol className="list-decimal space-y-1 pl-5 text-xs">
                  {guide.steps.map((s) => (
                    <li key={s.id}>
                      <span className="font-medium">{s.title}</span>
                      {s.files.length > 0 && <span className="ml-1.5 text-neutral-500">({s.files.length} file{s.files.length === 1 ? '' : 's'})</span>}
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )
          : markdown && !raw
            ? <div className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-900 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100"><Markdown text={artifact.content} openFile={openFile} /></div>
            : <pre className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-xs whitespace-pre-wrap dark:border-neutral-800 dark:bg-neutral-950">{artifact.content}</pre>}
    </details>
  )
}

/** Reusable harness + model picker fields (used by TaskDialog's AgentPicker and PrsView's Open session picker). */
export function HarnessModelPicker({
  harness, model, harnesses, listId, emptyOptionLabel, modelPlaceholder,
  onHarnessChange, onModelChange, children
}: {
  harness: string
  model: string
  harnesses: HarnessInfo[]
  listId: string
  emptyOptionLabel?: string
  modelPlaceholder?: string
  onHarnessChange: (harness: string) => void
  onModelChange: (model: string) => void
  /** Extra fields after the model, such as the effort dropdown. They wrap onto their own line when narrow. */
  children?: ReactNode
}) {
  const models = harnesses.find((h) => h.id === harness)?.models ?? []
  return (
    <div className={`flex flex-wrap gap-3 ${children ? '' : 'md:flex-nowrap'}`}>
      <label className="w-full md:w-56">
        <span className="label">Agent</span>
        <select className="input" value={harness} onChange={(e) => onHarnessChange(e.target.value)}>
          {emptyOptionLabel !== undefined && <option value="">{emptyOptionLabel}</option>}
          {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}{h.path ? '' : ' (not installed)'}</option>)}
        </select>
      </label>
      <label className={children ? 'min-w-48 flex-1' : 'flex-1'}>
        <span className="label">Model</span>
        <input key={`${listId}-${harness}-${model}`} className="input" list={listId}
          placeholder={modelPlaceholder ?? 'Harness default'} defaultValue={model}
          onBlur={(e) => onModelChange(e.target.value.trim())} />
        <datalist id={listId}>{models.map((m) => <option key={m} value={m} />)}</datalist>
      </label>
      {children}
    </div>
  )
}

/** The card's own harness/model; empty = whatever the ⚡ column it enters uses. */
function AgentPicker({ task, column, harnesses, act }: { task: Task; column?: Column; harnesses: HarnessInfo[]; act: Act }) {
  const trigger = column?.trigger
  const fallback = trigger
    ? `${harnesses.find((h) => h.id === trigger.harness)?.name ?? trigger.harness} · ${modelLabel(trigger.model, trigger.effort)}`
    : 'set by each ⚡ column'
  // The agent this card runs with, and whether that is the column's (then the column's model and effort carry over).
  const harnessId = task.harness || trigger?.harness || ''
  const inherits = !!trigger && harnessId === trigger.harness
  const model = task.model ?? (inherits ? trigger?.model ?? '' : '')
  return (
    <HarnessModelPicker
      harness={task.harness ?? ''}
      model={task.model ?? ''}
      harnesses={harnesses}
      listId={`task-models-${task.id}`}
      emptyOptionLabel={`Column default (${fallback})`}
      modelPlaceholder={task.harness ? 'Harness default' : 'Column default'}
      onHarnessChange={(h) => act(call('updateTask', task.id, { harness: h || null, model: null, effort: null }))}
      onModelChange={(m) => {
        const model = m || null
        if (model !== task.model) act(call('updateTask', task.id, { model }))
      }}
    >
      <EffortSelect
        className="w-40"
        harness={harnesses.find((h) => h.id === harnessId)}
        model={model}
        value={task.effort ?? ''}
        defaultLabel={!task.harness || inherits ? 'Column default' : 'Harness default'}
        unavailableReason={harnessId ? undefined : 'Choose an agent to set the effort.'}
        onChange={(effort) => act(call('updateTask', task.id, { effort: effort || null }))}
      />
    </HarnessModelPicker>
  )
}

/** Blocked-by chips plus a picker; the task's trigger waits until every blocker succeeded or is in a done column. */
function Blockers({ task, tasks, act }: { task: Task; tasks: Task[]; act: Act }) {
  const set = (ids: number[]) => act(call('setBlockers', task.id, ids))
  const candidates = tasks.filter((t) => t.id !== task.id && !task.blocked_by.includes(t.id))
  return (
    <div className="min-w-0 flex-1">
      <span className="label">Blocked by</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {task.blocked_by.map((id) => {
          const b = tasks.find((t) => t.id === id)
          if (!b) return null
          return (
            <span key={id} className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${b.resolved ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300' : 'bg-neutral-200 dark:bg-neutral-800'}`}>
              {b.resolved ? '✓' : '🔒'} #{b.number} {b.title}
              <button className="ml-0.5 opacity-60 hover:opacity-100" onClick={() => set(task.blocked_by.filter((x) => x !== id))}>✕</button>
            </span>
          )
        })}
        {candidates.length > 0 && (
          <select className="input max-w-full w-auto text-xs" value="" onChange={(e) => e.target.value && set([...task.blocked_by, Number(e.target.value)])}>
            <option value="">+ Add blocker…</option>
            {candidates.map((t) => <option key={t.id} value={t.id}>#{t.number} {t.title}</option>)}
          </select>
        )}
      </div>
    </div>
  )
}

export type ComposerMode = 'answer' | 'continue' | 'new'

/** What a message to this card can do: answer its question, continue (steer, while running) its session, or start a new one. */
export function composerModes(question: string | null, hasSession: boolean): ComposerMode[] {
  if (question) return ['answer', 'new']
  return hasSession ? ['continue', 'new'] : ['new']
}

const MODE_LABEL: Record<ComposerMode, string> = { answer: 'Answer', continue: 'Continue session', new: 'New session' }

/** The existing API call each mode sends through: a waiting question is answered, a session is steered or started. */
export function composerCall(mode: ComposerMode): 'answerQuestion' | 'newTaskSession' | 'followUpTask' {
  return mode === 'answer' ? 'answerQuestion' : mode === 'new' ? 'newTaskSession' : 'followUpTask'
}

/**
 * The one place to talk to the card's agent, pinned under the conversation: the agent's question sits right above
 * it, and a toggle picks between continuing the session (steering it while it runs) and starting a new one.
 */
export function Composer({ task, question, questionLabel, hasSession, agent, act, onSent }: {
  task: Task; question: string | null; questionLabel?: string | null; hasSession: boolean; agent: string; act: Act; onSent?: () => void
}) {
  const modes = composerModes(question, hasSession)
  const [picked, setPicked] = useState<ComposerMode | null>(null)
  const mode = picked && modes.includes(picked) ? picked : modes[0]
  const [text, setText] = useState('')
  const [staged, setStaged] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const running = task.status === 'running' || task.status === 'queued'
  const steer = mode === 'continue' && running

  const stageFiles = async (files: File[]) => {
    const added = await uploadFiles(act, files, (f) => call('stageAttachment', 'task', task.id, f))
    if (added.length) setStaged((cur) => [...cur, ...added])
  }
  const pickStaged = async () => {
    const added = await act(call('pickStagedAttachments', 'task', task.id))
    if (added?.length) setStaged((cur) => [...cur, ...added])
  }
  const removeStaged = async (id: number) => {
    const ok = await act(call('deleteAttachment', id).then(() => true))
    if (ok) setStaged((cur) => cur.filter((x) => x.id !== id))
  }
  const drop = useFileDrop(stageFiles)

  const placeholder = mode === 'answer' ? 'Your answer…'
    : mode === 'new' ? `Instructions for a new session with ${agent}…`
      : steer ? 'Steer it: the current turn stops and the session continues with your message…'
        : task.pr_number != null ? 'Ask a follow-up, request draft comments, or refine the review…'
          : 'Follow up on the last session…'
  const button = sending ? 'Sending…' : mode === 'answer' ? 'Answer' : mode === 'new' ? 'Start session' : steer ? 'Steer' : 'Send'
  const canSend = (text.trim().length > 0 || staged.length > 0) && !sending

  async function send() {
    const t = text.trim()
    if ((!t && staged.length === 0) || sending) return
    setSending(true)
    const name = composerCall(mode)
    const ids = staged.map((a) => a.id)
    const ok = await act(call(name, task.id, t, ids).then(() => true))
    setSending(false)
    if (ok) { setText(''); setStaged([]); setPicked(null); onSent?.() }
  }

  return (
    <div {...drop.dropProps} className={`flex flex-col gap-2 rounded-md transition-colors ${drop.dragging ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30' : ''}`}>
      {question && mode === 'answer' && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 dark:border-amber-800 dark:bg-amber-950/40">
          <div className="mb-1 text-xs font-medium text-amber-700 dark:text-amber-300">
            {questionLabel ? `${questionLabel} asks` : 'The agent asks'}
          </div>
          <Markdown text={question} className="max-h-40 overflow-y-auto text-sm" />
        </div>
      )}
      {modes.length > 1 && (
        <div className="flex gap-1 text-xs" role="radiogroup" aria-label="What to send">
          {modes.map((m) => (
            <button key={m} role="radio" aria-checked={mode === m} onClick={() => setPicked(m)}
              className={`rounded-full px-2.5 py-0.5 ${mode === m ? 'bg-neutral-200 font-medium text-neutral-900 dark:bg-neutral-800 dark:text-neutral-100' : 'text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}>
              {m === 'continue' && running ? 'Steer session' : MODE_LABEL[m]}
            </button>
          ))}
        </div>
      )}
      {staged.length > 0 && (
        <AttachmentList compact attachments={staged} onRemove={(id) => void removeStaged(id)} act={act} />
      )}
      <div className="flex items-end gap-2">
        <button type="button" className="btn px-2" title="Attach photo or document" aria-label="Attach file" onClick={() => void pickStaged()}>📎</button>
        <textarea aria-label="Message" className="input max-h-48 min-h-16 flex-1 resize-y" rows={2} placeholder={`${placeholder} (${IS_MAC ? '⌘↵' : 'Ctrl+Enter'})`}
          value={text} onChange={(e) => setText(e.target.value)}
          onPaste={(e) => { const files = pastedFiles(e); if (files) void stageFiles(files) }}
          onKeyDown={(e) => { if (e.key === 'Enter' && (IS_MAC ? e.metaKey : e.ctrlKey)) { e.preventDefault(); void send() } }} />
        <button className="btn-primary" disabled={!canSend} onClick={() => void send()}>{button}</button>
      </div>
    </div>
  )
}

const IS_MAC = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')

/** A finished card only offers finishing again once it was worked on since (it has a worktree again). */
export function canFinishAgain(task: Pick<Task, 'finished_at' | 'worktree_path'>): boolean {
  return !task.finished_at || !!task.worktree_path
}

/** Read-only PR context shown above the diff: the PR description, then its comments and reviews. */
export function PrDetailsSections({ state }: { state: PrDetailsState }) {
  const details = state.status === 'loaded' ? state.details : null
  const status = (loading: string, empty: string) =>
    state.status === 'loading'
      ? <p className="text-sm text-neutral-500">{loading}</p>
      : state.status === 'error'
        ? <p className="text-sm whitespace-pre-wrap text-red-700 dark:text-red-300">{state.message}</p>
        : !details
          ? null
          : details.body.trim()
            ? <Markdown text={details.body} className="text-sm" />
            : <p className="text-sm text-neutral-500">{empty}</p>

  return (
    <>
      <details className="overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
        <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Description</summary>
        <div className="border-t border-neutral-200 px-3 py-2 dark:border-neutral-800">
          {status('Loading PR description…', 'No description provided.')}
        </div>
      </details>

      <details className="overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
        <summary className="cursor-pointer px-3 py-2 text-sm font-semibold">Conversation</summary>
        <div className="flex flex-col gap-3 border-t border-neutral-200 px-3 py-2 dark:border-neutral-800">
          {state.status === 'loading' && <p className="text-sm text-neutral-500">Loading conversation…</p>}
          {state.status === 'error' && <p className="text-sm whitespace-pre-wrap text-red-700 dark:text-red-300">{state.message}</p>}
          {details && details.comments.length === 0 && details.reviews.length === 0 && (
            <p className="text-sm text-neutral-500">No comments or reviews yet.</p>
          )}
          {details?.comments.map((comment, i) => (
            <div key={`comment-${comment.id ?? i}`} className="border-l-2 border-neutral-200 pl-3 dark:border-neutral-700">
              <div className="text-xs text-neutral-500"><span className="font-medium text-neutral-700 dark:text-neutral-300">{comment.author ? `@${comment.author}` : 'Unknown author'}</span> commented</div>
              {comment.body.trim()
                ? <Markdown text={comment.body} className="text-sm" />
                : <p className="text-sm text-neutral-500">No comment text.</p>}
            </div>
          ))}
          {details?.reviews.map((review, i) => (
            <div key={`review-${review.id ?? i}`} className="border-l-2 border-indigo-200 pl-3 dark:border-indigo-800">
              <div className="text-xs text-neutral-500">
                <span className="font-medium text-neutral-700 dark:text-neutral-300">{review.author ? `@${review.author}` : 'Unknown author'}</span> reviewed
                {review.state && <span className="ml-1.5 rounded bg-neutral-100 px-1.5 py-0.5 font-medium text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">{review.state}</span>}
              </div>
              {review.body.trim()
                ? <Markdown text={review.body} className="text-sm" />
                : <p className="text-sm text-neutral-500">No review text.</p>}
            </div>
          ))}
        </div>
      </details>
    </>
  )
}

/** The Changes tab: finish controls, layout toggle, and the parsed diff with explicit loading/error/empty states. */
export function ChangesTab({
  task,
  board,
  busy,
  act,
  verification,
  diff,
  layout,
  onLayoutChange,
  viewedFiles,
  onToggleViewed,
  onRetry,
  prInlineComments = [],
  onGoToFile,
  navigationTarget = null
}: {
  task: Task
  board: Board
  busy: boolean
  act: Act
  verification?: TaskVerification | null
  diff: DiffState
  layout: DiffLayout
  onLayoutChange: (layout: DiffLayout) => void
  viewedFiles: ReadonlySet<string>
  onToggleViewed: (file: string) => void
  onRetry: () => void
  /** GitHub inline review comments, anchored to their file/line/side in the diff. */
  prInlineComments?: readonly PrInlineComment[]
  /** Jump from an inline draft callout to its file and line. */
  onGoToFile?: (location: PrDiffLocation) => void
  /** A requested jump from elsewhere in the dialog, revealed and highlighted by the diff. */
  navigationTarget?: DiffNavigationTarget | null
}) {
  const entries = useMemo(() => (diff.status === 'loaded' ? buildChangesEntries(diff.rawDiff) : []), [diff])
  // Only inline drafts belong next to their diff line; general ones stay in the PR drafts panel.
  const inlinePrDrafts = useMemo(
    () => (task.pr_comment_drafts ?? []).filter((d) => d.kind === 'inline' && d.status !== 'discarded'),
    [task.pr_comment_drafts]
  )
  const canEditPrComments = task.pr_number != null
  const hasPrCommentContent = inlinePrDrafts.length > 0 || prInlineComments.length > 0

  return (
    <div className="flex flex-col gap-3">
      <FinishPanel task={task} board={board} busy={busy} act={act} verification={verification} />

      <div className="hidden rounded-md border border-neutral-300 bg-neutral-100 p-0.5 text-xs dark:border-neutral-700 dark:bg-neutral-800 md:flex"
        role="group" aria-label="Diff layout">
        {(['unified', 'split'] as const).map((option) => (
          <button
            key={option}
            type="button"
            aria-pressed={layout === option}
            onClick={() => onLayoutChange(option)}
            className={`rounded px-2.5 py-0.5 font-medium ${layout === option
              ? 'bg-white text-neutral-900 shadow-2xs dark:bg-neutral-950 dark:text-neutral-100'
              : 'text-neutral-600 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100'}`}
          >
            {option === 'unified' ? 'Unified' : 'Split'}
          </button>
        ))}
      </div>

      {diff.status === 'loading' && (
        <div className="rounded-md border border-neutral-200 p-4 text-center text-sm text-neutral-500 dark:border-neutral-800">
          Loading changes…
        </div>
      )}

      {diff.status === 'error' && (
        <div className="rounded-md border border-red-200 bg-red-50/60 p-3 text-sm dark:border-red-900/70 dark:bg-red-950/30">
          <div className="font-medium text-red-800 dark:text-red-300">Could not load changes</div>
          <p className="mt-1 text-xs whitespace-pre-wrap text-red-700 dark:text-red-400">{diff.message}</p>
          <button type="button" className="btn mt-2 text-xs" onClick={onRetry}>Retry</button>
        </div>
      )}

      {diff.status === 'loaded' && entries.length === 0 && !hasPrCommentContent && (
        <div className="rounded-md border border-dashed border-neutral-300 p-6 text-center text-sm text-neutral-500 dark:border-neutral-800">
          No changes found for this task.
        </div>
      )}

      {diff.status === 'loaded' && (entries.length > 0 || hasPrCommentContent) && (
        <DiffViewer
          entries={entries}
          layout={layout}
          viewedFiles={viewedFiles}
          onToggleViewed={onToggleViewed}
          prDrafts={inlinePrDrafts}
          prInlineComments={prInlineComments}
          onUpdatePrDraft={
            canEditPrComments
              ? async (draftId, patch) => {
                  await act(call('updatePrCommentDraft', task.id, draftId, patch))
                }
              : undefined
          }
          onPostPrDraft={
            canEditPrComments
              ? async (draftId) => {
                  await act(call('postPrComment', task.id, draftId))
                }
              : undefined
          }
          onOpenExternal={(url) => void act(call('openExternal', url))}
          onGoToFile={onGoToFile}
          navigationTarget={navigationTarget}
          onAddPrComment={
            canEditPrComments
              ? async ({ path, line, side, body }) => {
                  const saved = await act(
                    call('addPrCommentDraft', task.id, {
                      kind: 'inline',
                      path,
                      line,
                      side,
                      body,
                      status: 'approved'
                    })
                  )
                  // Keep the composer open on failure (act resolves undefined) so the body isn't lost.
                  if (!saved) throw new Error('Saving the PR comment failed.')
                }
              : undefined
          }
        />
      )}
    </div>
  )
}

/** Finishing: commit leftover work to the branch, remove the worktree, move to Done. */
export function FinishPanel({ task, board, busy, act, verification }: {
  task: Task; board: Board; busy: boolean; act: Act; verification?: TaskVerification | null
}) {
  const [working, setWorking] = useState(false)
  const gate = verificationGate(board, verification)
  const finish = async () => { setWorking(true); await act(call('finishTask', task.id)); setWorking(false) }
  if (task.status === 'blocked') return (
    <div className="rounded-md border border-amber-300 bg-amber-50/70 p-3 text-xs text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
      This step is environment-blocked. Resume it from the card header; finishing cannot bypass the paused step.
    </div>
  )
  if (!task.branch || (task.uses_epic_context && !task.merge_base)) return null
  return (
    <div className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Finish</span>
        {task.pr_url && (
          <button className="text-xs text-purple-700 underline dark:text-purple-300" onClick={() => act(call('openPr', task.id))}>{task.pr_url}</button>
        )}
        {task.finished_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ finished</span>}
        <div className="flex-1" />
        {canFinishAgain(task) && (
          <button className="btn-primary" disabled={busy || working || !gate.allowed}
            title={gate.allowed ? undefined : gate.blockedReason ?? undefined} onClick={finish}>
            {working ? 'Finishing…' : '✓ Finish'}
          </button>
        )}
      </div>
      {!gate.allowed && gate.blockedReason && (
        <div className="mt-2 rounded bg-amber-50 p-2 text-xs whitespace-pre-wrap text-amber-800 dark:bg-amber-950/40 dark:text-amber-300">{gate.blockedReason}</div>
      )}
      {task.finish_error && <div className="mt-2 rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{task.finish_error}</div>}
    </div>
  )
}
