import { useState } from 'react'
import type { Attention, InboxItem } from '../../shared/types'
import { AnswerBox } from './AnswerBox'
import { call, type Act } from './api'
import { ATTENTION, TONE } from './status'
import { Pill } from './StatusBadge'

const GROUPS: { attention: Attention; title: string }[] = [
  { attention: 'question', title: 'Waiting for your answer' },
  { attention: 'blocked', title: 'Environment blocked' },
  { attention: 'failed', title: 'Failed' },
  { attention: 'done', title: 'Finished' }
]

const key = (i: InboxItem) => `${i.kind}-${i.id}`

/** The blocked row's explicit Resume action (exported so its IPC call can be tested without a DOM). */
export function resumeBlockedInboxItem(item: InboxItem, act: Act) {
  return act(call('resumeBlockedTask', item.id))
}
/** A short preview of Markdown: no heading marks or emphasis, blank lines collapsed. */
const plain = (md: string) => md.replace(/^#+\s*/gm, '').replace(/[*_`]/g, '').replace(/\n{2,}/g, '\n').trim()

/** Everything waiting on the user, across boards, with the action right on the row. */
export function Inbox({ items, act, onOpen }: { items: InboxItem[]; act: Act; onOpen: (item: InboxItem) => void }) {
  const [answering, setAnswering] = useState<string | null>(null)
  if (!items.length) {
    return <div className="m-auto text-sm text-neutral-500">Nothing needs you right now.</div>
  }
  const dismiss = (i: InboxItem) => act(call(i.kind === 'task' ? 'seenTask' : 'seenEpic', i.id))

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto flex max-w-3xl flex-col gap-6 p-6">
        <h1 className="text-lg font-semibold">Inbox</h1>
        {GROUPS.map(({ attention, title }) => {
          const group = items.filter((i) => i.attention === attention)
          if (!group.length) return null
          return (
            <section key={attention}>
              <h2 className={`mb-2 text-xs font-semibold tracking-wide uppercase ${TONE[ATTENTION[attention].tone].text}`}>
                {title} · {group.length}
              </h2>
              <ul className="divide-y divide-neutral-200 rounded-lg border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
                {group.map((i) => {
                  const canAnswer = i.attention === 'question' && i.detail !== null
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
                              {[i.board_name, i.kind === 'task' && i.number != null ? `#${i.number}` : null, i.column_name]
                                .filter(Boolean).join(' · ')}
                            </span>
                          </div>
                          {i.detail && answering !== key(i) && (
                            <p className="mt-1.5 line-clamp-2 text-sm whitespace-pre-line text-neutral-600 dark:text-neutral-400">{plain(i.detail)}</p>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {canAnswer && answering !== key(i) && (
                            <button className="btn-primary" onClick={() => setAnswering(key(i))}>Answer</button>
                          )}
                          {i.kind === 'task' && i.attention === 'failed' && (
                            <button className="btn" onClick={() => act(call('retryTask', i.id))}>Run again</button>
                          )}
                          {i.kind === 'task' && i.attention === 'blocked' && (
                            <button className="btn-primary" title="Rerun preflight first, then continue this step"
                              onClick={() => void resumeBlockedInboxItem(i, act)}>Resume</button>
                          )}
                          <button className="btn" onClick={() => onOpen(i)}>Open</button>
                          {i.attention !== 'question' && (
                            <button className="btn-ghost" title="Remove from the inbox" onClick={() => dismiss(i)}>Dismiss</button>
                          )}
                        </div>
                      </div>
                      {canAnswer && answering === key(i) && (
                        <AnswerBox question={i.detail!}
                          target={{ kind: i.kind, id: i.id }} act={act}
                          onDiscard={() => setAnswering(null)} discardLabel="Cancel"
                          onSend={async (text, attachmentIds) => {
                            const method = i.kind === 'task' ? 'answerQuestion' : 'answerBreakdown'
                            const sent = await act(call(method, i.id, text, attachmentIds).then(() => true))
                            if (sent) setAnswering(null)
                            return sent
                          }} />
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )
        })}
      </div>
    </div>
  )
}
