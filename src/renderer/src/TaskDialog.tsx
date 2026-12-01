import { useEffect, useMemo, useRef, useState } from 'react'
import { countComments, findReviewGuideArtifacts, parseReviewGuide } from '../../shared/reviewGuide'
import type { Artifact, Board, Column, Epic, HarnessInfo, Run, SessionEvent, Task } from '../../shared/types'
import { call, onPush, type Act } from './api'
import { StatusBadge } from './StatusBadge'
import { Modal } from './Modal'
import { Transcript } from './Transcript'
import { AnswerBox } from './AnswerBox'
import { DiffView } from './DiffView'
import { Markdown } from './Markdown'
import { PrCommentDraftsPanel } from './PrCommentDraftsPanel'

interface Props {
  task: Task
  board: Board
  /** All tasks on the board (for picking blockers). */
  tasks: Task[]
  columns: Column[]
  epics: Epic[]
  /** For the card's own harness/model picker. */
  harnesses?: HarnessInfo[]
  /** Optional initial artifacts/runs for synchronous rendering in tests. */
  artifacts?: Artifact[]
  runs?: Run[]
  busy?: boolean
  act: Act
  onOpenReviewGuide?: (artifactName: string) => void
  onClose: () => void
}

export function TaskDialog({
  task,
  board,
  tasks,
  columns,
  epics,
  harnesses = [],
  artifacts: initialArtifacts,
  runs: initialRuns,
  act,
  onOpenReviewGuide,
  onClose
}: Props) {
  const [title, setTitle] = useState(task.title)
  const [description, setDescription] = useState(task.description)
  const [runs, setRuns] = useState<Run[]>(initialRuns ?? [])
  const [artifacts, setArtifacts] = useState<Artifact[]>(initialArtifacts ?? [])
  const guideArtifacts = useMemo(() => findReviewGuideArtifacts(artifacts), [artifacts])
  const primaryGuide = guideArtifacts[0] ?? null
  const column = columns.find((c) => c.id === task.column_id)
  const busy = task.status === 'queued' || task.status === 'running' || task.status === 'waiting'
  const question = task.status === 'waiting' ? runs.find((r) => r.question)?.question : null
  const dirty = title !== task.title || description !== task.description
  const runsRef = useRef(runs)
  runsRef.current = runs

  useEffect(() => { if (task.attention) act(call('seenTask', task.id)) }, [task.id, task.attention, act]) // opened: it's been seen

  useEffect(() => {
    const load = () => {
      act(call('listRuns', task.id)).then((r) => r && setRuns(r))
      act(call('listArtifacts', task.id)).then((a) => a && setArtifacts(a))
    }
    load()
    // Runs are listed without transcripts, so reloading them is cheap; each SessionView loads and streams its own.
    return onPush((e) => {
      if (e.type === 'changed') load()
      if (e.type === 'session' && e.taskId === task.id && !runsRef.current.some((r) => r.id === e.runId)) load() // a new session
    })
  }, [task.id, act])

  async function save() {
    if (await act(call('updateTask', task.id, { title, description }).then(() => true))) onClose()
  }

  async function remove() {
    if (!confirm(`Delete task "${task.title}"?`)) return
    if (await act(call('deleteTask', task.id).then(() => true))) onClose()
  }

  return (
    <Modal wide onClose={onClose} title={<span className="flex items-center gap-2">{task.title} <StatusBadge status={task.status} /></span>}
      footer={<>
        <button className="btn-danger" onClick={remove}>Delete</button>
        <div className="flex-1" />
        {busy && <button className="btn" onClick={() => act(call('stopTask', task.id))}>■ Stop</button>}
        {!busy && column?.trigger && <button className="btn" onClick={() => act(call('retryTask', task.id))}>↻ Continue “{column.name}” session</button>}
        <button className="btn-primary" disabled={!dirty} onClick={save}>Save</button>
      </>}>
      <div className="flex flex-col gap-4">
        {question && <AnswerBox question={question} onSend={(text) => act(call('answerQuestion', task.id, text).then(() => true))} />}
        {task.pr_number != null && !question && (
          <FollowUpBox
            busy={busy}
            onSend={(text) => act(call('followUpTask', task.id, text).then(() => true))}
          />
        )}
        <label>
          <span className="label">Title</span>
          <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
        </label>
        <label>
          <span className="label">Description</span>
          <textarea className="input h-32" value={description} onChange={(e) => setDescription(e.target.value)} />
        </label>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-neutral-500">
          <span>Column: <b>{column?.name}</b></span>
          {task.pr_number != null && (
            <span>
              PR:{' '}
              {task.pr_url ? (
                <button
                  className="font-medium text-purple-700 underline dark:text-purple-300"
                  onClick={() => act(call('openPr', task.id))}
                >
                  #{task.pr_number}
                </button>
              ) : (
                <b>#{task.pr_number}</b>
              )}
            </span>
          )}
          {task.branch && <span>Branch: <code>{task.branch}</code></span>}
          {task.worktree_path && (
            <>
              <button className="underline" onClick={() => act(call('openWorktree', task.id))}>Open worktree</button>
              <button className="underline" onClick={() => navigator.clipboard.writeText(task.worktree_path!)}>Copy path</button>
            </>
          )}
        </div>

        <div className="flex gap-3">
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

        <FinishPanel task={task} board={board} busy={busy} act={act} />

        {(task.pr_number != null || (task.pr_comment_drafts?.length ?? 0) > 0) && (
          <PrCommentDraftsPanel
            taskId={task.id}
            prNumber={task.pr_number}
            prUrl={task.pr_url}
            drafts={task.pr_comment_drafts ?? []}
            act={act}
          />
        )}

        {primaryGuide && (() => {
          const stats = countComments(primaryGuide.guide.steps.flatMap((s) => s.comments))
          return (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-indigo-200 bg-indigo-50/70 p-3 dark:border-indigo-900/80 dark:bg-indigo-950/35">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-sm font-semibold text-indigo-950 dark:text-indigo-100">
                  <span>🧭 Review Guide</span>
                  <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-xs font-medium text-indigo-800 dark:bg-indigo-900/70 dark:text-indigo-200">
                    {primaryGuide.guide.steps.length} step{primaryGuide.guide.steps.length === 1 ? '' : 's'}
                  </span>
                  {stats.errors > 0 && (
                    <span className="rounded bg-rose-100 px-1.5 py-0.5 text-xs font-medium text-rose-800 dark:bg-rose-950 dark:text-rose-300">
                      ✕ {stats.errors} issue{stats.errors === 1 ? '' : 's'}
                    </span>
                  )}
                  {stats.warnings > 0 && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-xs font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                      ⚠ {stats.warnings} warning{stats.warnings === 1 ? '' : 's'}
                    </span>
                  )}
                  {stats.infos > 0 && (
                    <span className="text-xs font-normal text-neutral-600 dark:text-neutral-400">
                      💬 {stats.infos} note{stats.infos === 1 ? '' : 's'}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-xs text-neutral-600 dark:text-neutral-400">
                  {primaryGuide.artifact.name} — interactive step-by-step code walkthrough &amp; inline diff comments
                </div>
              </div>
              {onOpenReviewGuide && (
                <button
                  type="button"
                  className="btn-primary shrink-0"
                  onClick={() => onOpenReviewGuide(primaryGuide.artifact.name)}
                >
                  Open Review Guide
                </button>
              )}
            </div>
          )
        })()}

        {artifacts.length > 0 && (
          <div>
            <span className="label">Artifacts</span>
            {artifacts.map((x) => (
              <ArtifactView
                key={x.id}
                artifact={x}
                column={columns.find((c) => c.id === x.column_id)}
                onOpenReviewGuide={onOpenReviewGuide}
              />
            ))}
          </div>
        )}

        <div>
          <span className="label">Sessions</span>
          {runs.length === 0 && <p className="text-sm text-neutral-500">No sessions yet. Move the card into a ⚡ column to start one.</p>}
          {runs.map((r, i) => <SessionView key={r.id} run={r} column={columns.find((c) => c.id === r.column_id)} open={i === 0} act={act} />)}
        </div>
      </div>
    </Modal>
  )
}

/** One session. Its transcript is fetched the first time it's expanded, then streamed events are appended. */
function SessionView({ run, column, open, act }: { run: Run; column?: Column; open: boolean; act: Act }) {
  const live = run.ended_at === null
  const state = live ? '● live' : run.ok ? '✓ done' : '✕ failed'
  const [shown, setShown] = useState(open)
  const [events, setEvents] = useState<SessionEvent[] | null>(null)
  // Pushes before the fetch returns are dropped: replies and pushes arrive in the order the main process sent
  // them, so the fetched transcript already holds those events.
  useEffect(() => onPush((e) => {
    if (e.type === 'session' && e.runId === run.id) setEvents((ev) => ev && [...ev, e.event])
  }), [run.id])
  useEffect(() => { // fetch once, when first expanded
    if (shown && !events) act(call('getRunEvents', run.id)).then((ev) => ev && setEvents(ev))
  }, [shown, run.id])
  return (
    <details open={shown} onToggle={(e) => setShown(e.currentTarget.open)}
      className="mb-2 overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
      <summary className="cursor-pointer px-3 py-2 text-sm">
        <b>{column?.name ?? 'Deleted column'}</b> · {run.harness} · {run.model || 'default'} ·{' '}
        <span className={live ? 'text-blue-600' : run.ok ? 'text-green-600' : 'text-red-600'}>{state}</span>
        <span className="ml-2 text-xs text-neutral-500">{run.started_at} UTC</span>
      </summary>
      {run.summary && !live && (
        <div className="border-t border-neutral-200 px-3 py-2 text-sm dark:border-neutral-800">
          <span className="label">Result</span>
          <Markdown text={run.summary} />
        </div>
      )}
      <div className="border-t border-neutral-200 dark:border-neutral-800">{events ? <Transcript events={events} live={live} /> : <p className="p-3 text-xs text-neutral-500">Loading…</p>}</div>
    </details>
  )
}

export function ArtifactView({
  artifact,
  column,
  onOpenReviewGuide
}: {
  artifact: Artifact
  column?: Column
  onOpenReviewGuide?: (artifactName: string) => void
}) {
  const html = /\.html?$/i.test(artifact.name)
  const markdown = /\.(md|markdown)$/i.test(artifact.name)
  const guide = useMemo(() => (html ? null : parseReviewGuide(artifact.content)), [html, artifact.content])
  const [raw, setRaw] = useState(false)
  const guideStats = useMemo(
    () => (guide ? countComments(guide.steps.flatMap((s) => s.comments)) : null),
    [guide]
  )
  return (
    <details className="mb-2 overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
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
            ? <div className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-sm text-neutral-900 dark:border-neutral-800 dark:bg-neutral-950 dark:text-neutral-100"><Markdown text={artifact.content} /></div>
            : <pre className="max-h-96 overflow-auto border-t border-neutral-200 bg-neutral-50 p-3 text-xs whitespace-pre-wrap dark:border-neutral-800 dark:bg-neutral-950">{artifact.content}</pre>}
    </details>
  )
}

