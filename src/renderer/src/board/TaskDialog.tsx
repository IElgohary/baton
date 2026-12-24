import { effectiveEffort } from '../../../shared/harnesses/effort'
import { type Workflow } from '../../../shared/board/types'
import { EPIC_TASKS_ARTIFACT } from '../../../shared/epics/types'
import { BrowserTab } from '../execution/BrowserTab'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { AnalyticsResult } from '../../../shared/usage/analytics'
import { findReviewGuideArtifacts } from '../../../shared/review/reviewGuide'
import type { Artifact, Run } from '../../../shared/execution/types'
import type { Attachment } from '../../../shared/attachments/types'
import type { Board, Column, Task } from '../../../shared/board/types'
import type { Epic } from '../../../shared/epics/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { TaskVerification } from '../../../shared/verification/types'
import { call, onPush, type Act } from '../app/api'
import { AttachmentList, pastedFiles, uploadFiles, useFileDrop } from '../attachments/Attachments'
import { Pill } from '../ui/Pill'
import { StatusBadge } from './StatusBadge'
import { ArtifactView } from '../execution/ArtifactView'
import { Composer } from '../execution/Composer'
import { SessionView } from '../execution/SessionView'
import { ChangesTab } from '../review/ChangesTab'
import { GenerateGuideBanner, GuideBanner } from '../review/GuideBanners'
import { PrCommentDraftsPanel } from '../review/PrCommentDraftsPanel'
import { PrDetailsSections } from '../review/PrDetailsSections'
import type { DiffState, PrDetailsState } from '../review/changes'
import { readDiffLayout, writeDiffLayout, type DiffLayout } from '../review/diff-layout'
import type { DiffNavigationTarget } from '../review/diff-types'
import type { PrDiffLocation } from '../review/prDiffLocation'
import { EMPTY_USAGE_FILTERS, usageQuery } from '../usage/usage-query'
import { UsageAtGlance } from '../usage/UsageAtGlance'
import { BlockerPanel } from '../verification/BlockerPanel'
import { VerificationPanel } from '../verification/VerificationPanel'
import { AgentPicker } from './AgentPicker'
import { Blockers } from './BlockersEditor'
import { PrimaryAction } from './PrimaryAction'
import { ACTIVITY_FIRST, closesPanel, shouldLoadPrDetails, type CardTab } from './task-panel'
import { useMobileLayout } from '../ui/useMobileLayout'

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
  initialTab?: CardTab
  focusRunId?: number | null
  focusArtifactName?: string | null
  focusNonce?: number
  act: Act
  onOpenEpic?: (id: number) => void
  onOpenReviewGuide?: (artifactName: string) => void
  onMoveColumn?: (columnId: number) => void
  onClose: () => void
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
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
  const [tab, setTab] = useState<CardTab>(initialTab ?? (ACTIVITY_FIRST.includes(task.status) ? 'activity' : 'overview'))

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
  const tabs: { id: CardTab; label: string; count?: number }[] = [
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
