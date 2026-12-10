import { useState, type ReactNode } from 'react'
import type {
  HarnessInfo,
  InboxItem,
  OverviewItem,
  OverviewResponse,
  OverviewTaskItem
} from '../../shared/types'
import { AnswerBox } from './AnswerBox'
import { call, type Act } from './api'
import { ATTENTION, TONE, type Tone } from './status'
import { Pill } from './StatusBadge'
import { Composer } from './TaskDialog'

const key = (i: OverviewItem) => `${i.kind}-${i.id}`
/** A short preview of Markdown: no heading marks or emphasis, blank lines collapsed. */
const plain = (md: string) =>
  md.replace(/^#+\s*/gm, '').replace(/[*_`]/g, '').replace(/\n{2,}/g, '\n').trim()

const attentionOf = (i: OverviewItem) => (i.kind === 'task' ? i.task.attention : i.epic.attention)

/** One visible group: hidden entirely when it has no rows. */
function Section({ title, count, tone, children }: {
  title: string
  count: number
  tone: Tone
  children: ReactNode
}) {
  if (!count) return null
  return (
    <section>
      <h2 className={`mb-2 text-xs font-semibold tracking-wide uppercase ${TONE[tone].text}`}>
        {title} · {count}
      </h2>
      <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {children}
      </ul>
    </section>
  )
}

interface Props {
  overview: OverviewResponse
  /** Attention details (pending questions, failure summaries) that only the inbox query knows. */
  details: InboxItem[]
  harnesses?: HarnessInfo[]
  act: Act
  onOpen: (item: OverviewItem) => void
}

/**
 * The Overview: everything happening across boards, in the order it matters. Needs you and the
 * attention sections come first; running cards and active epics follow. Attention items are never repeated.
 */
export function Overview({ overview, details, harnesses = [], act, onOpen }: Props) {
  const [answering, setAnswering] = useState<string | null>(null)
  const [steering, setSteering] = useState<string | null>(null)

  const attentionItems = overview.items.filter((i) => attentionOf(i) !== null)
  const needsYou = attentionItems.filter((i) => attentionOf(i) === 'question')
  const failed = attentionItems.filter((i) => attentionOf(i) === 'failed')
  const finished = attentionItems.filter((i) => attentionOf(i) === 'done')
  const running = overview.items.filter(
    (i): i is OverviewTaskItem =>
      i.kind === 'task' &&
      attentionOf(i) === null &&
      (i.status === 'running' || i.status === 'queued')
  )
  // An epic waiting on the user already has a row above: don't show it twice.
  const attentionEpicIds = new Set(
    attentionItems.filter((i) => i.kind === 'epic').map((i) => i.id)
  )
  const activeEpics = overview.activeEpics.filter(
    (e) => e.status !== 'done' && !attentionEpicIds.has(e.id)
  )

  const detailOf = (i: OverviewItem) => {
    const detail = details.find((d) => d.kind === i.kind && d.id === i.id)?.detail
    if (detail) return detail
    if (i.kind === 'task') {
      if (i.task.attention === 'question') return i.runs.find((r) => r.question)?.question ?? null
      if (i.task.attention === 'failed') return i.runs.find((r) => r.summary)?.summary ?? null
    }
    return null
  }

  const dismiss = (i: OverviewItem) =>
    act(call(i.kind === 'task' ? 'seenTask' : 'seenEpic', i.id))

  const empty = !needsYou.length && !running.length && !activeEpics.length && !failed.length && !finished.length
  if (empty) {
    return <div className="m-auto text-sm text-neutral-500">Nothing running and nothing needs you.</div>
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
        <h1 className="text-lg font-semibold">Overview</h1>

        <Section title="Needs you" count={needsYou.length} tone={ATTENTION.question.tone}>
          {needsYou.map((i) => {
            const detail = detailOf(i)
            const canAnswer = detail !== null
            const open = answering === key(i)
            return (
              <li key={key(i)} className="flex flex-col gap-2 p-3">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <button className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={() => onOpen(i)}>
                      {i.title}
                    </button>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                      {i.kind === 'epic' && <Pill tone="neutral" label="Epic" />}
                      <span className="truncate">
                        {i.board.name}{i.section ? ` · ${i.section.name}` : ''}
                      </span>
                    </div>
                    {detail && !open && (
                      <p className="mt-1.5 line-clamp-2 text-sm whitespace-pre-line text-neutral-600 dark:text-neutral-400">{plain(detail)}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {canAnswer && !open && (
                      <button className="btn-primary" onClick={() => setAnswering(key(i))}>Answer</button>
                    )}
                    <button className="btn" onClick={() => onOpen(i)}>Open</button>
                  </div>
                </div>
                {canAnswer && open && (
                  <AnswerBox question={detail}
                    onDiscard={() => setAnswering(null)} discardLabel="Cancel"
                    onSend={async (text) => {
                      const sent = await act(call(i.kind === 'task' ? 'answerQuestion' : 'answerBreakdown', i.id, text).then(() => true))
                      if (sent) setAnswering(null)
                      return sent
                    }} />
                )}
              </li>
            )
          })}
        </Section>

        <Section title="Running" count={running.length} tone="running">
          {running.map((i) => {
            const open = steering === key(i)
            const agent = harnesses.find((h) => h.id === (i.task.harness || i.section?.trigger?.harness))?.name ?? 'the default agent'
            return (
              <li key={key(i)} className="flex flex-col gap-2 p-3">
                <div className="flex items-start gap-3">
                  <div className="min-w-0 flex-1">
                    <button className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={() => onOpen(i)}>
                      {i.title}
                    </button>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                      <Pill tone={i.status === 'running' ? 'running' : 'neutral'} label={i.status === 'running' ? 'Running' : 'Queued'} />
                      <span className="truncate">
                        {i.board.name}{i.section ? ` · ${i.section.name}` : ''}
                      </span>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button className="btn" onClick={() => onOpen(i)}>Open</button>
                    <button className="btn" onClick={() => act(call('stopTask', i.id))}>Stop</button>
                    <button className="btn" aria-expanded={open} onClick={() => setSteering(open ? null : key(i))}>Steer</button>
                  </div>
                </div>
                {open && (
                  <Composer task={i.task} question={null} hasSession={i.runs.length > 0} agent={agent} act={act}
                    onSent={() => setSteering(null)} />
                )}
              </li>
            )
          })}
        </Section>

        <Section title="Active epics" count={activeEpics.length} tone="neutral">
          {activeEpics.map((e) => (
            <li key={key(e)} className="flex flex-col gap-2 p-3">
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <button className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={() => onOpen(e)}>
                    {e.title}
                  </button>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                    {e.live && <Pill tone="running" label="Session running" />}
                    <span className="truncate">{e.board.name} · {e.done}/{e.total}</span>
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <button className="btn" onClick={() => onOpen(e)}>Open</button>
                  {e.live && <button className="btn" onClick={() => act(call('stopBreakdown', e.id))}>Stop</button>}
                </div>
              </div>
            </li>
          ))}
        </Section>

        <Section title="Failed" count={failed.length} tone={ATTENTION.failed.tone}>
          {failed.map((i) => {
            const detail = detailOf(i)
            return (
              <li key={key(i)} className="flex items-start gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <button className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={() => onOpen(i)}>
                    {i.title}
                  </button>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                    {i.kind === 'epic' && <Pill tone="neutral" label="Epic" />}
                    <span className="truncate">
                      {i.board.name}{i.section ? ` · ${i.section.name}` : ''}
                    </span>
                  </div>
                  {detail && (
                    <p className="mt-1.5 line-clamp-2 text-sm whitespace-pre-line text-neutral-600 dark:text-neutral-400">{plain(detail)}</p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {i.kind === 'task' && (
                    <button className="btn" onClick={() => act(call('retryTask', i.id))}>Run again</button>
                  )}
                  <button className="btn" onClick={() => onOpen(i)}>Open</button>
                  <button className="btn-ghost" title="Remove from the Overview" onClick={() => dismiss(i)}>Dismiss</button>
                </div>
              </li>
            )
          })}
        </Section>

        <Section title="Finished" count={finished.length} tone={ATTENTION.done.tone}>
          {finished.map((i) => (
            <li key={key(i)} className="flex items-start gap-3 p-3">
              <div className="min-w-0 flex-1">
                <button className="block max-w-full truncate text-left text-sm font-medium hover:underline" onClick={() => onOpen(i)}>
                  {i.title}
                </button>
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                  {i.kind === 'epic' && <Pill tone="neutral" label="Epic" />}
                  <span className="truncate">
                    {i.board.name}{i.section ? ` · ${i.section.name}` : ''}
                  </span>
                </div>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <button className="btn" onClick={() => onOpen(i)}>Open</button>
                <button className="btn-ghost" title="Remove from the Overview" onClick={() => dismiss(i)}>Dismiss</button>
              </div>
            </li>
          ))}
        </Section>
      </div>
    </div>
  )
}
