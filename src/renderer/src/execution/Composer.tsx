import { useState } from 'react'
import type { Task } from '../../../shared/board/types'
import type { Attachment } from '../../../shared/attachments/types'
import { call, type Act } from '../app/api'
import { AttachmentList, pastedFiles, uploadFiles, useFileDrop } from '../attachments/Attachments'
import { Markdown } from '../ui/Markdown'
import { composerCall, composerModes, MODE_LABEL, type ComposerMode } from './composer-modes'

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
