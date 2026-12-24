import { diffLines } from '../../../shared/review/diff'
import { type Task } from '../../../shared/board/types'
import { Markdown } from '../ui/Markdown'
import { EpicArtifacts } from './EpicArtifacts'
import { EffortSelect } from '../board/EffortSelect'
import { DESIGN_DOC_TEMPLATE, type EpicArtifact, type EpicDesignVersion, type EpicDesignVersionMeta, type EpicSessionArtifact, type EpicSessionDetail, type EpicSessionSummary } from '../../../shared/epics/types'
import { useEffect, useRef, useState } from 'react'
import type { Attachment } from '../../../shared/attachments/types'
import type { Breakdown, DraftTask, Epic } from '../../../shared/epics/types'
import type { Column, Workflow } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { defaultWorkflow, orderedWorkflows } from '../../../shared/board/workflows'
import { call, onPush, type Act } from '../app/api'
import { AnswerBox } from '../execution/AnswerBox'
import { AttachmentList, pastedFiles, uploadFiles, useFileDrop } from '../attachments/Attachments'
import { Modal } from '../ui/Modal'
import { Transcript } from '../execution/Transcript'

type Tab = 'overview' | 'chat' | 'design' | 'tasks' | 'artifacts'

interface Props {
  epic: Epic
  columns: Column[]
  tasks?: Task[]
  /** The board's workflows: a breakdown can be created in a chosen lane. */
  workflows?: Workflow[]
  harnesses: HarnessInfo[]
  act: Act
  onOpenTask?: (id: number) => void
  onClose: () => void
}