/** Reusable harness + model picker fields (used by TaskDialog's AgentPicker and PrsView's Open session picker). */
export function HarnessModelPicker({
  harness, model, harnesses, listId, emptyOptionLabel, modelPlaceholder,
  onHarnessChange, onModelChange
}: {
  harness: string
  model: string
  harnesses: HarnessInfo[]
  listId: string
  emptyOptionLabel?: string
  modelPlaceholder?: string
  onHarnessChange: (harness: string) => void
  onModelChange: (model: string) => void
}) {
  const models = harnesses.find((h) => h.id === harness)?.models ?? []
  return (
    <div className="flex gap-3">
      <label className="w-56">
        <span className="label">Agent</span>
        <select className="input" value={harness} onChange={(e) => onHarnessChange(e.target.value)}>
          {emptyOptionLabel !== undefined && <option value="">{emptyOptionLabel}</option>}
          {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}{h.path ? '' : ' (not installed)'}</option>)}
        </select>
      </label>
      <label className="flex-1">
        <span className="label">Model</span>
        <input key={`${listId}-${harness}-${model}`} className="input" list={listId}
          placeholder={modelPlaceholder ?? 'Harness default'} defaultValue={model}
          onBlur={(e) => onModelChange(e.target.value.trim())} />
        <datalist id={listId}>{models.map((m) => <option key={m} value={m} />)}</datalist>
      </label>
    </div>
  )
}

