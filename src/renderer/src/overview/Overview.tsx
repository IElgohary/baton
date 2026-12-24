import { useState, type ReactNode } from 'react'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import type { OverviewEpicItem, OverviewItem, OverviewResponse, OverviewSection, OverviewTaskItem } from '../../../shared/overview/types'
import { AnswerBox } from '../execution/AnswerBox'
import { call, type Act } from '../app/api'
import { ATTENTION } from '../board/status'
import { TONE, type Tone } from '../ui/tones'
import { Pill } from '../ui/Pill'
import { Composer } from '../execution/Composer'

const key = (i: OverviewItem) => `${i.kind}-${i.id}`
/** A short preview of Markdown: no heading marks or emphasis, blank lines collapsed. */
const plain = (md: string) =>
  md.replace(/^#+\s*/gm, '').replace(/[*_`]/g, '').replace(/\n{2,}/g, '\n').trim()

export type OverviewAction = 'answer' | 'dismiss' | 'open' | 'retry' | 'resume' | 'stop'

/**
 * The existing API call behind an Overview row action, or null when the action never leaves the renderer.
 * A card and an epic answer with their own call, and only a card can be run again; Open is routed through the
 * shell (`resolveOverviewOpen` in App.tsx), so it makes no IPC call at all. Dismiss is explicit: it clears the
 * attention mark whatever it is, unlike merely opening the card.
 */
export function overviewAction(
  action: OverviewAction,
  item: Pick<OverviewItem, 'kind' | 'id'>,
  text?: string,
  attachmentIds?: number[],
): Promise<unknown> | null {
  const task = item.kind === 'task'
  if (action === 'stop') return task ? call('stopTask', item.id) : call('stopBreakdown', item.id)
  if (action === 'resume') return task ? call('resumeBlockedTask', item.id) : null
  if (action === 'retry') return task ? call('retryTask', item.id) : null
  if (action === 'dismiss') return task ? call('dismissTask', item.id) : call('dismissEpic', item.id)
  if (action === 'answer' && text !== undefined) {
    return task ? call('answerQuestion', item.id, text, ...(attachmentIds ? [attachmentIds] : [])) : call('answerBreakdown', item.id, text, ...(attachmentIds ? [attachmentIds] : []))
  }
  return null
}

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
      <ul className="space-y-3">
        {children}
      </ul>
    </section>
  )
}

/** Group rows by board identity, retaining their original order within each board. */
function groupRows<T extends OverviewItem>(items: T[], render: (item: T) => ReactNode) {
  const groups = new Map<number, { name: string; items: T[] }>()
  for (const item of items) {
    let group = groups.get(item.board.id)
    if (!group) {
      group = { name: item.board.name, items: [] }
      groups.set(item.board.id, group)
    }
    group.items.push(item)
  }
  return [...groups].map(([id, group]) => (
    <li key={id}>
      <h3 className="mb-1 text-xs font-semibold text-neutral-600 dark:text-neutral-400">{group.name}</h3>
      <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {group.items.map(render)}
      </ul>
    </li>
  ))
}

interface Props {
  /** The complete Overview: every grouped row plus the boards they belong to. */
  overview: OverviewResponse
  harnesses?: HarnessInfo[]
  act: Act
  onOpen: (item: OverviewItem) => void
}

/**
 * The Overview: everything happening across boards, in the order it matters. Needs you and the
 * attention sections come first; running cards and active epics follow. Every item is in exactly one
 * section, so attention rows never repeat under Running or Active epics.
 */