export function EpicDialog({ epic, columns, tasks = [], workflows = [], harnesses, act, onOpenTask, onClose }: Props) {
  const [title, setTitle] = useState(epic.title)
  const [description, setDescription] = useState(epic.description)
  const [color, setColor] = useState(epic.color)
  const [harness, setHarness] = useState(harnesses[0]?.id ?? '')
  const [model, setModel] = useState('')
  const [effort, setEffort] = useState('')
  const [bd, setBd] = useState<Breakdown>({ running: false, events: [], error: null, question: null })
  const [sessions, setSessions] = useState<EpicSessionSummary[]>([])
  const [selectedSessionId, setSelectedSessionId] = useState<number | null>(null)
  const [selectedSession, setSelectedSession] = useState<EpicSessionDetail | null>(null)
  const [sessionLoading, setSessionLoading] = useState(false)
  const [sessionError, setSessionError] = useState<string | null>(null)
  const sessionReqRef = useRef(0)
  const sessionsRef = useRef<HTMLElement>(null)
  const [designVersions, setDesignVersions] = useState<EpicDesignVersionMeta[]>([])
  const [designListLoading, setDesignListLoading] = useState(false)
  const [designListError, setDesignListError] = useState<string | null>(null)
  const [selectedDesignVersionNum, setSelectedDesignVersionNum] = useState<number | null>(null)
  const [selectedDesignVersion, setSelectedDesignVersion] = useState<EpicDesignVersion | null>(null)
  const [designVersionLoading, setDesignVersionLoading] = useState(false)
  const [designVersionError, setDesignVersionError] = useState<string | null>(null)
  const [showDesignSource, setShowDesignSource] = useState(false)
  const [compareMode, setCompareMode] = useState(false)
  const [compareBaseNum, setCompareBaseNum] = useState<number | null>(null)
  const [compareBaseVersion, setCompareBaseVersion] = useState<EpicDesignVersion | null>(null)
  const [compareBaseLoading, setCompareBaseLoading] = useState(false)
  const [compareBaseError, setCompareBaseError] = useState<string | null>(null)
  const designListReqRef = useRef(0)
  const designVersionReqRef = useRef(0)
  const compareBaseReqRef = useRef(0)
  const [designEditing, setDesignEditing] = useState(false)
  const [designEditLoading, setDesignEditLoading] = useState(false)
  const [designDraft, setDesignDraft] = useState('')
  const [designBaseline, setDesignBaseline] = useState('')
  const [designChangeNote, setDesignChangeNote] = useState('')
  const [designSaving, setDesignSaving] = useState(false)
  const [designEditError, setDesignEditError] = useState<string | null>(null)
  const designEditReqRef = useRef(0)
  const selectedDesignVersionNumRef = useRef<number | null>(null)
  selectedDesignVersionNumRef.current = selectedDesignVersionNum
  const [attachments, setAttachments] = useState<Attachment[]>([])
  const [artifacts, setArtifacts] = useState<EpicArtifact[]>([])
  const [tab, setTab] = useState<Tab>('overview')
  const [draft, setDraft] = useState<DraftTask[] | null>(epic.draft)
  const [creatingContextTask, setCreatingContextTask] = useState(false)
  const [contextTaskError, setContextTaskError] = useState<string | null>(null)
  const [chatMessage, setChatMessage] = useState('')
  const [sendingChat, setSendingChat] = useState(false)
  const [workflowId, setWorkflowId] = useState<number | null>(() => workflows.length > 1 ? defaultWorkflow(workflows, columns)?.id ?? null : null)
  useEffect(() => {
    if (workflowId === null && workflows.length > 1) setWorkflowId(defaultWorkflow(workflows, columns)?.id ?? null)
  }, [workflowId, workflows, columns])
  const dirty = title !== epic.title || description !== epic.description || color !== epic.color
  const prevDescription = useRef(epic.description)

  useEffect(() => {
    if (!epic.attention) return
    const markSeen = () => {
      if (typeof document === 'undefined' || document.hasFocus()) act(call('seenEpic', epic.id))
    }
    markSeen()
    window.addEventListener('focus', markSeen)
    return () => window.removeEventListener('focus', markSeen)
  }, [epic.id, epic.attention, act])

  // A brainstorm rewrites the epic description in the main process. Show it, but keep unsaved manual edits made while idle.
  useEffect(() => {
    const prev = prevDescription.current
    prevDescription.current = epic.description
    if (epic.description !== prev) setDescription((cur) => (cur === prev ? epic.description : cur))
  }, [epic.description])

  useEffect(() => {
    setSelectedDesignVersionNum(null)
    setSelectedDesignVersion(null)
    setDesignVersions([])
    setDesignListError(null)
    setDesignVersionError(null)
    setCompareMode(false)
    setCompareBaseNum(null)
    setCompareBaseVersion(null)
    setCompareBaseLoading(false)
    setCompareBaseError(null)
    ++designListReqRef.current
    ++designVersionReqRef.current
    ++compareBaseReqRef.current
  }, [epic.id])

  const loadDesignVersion = (versionNum: number) => {
    const req = ++designVersionReqRef.current
    setDesignVersionLoading(true)
    setDesignVersionError(null)
    act(call('getEpicDesignVersion', epic.id, versionNum)).then((doc) => {
      if (req !== designVersionReqRef.current) return
      setDesignVersionLoading(false)
      if (doc === undefined) {
        setSelectedDesignVersion(null)
        setDesignVersionError(`Failed to load design version v${versionNum}.`)
        return
      }
      if (!doc) {
        setSelectedDesignVersion(null)
        setDesignVersionError(`Design version v${versionNum} not found.`)
        return
      }
      setSelectedDesignVersion(doc)
    }).catch((err) => {
      if (req !== designVersionReqRef.current) return
      setDesignVersionLoading(false)
      setSelectedDesignVersion(null)
      setDesignVersionError(err instanceof Error ? err.message : 'Failed to load design version.')
    })
  }

  const defaultBaseFor = (targetVersionNum: number, versions: EpicDesignVersionMeta[] = designVersions): number | null => {
    const idx = versions.findIndex((v) => v.version === targetVersionNum)
    if (idx === -1) return null
    return versions[idx + 1]?.version ?? null
  }

  const loadCompareBase = (baseNum: number | null) => {
    const req = ++compareBaseReqRef.current
    setCompareBaseNum(baseNum)
    setCompareBaseError(null)
    if (baseNum === null) {
      setCompareBaseLoading(false)
      setCompareBaseVersion(null)
      return
    }
    setCompareBaseLoading(true)
    act(call('getEpicDesignVersion', epic.id, baseNum)).then((doc) => {
      if (req !== compareBaseReqRef.current) return
      setCompareBaseLoading(false)
      if (doc === undefined) {
        setCompareBaseVersion(null)
        setCompareBaseError(`Failed to load design version v${baseNum}.`)
        return
      }
      if (!doc) {
        setCompareBaseVersion(null)
        setCompareBaseError(`Design version v${baseNum} not found.`)
        return
      }
      setCompareBaseVersion(doc)
    }).catch((err) => {
      if (req !== compareBaseReqRef.current) return
      setCompareBaseLoading(false)
      setCompareBaseVersion(null)
      setCompareBaseError(err instanceof Error ? err.message : 'Failed to load design version.')
    })
  }

  const toggleCompareMode = () => {
    const next = !compareMode
    setCompareMode(next)
    if (next) {
      const target = selectedDesignVersionNum ?? designVersions[0]?.version
      if (target !== undefined) loadCompareBase(defaultBaseFor(target))
    } else {
      ++compareBaseReqRef.current
      setCompareBaseLoading(false)
      setCompareBaseError(null)
    }
  }

  const selectDesignVersion = (versionNum: number | null) => {
    setSelectedDesignVersionNum(versionNum)
    const target = versionNum ?? designVersions[0]?.version
    if (target !== undefined) {
      loadDesignVersion(target)
      if (compareMode) loadCompareBase(defaultBaseFor(target))
    }
  }

  const openDesignEditor = () => {
    const req = ++designEditReqRef.current
    setDesignEditError(null)
    if (designVersions.length === 0) {
      setDesignDraft(DESIGN_DOC_TEMPLATE)
      setDesignBaseline('')
      setDesignChangeNote('')
      setDesignEditing(true)
      return
    }
    const latestVersionNum = designVersions[0].version
    setDesignEditLoading(true)
    call('getEpicDesignVersion', epic.id, latestVersionNum).then((v) => {
      if (req !== designEditReqRef.current) return
      setDesignEditLoading(false)
      if (!v) {
        setDesignEditError(`Failed to load v${latestVersionNum} for editing.`)
        return
      }
      setDesignDraft(v.content)
      setDesignBaseline(v.content)
      setDesignChangeNote('')
      setDesignEditing(true)
    }).catch((err) => {
      if (req !== designEditReqRef.current) return
      setDesignEditLoading(false)
      setDesignEditError(err instanceof Error ? err.message : 'Failed to load design version for editing.')
    })
  }

  const cancelDesignEdit = () => {
    ++designEditReqRef.current
    setDesignEditing(false)
    setDesignEditLoading(false)
    setDesignDraft('')
    setDesignBaseline('')
    setDesignChangeNote('')
    setDesignEditError(null)
  }

  const saveDesignDoc = () => {
    if (designSaving || !designDraft.trim() || !designChangeNote.trim() || designDraft === designBaseline) return
    const req = ++designEditReqRef.current
    setDesignSaving(true)
    setDesignEditError(null)
    call('saveEpicDesign', epic.id, designDraft, designChangeNote.trim()).then((saved) => {
      if (req !== designEditReqRef.current) return
      setDesignSaving(false)
      if (!saved) {
        setDesignEditError('Failed to save design doc.')
        return
      }
      ++designListReqRef.current
      ++designVersionReqRef.current
      setDesignListLoading(false)
      setDesignListError(null)
      setDesignVersionLoading(false)
      const meta: EpicDesignVersionMeta = {
        version: saved.version,
        author: saved.author,
        session_id: saved.session_id,
        change_note: saved.change_note,
        created_at: saved.created_at,
      }
      setDesignVersions((prev) => [meta, ...prev.filter((v) => v.version !== saved.version)])
      setSelectedDesignVersionNum(saved.version)
      setSelectedDesignVersion(saved)
      setDesignVersionError(null)
      setDesignEditing(false)
      setDesignDraft('')
      setDesignBaseline('')
      setDesignChangeNote('')
      const listReq = designListReqRef.current
      act(call('listEpicDesignVersions', epic.id)).then((versions) => {
        if (listReq !== designListReqRef.current || !versions) return
        setDesignVersions(versions)
      })
    }).catch((err) => {
      if (req !== designEditReqRef.current) return
      setDesignSaving(false)
      setDesignEditError(err instanceof Error ? err.message : 'Failed to save design doc.')
    })
  }

  useEffect(() => {
    ++designEditReqRef.current
    setDesignEditing(false)
    setDesignEditLoading(false)
    setDesignDraft('')
    setDesignBaseline('')
    setDesignChangeNote('')
    setDesignSaving(false)
    setDesignEditError(null)
  }, [epic.id])

  useEffect(() => {
    const load = () => {
      act(call('getBreakdown', epic.id)).then((b) => b && setBd(b))
      act(call('listEpicAttachments', epic.id)).then((a) => a && setAttachments(a))
      act(call('listEpicArtifacts', epic.id)).then((a) => a && setArtifacts(a))
      act(call('listEpicSessions', epic.id)).then((s) => s && setSessions(s))
      const listReq = ++designListReqRef.current
      setDesignListLoading(true)
      setDesignListError(null)
      act(call('listEpicDesignVersions', epic.id)).then((versions) => {
        if (listReq !== designListReqRef.current) return
        setDesignListLoading(false)
        if (!versions) {
          setDesignListError('Failed to load design versions.')
          return
        }
        setDesignVersions(versions)
        if (versions.length === 0) {
          ++designVersionReqRef.current
          setSelectedDesignVersion(null)
          setDesignVersionError(null)
          return
        }
        const pinned = selectedDesignVersionNumRef.current
        const hasPinned = pinned !== null && versions.some((v) => v.version === pinned)
        if (pinned !== null && !hasPinned) setSelectedDesignVersionNum(null)
        const target = hasPinned ? pinned : versions[0].version
        loadDesignVersion(target)
      }).catch((err) => {
        if (listReq !== designListReqRef.current) return
        setDesignListLoading(false)
        setDesignListError(err instanceof Error ? err.message : 'Failed to load design versions.')
      })
    }
    load()
    return onPush((e) => {
      if (e.type === 'changed') load()
      if (e.type === 'breakdown' && e.epicId === epic.id) setBd((b) => ({ ...b, events: [...b.events, e.event] }))
    })
  }, [epic.id, act])

  const openSession = (id: number) => {
    const req = ++sessionReqRef.current
    setSelectedSessionId(id)
    setSelectedSession(null)
    setSessionError(null)
    setSessionLoading(true)
    act(call('getEpicSession', id)).then((detail) => {
      if (req !== sessionReqRef.current) return
      setSessionLoading(false)
      if (!detail) {
        setSessionError('Session not found.')
        return
      }
      setSelectedSession(detail)
    }).catch((err) => {
      if (req !== sessionReqRef.current) return
      setSessionLoading(false)
      setSessionError(err instanceof Error ? err.message : 'Failed to load session.')
    })
  }

  const closeSession = () => {
    ++sessionReqRef.current
    setSelectedSessionId(null)
    setSelectedSession(null)
    setSessionError(null)
    setSessionLoading(false)
  }

  const uploadEpicFiles = async (files: File[]) => {
    const added = await uploadFiles(act, files, (f) => call('addEpicAttachment', epic.id, f))
    if (added.length) setAttachments((cur) => [...cur, ...added])
  }
  const pickEpicFiles = async () => {
    const added = await act(call('pickEpicAttachments', epic.id))
    if (added?.length) setAttachments((cur) => [...cur, ...added])
  }
  const removeEpicAttachment = async (id: number) => {
    const ok = await act(call('deleteAttachment', id).then(() => true))
    if (ok) setAttachments((cur) => cur.filter((x) => x.id !== id))
  }
  const epicDrop = useFileDrop(uploadEpicFiles)
  const savedDraft = JSON.stringify(epic.draft)
  const prevSavedDraft = useRef(savedDraft)
  const proposedRef = useRef<HTMLElement>(null)
  const pendingReveal = useRef(false)
  useEffect(() => {
    const next: DraftTask[] | null = JSON.parse(savedDraft)
    setDraft(next) // a finished breakdown delivers a new draft; refetches don't reset edits
    if (savedDraft !== prevSavedDraft.current && next !== null) pendingReveal.current = true
    prevSavedDraft.current = savedDraft
  }, [savedDraft])
  useEffect(() => {
    if (!pendingReveal.current || bd.running || !draft) return
    pendingReveal.current = false
    setTab('tasks')
    proposedRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
  }, [bd.running, draft])

  const save = () => act(call('updateEpic', epic.id, { title, description, color }).then(() => true))
  async function saveAndClose() {
    if (await save()) onClose()
  }
  async function createContextTask() {
    setCreatingContextTask(true)
    setContextTaskError(null)
    try {
      if (dirty && !(await save())) return
      const id = await call('createEpicContextTask', epic.id)
      onClose()
      onOpenTask?.(id)
    } catch (error) {
      setContextTaskError(error instanceof Error ? error.message : String(error))
    } finally {
      setCreatingContextTask(false)
    }
  }
  async function breakDown() {
    if (dirty) await save() // the agent reads the saved description
    if (await act(call('startBreakdown', epic.id, harness, model, effort).then(() => true))) setTab('chat')
  }
  async function sendChat() {
    const message = chatMessage.trim()
    if (!message || sendingChat) return
    setSendingChat(true)
    try {
      if (dirty && !(await save())) return
      if (await act(call('sendEpicChat', epic.id, harness, model, message, effort).then(() => true))) { setChatMessage(''); setTab('chat') }
    } finally {
      setSendingChat(false)
    }
  }
  async function approve(start: boolean) {
    const ids = await act(call('approveDraft', epic.id, draft!, start, workflowId))
    if (ids) setDraft(null)
  }
  async function remove() {
    if (!confirm(`Delete epic "${epic.title}"? Its tasks stay on the board.`)) return
    if (await act(call('deleteEpic', epic.id).then(() => true))) onClose()
  }
  const setRow = (i: number, patch: Partial<DraftTask>) => setDraft(draft!.map((t, j) => (j === i ? { ...t, ...patch } : t)))
  const newTasks = draft?.filter((t) => t.title.trim()).length ?? 0
  const validWorkflow = (t: DraftTask) => t.workflow === undefined || workflows.some((w) => w.id === t.workflow)
  const invalidWorkflow = !!draft?.some((t) => t.title.trim() && !validWorkflow(t))
  const epicCards = tasks.filter((card) => card.epic_id === epic.id).sort((a, b) => a.number - b.number)
  const combined = epicCards.filter((card) => card.uses_epic_context && !card.archived_at && !columns.find((c) => c.id === card.column_id)?.is_done).at(-1)
  const unfinished = epicCards.filter((card) => card.finish_error)
  const cardNumbers = new Set(epicCards.map((card) => card.number))
  const invalidBlockers = !!draft?.some((t) => t.title.trim() && t.blockedByCards?.some((number) => !cardNumbers.has(number)))
  const columnName = (id: number) => columns.find((c) => c.id === id)?.name ?? '?'
  const removeRow = (i: number) => setDraft(draft!.filter((_, j) => j !== i).map((t) => ({
    ...t, blockedBy: t.blockedBy.filter((b) => b !== i).map((b) => (b > i ? b - 1 : b)) // keep indexes pointing at the same tasks
  })))
  useEffect(() => { if (!harness && harnesses[0]) setHarness(harnesses[0].id) }, [harness, harnesses]) // harnesses load async
  const h = harnesses.find((x) => x.id === harness)
  const reloadArtifacts = () => { void act(call('listEpicArtifacts', epic.id)).then((a) => a && setArtifacts(a)) }
  useEffect(() => { if (bd.question) setTab('chat') }, [bd.question])
  const tabs: { id: Tab; label: string; count?: number }[] = [
    { id: 'overview', label: 'Overview' },
    { id: 'chat', label: 'Chat', count: sessions.length },
    { id: 'design', label: 'Design', count: designVersions.length },
    ...(draft ? [{ id: 'tasks' as const, label: 'Proposed tasks', count: draft.length }] : []),
    { id: 'artifacts', label: 'Artifacts', count: artifacts.length }
  ]

  return (
    <Modal wide onClose={onClose} title={<span className="flex items-center gap-2"><span className="h-3 w-3 rounded-full" style={{ background: color }} />Epic: {epic.title}</span>}
      footer={<div className="flex min-w-0 flex-1 flex-col gap-2">
        {contextTaskError && (
          <div role="alert" className="max-h-24 overflow-y-auto break-words text-sm text-red-700 dark:text-red-300">
            {contextTaskError}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <button className="btn-danger" onClick={remove}>Delete epic</button>
          <div className="flex-1" />
          {combined && onOpenTask
            ? <button className="btn" onClick={() => { onClose(); onOpenTask(combined.id) }}
                title="The card that combines the epic branches and resolves merge conflicts">Open combined card</button>
            : <button className="btn" disabled={creatingContextTask || !epicCards.length} onClick={() => void createContextTask()}
                title="Queue a card that combines the epic branches and resolves merge conflicts">
                {creatingContextTask ? 'Creating combined card…' : 'Create combined card'}
              </button>}
          <button className="btn-primary" disabled={!dirty} onClick={saveAndClose}>Save</button>
        </div>
      </div>}>
      <nav className="-mx-4 -mt-4 mb-4 flex gap-4 overflow-x-auto border-b border-neutral-200 px-4 text-sm dark:border-neutral-800" role="tablist">
        {tabs.map((t) => (
          <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}
            className={`shrink-0 border-b-2 py-2 ${tab === t.id ? 'border-indigo-500 font-medium text-neutral-900 dark:text-neutral-100' : 'border-transparent text-neutral-500 hover:text-neutral-800 dark:hover:text-neutral-200'}`}>
            {t.label}{t.count ? <span className="ml-1 text-xs text-neutral-400">{t.count}</span> : null}
          </button>
        ))}
      </nav>
      <div role="tabpanel" hidden={tab !== 'overview'} className="flex flex-col gap-4">
        {unfinished.length > 0 && (
          <div role="status" className="flex flex-wrap items-center gap-2 rounded bg-red-50 p-2 text-sm text-red-700 dark:bg-red-950 dark:text-red-300">
            <span>{unfinished.length === 1 ? "1 card couldn't finish:" : `${unfinished.length} cards couldn't finish:`}</span>
            {unfinished.map((card) => (
              <button key={card.id} type="button" className="underline" title={card.finish_error ?? undefined}
                onClick={() => { onClose(); onOpenTask?.(card.id) }}>#{card.number} {card.title}</button>
            ))}
          </div>
        )}
        <div className="flex gap-3">
          <label className="flex-1">
            <span className="label">Title</span>
            <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          <label>
            <span className="label">Color</span>
            <input type="color" className="h-8 w-12 cursor-pointer rounded" value={color} onChange={(e) => setColor(e.target.value)} />
          </label>
        </div>
        <div {...epicDrop.dropProps}
          className={`flex flex-col gap-2 rounded-md transition-colors ${epicDrop.dragging ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30' : ''}`}>
          <label>
            <span className="label">Description</span>
            <textarea className="input h-40 overflow-y-hidden focus:overflow-y-auto" placeholder="What should this epic achieve? Goals, constraints, acceptance criteria…"
              value={description} onChange={(e) => setDescription(e.target.value)}
              onPaste={(e) => { const files = pastedFiles(e); if (files) void uploadEpicFiles(files) }} />
          </label>
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between">
              <span className="label mb-0">Attachments {attachments.length > 0 ? `(${attachments.length})` : ''}</span>
              <button type="button" className="btn px-2 py-0.5 text-xs" onClick={() => void pickEpicFiles()}>📎 Attach photo or doc</button>
            </div>
            {attachments.length > 0
              ? <AttachmentList attachments={attachments} onRemove={(id) => void removeEpicAttachment(id)} act={act} />
              : <p className="text-xs text-neutral-400">Drop files here or paste screenshots into Description.</p>}
          </div>
        </div>

        {epic.worktree_path && (
          <section className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
            <div className="mb-2 text-sm font-semibold">Combined worktree</div>
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <code className="min-w-0 flex-1 truncate text-xs text-neutral-500" title={epic.worktree_path}>{epic.worktree_path}</code>
              <button className="btn" onClick={() => act(call('openEpicWorktree', epic.id))}>Open worktree</button>
              <button className="btn" onClick={() => navigator.clipboard.writeText(epic.worktree_path!)}>Copy path</button>
              <button className="btn" onClick={() => {
                if (confirm('Remove the combined worktree? The task branches are kept.')) act(call('removeEpicWorktree', epic.id))
              }}>Remove worktree</button>
            </div>
            <p className="mt-1 text-xs text-neutral-500">All finished task branches merged into one folder. Made by an older version, which left out branches that conflicted: use the combined card instead.</p>
          </section>
        )}
      </div>
      <div role="tabpanel" hidden={tab !== 'chat'} className="flex flex-col gap-4">
        <section className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
          <h2 className="mb-2 text-sm font-semibold">Epic chat</h2>
          <div className="flex flex-wrap items-start gap-3">
            <label className="flex-1">
              <span className="label">Harness</span>
              <select className="input" value={harness} onChange={(e) => { setHarness(e.target.value); setModel(''); setEffort('') }}>
                {harnesses.map((x) => <option key={x.id} value={x.id}>{x.name}{x.path ? '' : ' (not installed)'}</option>)}
              </select>
            </label>
            <label className="flex-1">
              <span className="label">Model</span>
              <input className="input" list="epic-models" placeholder="Harness default" value={model} onChange={(e) => setModel(e.target.value)} />
              <datalist id="epic-models">{h?.models.map((m) => <option key={m} value={m} />)}</datalist>
            </label>
            <EffortSelect className="w-40" harness={h} model={model} value={effort} onChange={setEffort} />
            <div className="mt-5 flex gap-3">
              {bd.running
                ? <button className="btn" onClick={() => act(call('stopBreakdown', epic.id))}>■ Stop</button>
                : <button className="btn" disabled={!description.trim() || !!bd.question || sendingChat} onClick={breakDown}>Break down</button>}
            </div>
          </div>
          {bd.error && <div className="mt-2 rounded bg-red-50 p-2 text-sm whitespace-pre-wrap text-red-700 dark:bg-red-950 dark:text-red-300">{bd.error}</div>}
          {bd.question && (
            <div className="mt-2">
              <AnswerBox question={bd.question} target={{ kind: 'epic', id: epic.id }} act={act}
                onSend={(text, attachmentIds) => act(call('answerBreakdown', epic.id, text, attachmentIds).then(() => true))}
                onDiscard={() => act(call('stopBreakdown', epic.id))} />
            </div>
          )}
          {(bd.running || bd.events.length > 0) && (
            <details open={bd.mode === 'chat' || bd.running || !!bd.question} className="mt-2 overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
              <summary className="cursor-pointer px-3 py-1.5 text-xs">Session {bd.running ? '● live' : ''}</summary>
              <Transcript events={bd.events} live={bd.running} />
            </details>
          )}
          {!bd.question && (
            <form className="mt-2 flex flex-col items-end gap-2" onSubmit={(e) => { e.preventDefault(); void sendChat() }}>
              <textarea className="input" aria-label="Message to the epic agent" value={chatMessage}
                onChange={(e) => setChatMessage(e.target.value)} placeholder="Ask about the epic, update its description, or propose tickets…" />
              <button className="btn-primary" disabled={!chatMessage.trim() || !harness || bd.running || sendingChat}>
                {sendingChat ? 'Sending…' : bd.mode === 'chat' ? 'Send' : 'Start epic chat'}
              </button>
            </form>
          )}
        </section>

        <section ref={sessionsRef} className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-sm font-semibold">Sessions</span>
            {selectedSessionId !== null && (
              <button type="button" className="btn px-2 py-0.5 text-xs" onClick={closeSession}>← Back</button>
            )}
          </div>
          {selectedSessionId === null ? (
            sessions.length === 0 ? (
              <p className="text-xs text-neutral-500">No chat sessions yet</p>
            ) : (
              <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {sessions.map((s) => (
                  <li key={s.id}>
                    <button type="button" className="flex w-full items-center justify-between gap-3 py-2 text-left text-xs hover:bg-neutral-50 dark:hover:bg-neutral-900" onClick={() => openSession(s.id)}>
                      <span className="font-medium">{formatSessionMode(s.mode)}</span>
                      <span className="text-neutral-500">{formatSessionTime(s.started_at)}</span>
                      <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] dark:bg-neutral-800">{s.status}</span>
                      <span className="text-neutral-500">{s.event_count} events</span>
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : sessionLoading ? (
            <p className="text-xs text-neutral-500">Loading session…</p>
          ) : sessionError ? (
            <div className="rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{sessionError}</div>
          ) : selectedSession ? (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                <span className="font-medium text-neutral-800 dark:text-neutral-200">{formatSessionMode(selectedSession.mode)}</span>
                <span>{formatSessionTime(selectedSession.started_at)}</span>
                <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] text-neutral-700 dark:bg-neutral-800 dark:text-neutral-300">{selectedSession.status}</span>
              </div>
              <div className="overflow-hidden rounded-md border border-neutral-200 dark:border-neutral-800">
                <Transcript events={selectedSession.events} live={false} />
              </div>
              {selectedSession.artifacts.length > 0 && (
                <div className="flex flex-col gap-2">
                  <div className="text-xs font-semibold">Saved artifacts</div>
                  {selectedSession.artifacts.map((a) => (
                    <SessionArtifactView key={a.id} artifact={a} />
                  ))}
                </div>
              )}
            </div>
          ) : null}
        </section>
      </div>
      <div role="tabpanel" hidden={tab !== 'design'} className="flex flex-col gap-4">
        <section className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-sm font-semibold">Design</span>
            <div className="flex items-center gap-2">
              {!designEditing && !compareMode && !designListLoading && !designListError && (
                <button
                  type="button"
                  disabled={designEditLoading}
                  className="btn px-2 py-0.5 text-xs"
                  onClick={openDesignEditor}
                >
                  {designEditLoading ? 'Loading…' : designVersions.length === 0 ? 'Create design doc' : 'Edit'}
                </button>
              )}
              {!designEditing && designVersions.length > 0 && (
                <>
                  <button
                    type="button"
                    aria-pressed={compareMode}
                    className="btn px-2 py-0.5 text-xs"
                    onClick={toggleCompareMode}
                  >
                    Compare
                  </button>
                  {!compareMode && (
                    <button
                      type="button"
                      aria-pressed={showDesignSource}
                      className="btn px-2 py-0.5 text-xs"
                      onClick={() => setShowDesignSource((v) => !v)}
                    >
                      {showDesignSource ? 'Rendered' : 'Source'}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
          {designEditError && (
            <div className="mb-2 rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{designEditError}</div>
          )}
          {designEditing ? (
            <div className="flex flex-col gap-3">
              <p className="text-xs text-neutral-500">Saving creates a new version.</p>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <div className="flex flex-col gap-1">
                  <label htmlFor="design-doc-editor" className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                    Markdown
                  </label>
                  <textarea
                    id="design-doc-editor"
                    rows={12}
                    disabled={designSaving}
                    value={designDraft}
                    onChange={(e) => setDesignDraft(e.target.value)}
                    className="w-full rounded border border-neutral-300 bg-white p-2 font-mono text-xs disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-900"
                  />
                </div>
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">Preview</span>
                  <div className="min-h-[12rem] rounded border border-neutral-200 p-3 dark:border-neutral-800">
                    {designDraft.trim() ? (
                      <Markdown text={designDraft} />
                    ) : (
                      <p className="text-xs text-neutral-400">Nothing to preview</p>
                    )}
                  </div>
                </div>
              </div>
              <div className="flex flex-col gap-1">
                <label htmlFor="design-change-note" className="text-xs font-medium text-neutral-600 dark:text-neutral-400">
                  Change note
                </label>
                <input
                  id="design-change-note"
                  type="text"
                  disabled={designSaving}
                  value={designChangeNote}
                  onChange={(e) => setDesignChangeNote(e.target.value)}
                  placeholder="Briefly describe what changed"
                  className="w-full rounded border border-neutral-300 bg-white px-2.5 py-1.5 text-xs disabled:opacity-60 dark:border-neutral-700 dark:bg-neutral-900"
                />
              </div>
              <div className="flex items-center justify-end gap-2">
                <button type="button" className="btn px-3 py-1 text-xs" onClick={cancelDesignEdit} disabled={designSaving}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn-primary px-3 py-1 text-xs"
                  onClick={saveDesignDoc}
                  disabled={designSaving || !designDraft.trim() || !designChangeNote.trim() || designDraft === designBaseline}
                >
                  {designSaving ? 'Saving…' : 'Save'}
                </button>
              </div>
            </div>
          ) : designListLoading && designVersions.length === 0 ? (
            <p className="text-xs text-neutral-500">Loading design doc…</p>
          ) : designListError ? (
            <div className="rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{designListError}</div>
          ) : designVersions.length === 0 ? (
            <p className="text-xs text-neutral-500">No design doc yet</p>
          ) : (() => {
            const latestVersion = designVersions[0]
            const activeVersionNum = selectedDesignVersionNum ?? latestVersion.version
            const isOlder = activeVersionNum !== latestVersion.version
            const activeMeta = designVersions.find((v) => v.version === activeVersionNum) ?? latestVersion
            return (
              <div className="flex flex-col gap-3">
                {isOlder && (
                  <div className="flex items-center justify-between gap-2 rounded bg-amber-50 px-2.5 py-1.5 text-xs text-amber-800 dark:bg-amber-950/60 dark:text-amber-200">
                    <span>Viewing v{activeVersionNum} (not latest)</span>
                    <button type="button" className="btn px-2 py-0.5 text-xs" onClick={() => selectDesignVersion(null)}>
                      Back to latest (v{latestVersion.version})
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-neutral-500">
                  <span>
                    v{activeMeta.version} · by {activeMeta.author} · {formatSessionTime(activeMeta.created_at)}
                    {activeMeta.change_note ? ` · ${activeMeta.change_note}` : ''}
                  </span>
                  {activeMeta.author === 'agent' && activeMeta.session_id !== null && (
                    <button
                      type="button"
                      className="text-indigo-600 hover:underline dark:text-indigo-400"
                      onClick={() => {
                        openSession(activeMeta.session_id!)
                        setTab('chat')
                        sessionsRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' })
                      }}
                    >
                      View session
                    </button>
                  )}
                </div>

                {compareMode ? (() => {
                  const baseMeta = compareBaseNum !== null ? designVersions.find((v) => v.version === compareBaseNum) ?? null : null
                  const baseLabel = baseMeta ? `v${baseMeta.version}` : 'Empty document'
                  const baseContent = compareBaseNum === null ? '' : (compareBaseVersion?.content ?? '')
                  return (
                    <div className="flex flex-col gap-2">
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded bg-neutral-50 px-2.5 py-2 text-xs dark:bg-neutral-900">
                        <div className="flex flex-col gap-0.5">
                          <span className="font-semibold text-neutral-900 dark:text-neutral-100">
                            {baseLabel} → v{activeMeta.version}
                          </span>
                          <span className="text-neutral-500">
                            {baseMeta
                              ? `v${baseMeta.version} by ${baseMeta.author}${baseMeta.change_note ? ` (${baseMeta.change_note})` : ''}`
                              : 'Empty document'}
                            {' → '}
                            v{activeMeta.version} by {activeMeta.author}
                            {activeMeta.change_note ? ` (${activeMeta.change_note})` : ''}
                          </span>
                        </div>
                        <label className="flex items-center gap-1.5 text-xs text-neutral-600 dark:text-neutral-400">
                          <span>Base:</span>
                          <select
                            aria-label="Compare base version"
                            className="rounded border border-neutral-300 bg-white px-1.5 py-0.5 text-xs text-neutral-900 dark:border-neutral-700 dark:bg-neutral-800 dark:text-neutral-100"
                            value={compareBaseNum === null ? '' : String(compareBaseNum)}
                            onChange={(e) => loadCompareBase(e.target.value === '' ? null : Number(e.target.value))}
                          >
                            <option value="">Empty document</option>
                            {designVersions.map((v) => (
                              <option key={v.version} value={v.version}>
                                v{v.version} ({v.author}{v.change_note ? ` — ${v.change_note}` : ''})
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>

                      {designVersionLoading || compareBaseLoading ? (
                        <p className="text-xs text-neutral-500">Loading comparison…</p>
                      ) : designVersionError ? (
                        <div className="rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{designVersionError}</div>
                      ) : compareBaseError ? (
                        <div className="rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{compareBaseError}</div>
                      ) : selectedDesignVersion ? (() => {
                        const entries = diffLines(baseContent, selectedDesignVersion.content)
                        const hasChanges = entries.some((e) => e.kind !== 'unchanged')
                        if (!hasChanges) {
                          return <p className="rounded border border-neutral-200 p-3 text-xs text-neutral-500 dark:border-neutral-800">No changes</p>
                        }
                        return (
                          <div className="max-h-96 overflow-auto rounded border border-neutral-200 bg-white font-mono text-xs dark:border-neutral-800 dark:bg-neutral-950">
                            {entries.map((entry, idx) => {
                              const rowClass =
                                entry.kind === 'added'
                                  ? 'bg-green-50 text-green-900 dark:bg-green-950/60 dark:text-green-200'
                                  : entry.kind === 'removed'
                                    ? 'bg-red-50 text-red-900 dark:bg-red-950/60 dark:text-red-200'
                                    : 'text-neutral-700 dark:text-neutral-300'
                              const gutter = entry.kind === 'added' ? '+' : entry.kind === 'removed' ? '-' : ' '
                              return (
                                <div key={idx} className={`flex whitespace-pre px-2 py-0.5 ${rowClass}`}>
                                  <span className="w-4 shrink-0 select-none opacity-70">{gutter}</span>
                                  <span>{entry.text}</span>
                                </div>
                              )
                            })}
                          </div>
                        )
                      })() : null}
                    </div>
                  )
                })() : designVersionLoading ? (
                  <p className="text-xs text-neutral-500">Loading v{activeVersionNum}…</p>
                ) : designVersionError ? (
                  <div className="rounded bg-red-50 p-2 text-xs text-red-700 dark:bg-red-950 dark:text-red-300">{designVersionError}</div>
                ) : selectedDesignVersion ? (
                  showDesignSource ? (
                    <pre className="overflow-x-auto whitespace-pre-wrap rounded bg-neutral-50 p-3 font-mono text-xs dark:bg-neutral-900">
                      {selectedDesignVersion.content}
                    </pre>
                  ) : (
                    <div className="rounded border border-neutral-200 p-3 dark:border-neutral-800">
                      <Markdown text={selectedDesignVersion.content} />
                    </div>
                  )
                ) : null}

                <div className="border-t border-neutral-200 pt-2 dark:border-neutral-800">
                  <div className="mb-1 text-xs font-semibold text-neutral-600 dark:text-neutral-400">Versions</div>
                  <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
                    {designVersions.map((v) => {
                      const selected = v.version === activeVersionNum
                      return (
                        <li key={v.version}>
                          <button
                            type="button"
                            className={`flex w-full flex-wrap items-center justify-between gap-2 py-1.5 text-left text-xs hover:bg-neutral-50 dark:hover:bg-neutral-900 ${selected ? 'font-semibold text-neutral-900 dark:text-neutral-100' : 'text-neutral-600 dark:text-neutral-400'}`}
                            onClick={() => selectDesignVersion(v.version === latestVersion.version ? null : v.version)}
                          >
                            <span className="flex items-center gap-2">
                              <span>v{v.version}</span>
                              <span className="rounded bg-neutral-100 px-1.5 py-0.5 text-[11px] font-normal dark:bg-neutral-800">
                                {v.author === 'agent' ? 'Agent' : 'User'}
                              </span>
                              {v.change_note && <span className="font-normal text-neutral-500">{v.change_note}</span>}
                            </span>
                            <span className="font-normal text-neutral-500">{formatSessionTime(v.created_at)}</span>
                          </button>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              </div>
            )
          })()}
        </section>
      </div>
      <div role="tabpanel" hidden={tab !== 'tasks'} className="flex flex-col gap-4">
        {draft && (
          <section ref={proposedRef} data-proposed-tasks className="rounded-md border border-indigo-300 p-3 dark:border-indigo-800">
            <div className="mb-2 flex flex-wrap items-center gap-y-2">
              <span className="w-full flex-1 text-sm font-semibold max-md:basis-full">Proposed tasks ({draft.length})</span>
              <button className="btn mr-2" onClick={() => setDraft([...draft, { title: '', description: '', blockedBy: [] }])}>+ Add</button>
              <button className="btn mr-2" onClick={() => act(call('discardDraft', epic.id)).then(() => setDraft(null))}>Discard</button>
              {workflows.length > 1 && (
                <label className="mr-3 flex items-center gap-1 text-xs" title="Which workflow the approved tasks enter, unless a task has its own">
                  Workflow
                  <select className="input" aria-label="Workflow" value={workflowId ?? ''} onChange={(e) => setWorkflowId(e.target.value ? Number(e.target.value) : null)}>
                    {orderedWorkflows(workflows, columns).map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                </label>
              )}
              <button className="btn-primary" disabled={invalidWorkflow || invalidBlockers} onClick={() => approve(true)}>Create &amp; start {newTasks} {newTasks === 1 ? 'task' : 'tasks'}</button>
              <button className="btn" disabled={invalidWorkflow || invalidBlockers} title="Nothing starts until you move the cards"
                onClick={() => approve(false)}>Create in Backlog</button>
            </div>
            <ol className="flex flex-col gap-2">
              {draft.map((t, i) => (
                <li key={i} className="rounded-md border border-neutral-200 p-2 dark:border-neutral-800">
                  <div className="flex items-center gap-2">
                    <span className="w-6 text-right text-xs text-neutral-500">{i + 1}.</span>
                    <input className="input" value={t.title} placeholder="Task title" onChange={(e) => setRow(i, { title: e.target.value })} />
                    <button className="text-neutral-500 hover:text-red-600" title="Remove" onClick={() => removeRow(i)}>✕</button>
                  </div>
                  <DraftTaskDescription value={t.description} onChange={(description) => setRow(i, { description })} />
                  {(workflows.length > 1 || t.workflow !== undefined) && (
                    <label className="mt-1 flex items-center gap-2 text-xs text-neutral-500">
                      Workflow
                      <select className="input w-auto" aria-label={`Task ${i + 1} workflow`} value={t.workflow ?? ''}
                        onChange={(e) => setRow(i, { workflow: e.target.value ? Number(e.target.value) : undefined })}>
                        <option value="">Same as above{workflowId !== null ? ` (${workflows.find((w) => w.id === workflowId)?.name ?? '?'})` : ''}</option>
                        {!validWorkflow(t) && <option value={t.workflow}>Unavailable: {t.workflow}</option>}
                        {orderedWorkflows(workflows, columns).map((w) => <option key={w.id} value={w.id}>{w.name} → {columnName(w.entry_column_id)}</option>)}
                      </select>
                      {!validWorkflow(t) && <span role="alert" className="text-red-600 dark:text-red-400">This board doesn't have this workflow. Choose another.</span>}
                    </label>
                  )}
                  {i > 0 && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-neutral-500">
                      Blocked by:
                      {draft.slice(0, i).map((b, j) => (
                        <label key={j} className="flex items-center gap-1">
                          <input type="checkbox" checked={t.blockedBy.includes(j)}
                            onChange={(e) => setRow(i, { blockedBy: e.target.checked ? [...t.blockedBy, j] : t.blockedBy.filter((x) => x !== j) })} />
                          {j + 1}. {b.title.slice(0, 30) || '…'}
                        </label>
                      ))}
                    </div>
                  )}
                  {(epicCards.length > 0 || !!t.blockedByCards?.length) && (
                    <details className="mt-1 text-xs text-neutral-500" open={t.blockedByCards?.length ? true : undefined}>
                      <summary className="cursor-pointer">Existing blockers ({t.blockedByCards?.length ?? 0})</summary>
                      <div className="mt-1 flex flex-wrap gap-2">
                        {[...cardNumbers, ...(t.blockedByCards ?? []).filter((number) => !cardNumbers.has(number))].map((number) => {
                          const card = epicCards.find((candidate) => candidate.number === number)
                          const selected = t.blockedByCards ?? []
                          return (
                            <label key={number} className="flex items-center gap-1">
                              <input type="checkbox" checked={selected.includes(number)} onChange={(e) => setRow(i, {
                                blockedByCards: e.target.checked ? [...selected, number] : selected.filter((n) => n !== number)
                              })} />
                              #{number} {card?.title ?? 'Unavailable'}
                            </label>
                          )
                        })}
                      </div>
                    </details>
                  )}
                </li>
              ))}
            </ol>
          </section>
        )}
      </div>
      <div role="tabpanel" hidden={tab !== 'artifacts'}>
        <EpicArtifacts epicId={epic.id} artifacts={artifacts} act={act} reload={reloadArtifacts} />
      </div>
    </Modal>
  )
}

/** Auto-sized task description so proposed-task textareas never capture wheel/touch scroll inside the modal. */
function DraftTaskDescription({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el || (typeof CSS !== 'undefined' && CSS.supports?.('field-sizing', 'content'))) return
    el.style.height = 'auto'
    if (el.scrollHeight > 0) el.style.height = `${el.scrollHeight}px`
  }, [value])
  return (
    <textarea
      ref={ref}
      rows={3}
      className="input mt-1 field-sizing-content min-h-16 resize-none overflow-hidden text-xs"
      value={value}
      placeholder="Description"
      onChange={(e) => onChange(e.target.value)}
    />
  )
}

function formatSessionMode(mode: string): string {
  if (mode === 'brainstorm') return 'Brainstorm'
  if (mode === 'breakdown') return 'Breakdown'
  return mode
}

function formatSessionTime(ts: string): string {
  const iso = ts.includes('T') ? ts : ts.replace(' ', 'T') + (ts.endsWith('Z') ? '' : 'Z')
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? ts : d.toLocaleString()
}

function formatTasksJson(content: string): string {
  try {
    return JSON.stringify(JSON.parse(content), null, 2)
  } catch {
    return content
  }
}

function SessionArtifactView({ artifact }: { artifact: EpicSessionArtifact }) {
  return (
    <div className="rounded border border-neutral-200 p-2 dark:border-neutral-800">
      <div className="mb-1 flex items-center justify-between text-xs text-neutral-500">
        <span className="font-mono font-medium text-neutral-700 dark:text-neutral-300">{artifact.name}</span>
        <span>{formatSessionTime(artifact.created_at)}</span>
      </div>
      {artifact.name === 'epic.md' ? (
        <Markdown text={artifact.content} />
      ) : (
        <pre className="overflow-x-auto rounded bg-neutral-50 p-2 text-xs dark:bg-neutral-900">
          {artifact.name === 'tasks.json' ? formatTasksJson(artifact.content) : artifact.content}
        </pre>
      )}
    </div>
  )
}