/** The card's own harness/model; empty = whatever the ⚡ column it enters uses. */
function AgentPicker({ task, column, harnesses, act }: { task: Task; column?: Column; harnesses: HarnessInfo[]; act: Act }) {
  const fallback = column?.trigger
    ? `${harnesses.find((h) => h.id === column.trigger!.harness)?.name ?? column.trigger.harness} · ${column.trigger.model || 'default model'}`
    : 'set by each ⚡ column'
  return (
    <HarnessModelPicker
      harness={task.harness ?? ''}
      model={task.model ?? ''}
      harnesses={harnesses}
      listId={`task-models-${task.id}`}
      emptyOptionLabel={`Column default (${fallback})`}
      modelPlaceholder={task.harness ? 'Harness default' : 'Column default'}
      onHarnessChange={(h) => act(call('updateTask', task.id, { harness: h || null, model: null }))}
      onModelChange={(m) => {
        const model = m || null
        if (model !== task.model) act(call('updateTask', task.id, { model }))
      }}
    />
  )
}

/** Blocked-by chips plus a picker; the task's trigger waits until every blocker succeeded or is in a done column. */
function Blockers({ task, tasks, act }: { task: Task; tasks: Task[]; act: Act }) {
  const set = (ids: number[]) => act(call('setBlockers', task.id, ids))
  const candidates = tasks.filter((t) => t.id !== task.id && !task.blocked_by.includes(t.id))
  return (
    <div className="flex-1">
      <span className="label">Blocked by</span>
      <div className="flex flex-wrap items-center gap-1.5">
        {task.blocked_by.map((id) => {
          const b = tasks.find((t) => t.id === id)
          if (!b) return null
          return (
            <span key={id} className={`flex items-center gap-1 rounded-full px-2 py-0.5 text-xs ${b.resolved ? 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-300' : 'bg-neutral-200 dark:bg-neutral-800'}`}>
              {b.resolved ? '✓' : '🔒'} {b.title}
              <button className="ml-0.5 opacity-60 hover:opacity-100" onClick={() => set(task.blocked_by.filter((x) => x !== id))}>✕</button>
            </span>
          )
        })}
        {candidates.length > 0 && (
          <select className="input w-auto text-xs" value="" onChange={(e) => e.target.value && set([...task.blocked_by, Number(e.target.value)])}>
            <option value="">+ Add blocker…</option>
            {candidates.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
          </select>
        )}
      </div>
    </div>
  )
}

export function FollowUpBox({ busy, onSend }: { busy: boolean; onSend: (text: string) => Promise<boolean | undefined> }) {
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const submit = async () => {
    const trimmed = text.trim()
    if (!trimmed || sending) return
    setSending(true)
    const ok = await onSend(trimmed)
    setSending(false)
    if (ok) setText('')
  }
  return (
    <div className="rounded-lg border border-sky-200 bg-sky-50/70 p-3 dark:border-sky-900 dark:bg-sky-950/30">
      <div className="mb-1.5 flex items-center justify-between text-xs font-medium text-sky-900 dark:text-sky-200">
        <span>Follow-up message</span>
        {busy && <span className="text-[11px] font-normal text-sky-700 dark:text-sky-300">Interrupts current turn and resumes</span>}
      </div>
      <div className="flex gap-2">
        <textarea
          className="input flex-1 resize-y text-xs"
          rows={2}
          placeholder="Ask a follow-up, request draft comments, or refine the review… (⌘/Ctrl+Enter to send)"
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              void submit()
            }
          }}
        />
        <button className="btn-primary self-end" disabled={!text.trim() || sending} onClick={() => void submit()}>
          {sending ? 'Sending…' : 'Send'}
        </button>
      </div>
    </div>
  )
}