export function Overview({ overview, harnesses = [], act, onOpen }: Props) {
  const [answering, setAnswering] = useState<string | null>(null)
  const [steering, setSteering] = useState<string | null>(null)

  const bySection = (section: OverviewSection) => overview.items.filter((i) => i.section === section)
  const needsYou = bySection('needs')
  const running = bySection('running').filter((i): i is OverviewTaskItem => i.kind === 'task')
  const activeEpics = bySection('active').filter((i): i is OverviewEpicItem => i.kind === 'epic')
  const failed = bySection('failed')
  const finished = bySection('finished')

  /** A row's board, plus the card's column when it has one. */
  const where = (i: OverviewItem) => [i.board.name, i.kind === 'task' ? `#${i.task.number}` : null, i.column?.name].filter(Boolean).join(' · ')

  /**
   * Run a row action: every action but Open is exactly one existing API call. Open never leaves the renderer —
   * the shell (App.tsx) switches board and opens the card or epic — so it routes through `onOpen` instead.
   */
  const run = (action: OverviewAction, i: OverviewItem, text?: string) => {
    const dispatch = overviewAction(action, i, text)
    if (dispatch) void act(dispatch)
    else if (action === 'open') onOpen(i)
  }

  /** Answer a waiting question and report whether it went through, so the box stays open on failure. */
  const answer = async (i: OverviewItem, text: string, attachmentIds: number[]) => {
    const dispatch = overviewAction('answer', i, text, attachmentIds)
    return dispatch ? await act(dispatch.then(() => true)) : false
  }

  const detailOf = (i: OverviewItem) => {
    if (i.detail) return i.detail
    if (i.kind === 'task') {
      if (i.attention === 'question') return i.runs.find((r) => r.question)?.question ?? null
      if (i.attention === 'failed') return i.runs.find((r) => r.summary)?.summary ?? null
    }
    return null
  }

  const dismiss = (i: OverviewItem) => run('dismiss', i)

  const empty = !needsYou.length && !running.length && !activeEpics.length && !failed.length && !finished.length
  if (empty) {
    return <div className="m-auto text-sm text-neutral-500">Nothing running and nothing needs you.</div>
  }

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 p-3 md:p-6">
        <h1 className="text-lg font-semibold">Overview</h1>

        <Section title="Needs you" count={needsYou.length} tone={ATTENTION.question.tone}>
          {groupRows(needsYou, (i) => {
            const detail = detailOf(i)
            const canAnswer = i.attention === 'question' && detail !== null
            const open = answering === key(i)
            return (
              <li key={key(i)} className="flex flex-col gap-2 p-3">
                <div className="flex flex-col gap-3 md:flex-row md:items-start">
                  <div className="min-w-0 flex-1">
                    <button className="block max-w-full break-words text-left text-base font-medium md:truncate md:text-sm hover:underline" onClick={() => onOpen(i)}>
                      {i.title}
                    </button>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                      {i.kind === 'epic' && <Pill tone="neutral" label="Epic" />}
                      <span className="truncate">{where(i)}</span>
                    </div>
                    {detail && !open && (
                      <p className="mt-1.5 line-clamp-2 text-sm whitespace-pre-line text-neutral-600 dark:text-neutral-400">{plain(detail)}</p>
                    )}
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {canAnswer && !open && (
                      <button className="btn-primary" onClick={() => setAnswering(key(i))}>Answer</button>
                    )}
                    {i.kind === 'task' && i.attention === 'blocked' && <button className="btn-primary" onClick={() => run('resume', i)}>Resume</button>}
                    <button className="btn" onClick={() => run('open', i)}>Open</button>
                    <button className="btn-ghost" title="Remove from the Overview" onClick={() => dismiss(i)}>Dismiss</button>
                  </div>
                </div>
                {canAnswer && open && (
                  <AnswerBox question={detail} target={{ kind: i.kind, id: i.id }} act={act}
                    onDiscard={() => setAnswering(null)} discardLabel="Cancel"
                    onSend={async (text, attachmentIds) => {
                      const sent = await answer(i, text, attachmentIds)
                      if (sent) setAnswering(null)
                      return sent
                    }} />
                )}
              </li>
            )
          })}
        </Section>

        <Section title="Running" count={running.length} tone="running">
          {groupRows(running, (i) => {
            const open = steering === key(i)
            const agent = harnesses.find((h) => h.id === (i.task.harness || i.column?.trigger?.harness))?.name ?? 'the default agent'
            return (
              <li key={key(i)} className="flex flex-col gap-2 p-3">
                <div className="flex flex-col gap-3 md:flex-row md:items-start">
                  <div className="min-w-0 flex-1">
                    <button className="block max-w-full break-words text-left text-base font-medium md:truncate md:text-sm hover:underline" onClick={() => onOpen(i)}>
                      {i.title}
                    </button>
                    <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                      <Pill tone={i.status === 'running' ? 'running' : 'neutral'} label={i.status === 'running' ? 'Running' : 'Queued'} />
                      <span className="truncate">{where(i)}</span>
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <button className="btn" onClick={() => run('open', i)}>Open</button>
                    <button className="btn" onClick={() => run('stop', i)}>Stop</button>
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
          {groupRows(activeEpics, (e) => (
            <li key={key(e)} className="flex flex-col gap-2 p-3">
              <div className="flex flex-col gap-3 md:flex-row md:items-start">
                <div className="min-w-0 flex-1">
                  <button className="block max-w-full break-words text-left text-base font-medium md:truncate md:text-sm hover:underline" onClick={() => onOpen(e)}>
                    {e.title}
                  </button>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                    {e.live && <Pill tone="running" label="Session running" />}
                    <span className="truncate">{e.board.name} · {e.done}/{e.total}</span>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  <button className="btn" onClick={() => run('open', e)}>Open</button>
                  {e.live && <button className="btn" onClick={() => run('stop', e)}>Stop</button>}
                </div>
              </div>
            </li>
          ))}
        </Section>

        <Section title="Failed" count={failed.length} tone={ATTENTION.failed.tone}>
          {groupRows(failed, (i) => {
            const detail = detailOf(i)
            return (
              <li key={key(i)} className="flex flex-col gap-3 p-3 md:flex-row md:items-start">
                <div className="min-w-0 flex-1">
                  <button className="block max-w-full break-words text-left text-base font-medium md:truncate md:text-sm hover:underline" onClick={() => onOpen(i)}>
                    {i.title}
                  </button>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                    {i.kind === 'epic' && <Pill tone="neutral" label="Epic" />}
                    <span className="truncate">{where(i)}</span>
                  </div>
                  {detail && (
                    <p className="mt-1.5 line-clamp-2 text-sm whitespace-pre-line text-neutral-600 dark:text-neutral-400">{plain(detail)}</p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                  {i.kind === 'task' && (
                    <button className="btn" onClick={() => run('retry', i)}>Run again</button>
                  )}
                  <button className="btn" onClick={() => run('open', i)}>Open</button>
                  <button className="btn-ghost" title="Remove from the Overview" onClick={() => dismiss(i)}>Dismiss</button>
                </div>
              </li>
            )
          })}
        </Section>

        <Section title="Finished" count={finished.length} tone={ATTENTION.done.tone}>
          {groupRows(finished, (i) => (
            <li key={key(i)} className="flex flex-col gap-3 p-3 md:flex-row md:items-start">
              <div className="min-w-0 flex-1">
                <button className="block max-w-full break-words text-left text-base font-medium md:truncate md:text-sm hover:underline" onClick={() => onOpen(i)}>
                  {i.title}
                </button>
                <div className="mt-0.5 flex items-center gap-1.5 text-xs text-neutral-500">
                  {i.kind === 'epic' && <Pill tone="neutral" label="Epic" />}
                  <span className="truncate">{where(i)}</span>
                </div>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <button className="btn" onClick={() => run('open', i)}>Open</button>
                <button className="btn-ghost" title="Remove from the Overview" onClick={() => dismiss(i)}>Dismiss</button>
              </div>
            </li>
          ))}
        </Section>
      </div>
    </div>
  )
}