export function finishButtonLabel(board: Pick<Board, 'finish_mode' | 'base_branch'>, task: Pick<Task, 'pr_url'>): string {
  switch (board.finish_mode) {
    case 'pr':
      return task.pr_url ? '⇡ Update PR' : '⇡ Open PR'
    case 'merge':
      return `⇡ Merge into ${board.base_branch}`
    case 'publish':
      return '⇡ Publish branch'
    case 'notify':
      return '✓ Mark finished'
  }
}

/** Changes vs base, plus finishing (merge / PR / publish / notify per the board) and worktree cleanup. */
export function FinishPanel({ task, board, busy, act }: { task: Task; board: Board; busy: boolean; act: Act }) {
  const [diff, setDiff] = useState<string | null>(null)
  const [working, setWorking] = useState(false)
  const finish = async () => { setWorking(true); await act(call('finishTask', task.id)); setWorking(false) }
  if (!task.branch) return null // never ran: nothing to finish
  return (
    <div className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-semibold">Finish</span>
        {task.merged_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ merged into {board.base_branch}</span>}
        {task.pr_url && (
          <button className="text-xs text-purple-700 underline dark:text-purple-300" onClick={() => act(call('openPr', task.id))}>{task.pr_url}</button>
        )}
        {task.published_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ pushed to origin/{task.branch}</span>}
        {task.finished_at && <span className="text-xs text-purple-700 dark:text-purple-300">✓ finished</span>}
        <div className="flex-1" />
        <button className="btn" onClick={async () => setDiff(diff === null ? (await act(call('getChanges', task.id))) ?? '' : null)}>
          {diff === null ? 'Show changes' : 'Hide changes'}
        </button>
        {task.worktree_path && (
          <button className="btn" disabled={busy} onClick={() => {
            if (confirm('Remove this task\'s worktree folder? Uncommitted work is committed to its branch first; the branch is kept.')) act(call('removeWorktree', task.id))
          }}>Remove worktree</button>
        )}
        <button className="btn-primary" disabled={busy || working} onClick={finish}>
          {working ? 'Finishing…' : finishButtonLabel(board, task)}
        </button>
      </div>
      {task.finish_error && <div className="mt-2 rounded bg-red-50 p-2 text-xs whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{task.finish_error}</div>}
      {diff !== null && <DiffView diff={diff} />}
    </div>
  )
}
