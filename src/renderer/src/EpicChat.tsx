import { useState } from 'react'
import type { Attachment, Breakdown } from '../../shared/types'
import { call, type Act } from './api'
import { AttachmentList, pastedFiles, uploadFiles, useFileDrop } from './Attachments'
import { Markdown } from './Markdown'

const IS_MAC = typeof navigator !== 'undefined' && navigator.userAgent.includes('Mac')

/**
 * The message box of an epic's chat, the same as a card's: answers a question, or continues the last session
 * ("follow up") with a new message. Hidden while a session is running and before there is any chat to continue.
 */
export function EpicComposer({ epicId, bd, agent, act, onSent }: {
  epicId: number; bd: Breakdown; agent: string; act: Act; onSent?: () => void
}) {
  const [text, setText] = useState('')
  const [staged, setStaged] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const answering = bd.question !== null

  const stageFiles = async (files: File[]) => {
    const added = await uploadFiles(act, files, (f) => call('stageAttachment', 'epic', epicId, f))
    if (added.length) setStaged((cur) => [...cur, ...added])
  }
  const pickStaged = async () => {
    const added = await act(call('pickStagedAttachments', 'epic', epicId))
    if (added?.length) setStaged((cur) => [...cur, ...added])
  }
  const removeStaged = async (id: number) => {
    const ok = await act(call('deleteAttachment', id).then(() => true))
    if (ok) setStaged((cur) => cur.filter((x) => x.id !== id))
  }
  const drop = useFileDrop(stageFiles)

  if (bd.running) return <p className="text-xs text-neutral-500">{agent} is working. You can message it again when it finishes.</p>
  if (!answering && !bd.hasSession) return null

  const canSend = (text.trim().length > 0 || staged.length > 0) && !sending
  async function send() {
    if (!canSend) return
    setSending(true)
    const ids = staged.map((a) => a.id)
    const ok = await act((answering ? call('answerBreakdown', epicId, text.trim(), ids) : call('sendEpicMessage', epicId, text.trim(), ids)).then(() => true))
    setSending(false)
    if (ok) { setText(''); setStaged([]); onSent?.() }
  }

  return (
    <div {...drop.dropProps} className={`flex flex-col gap-2 rounded-md transition-colors ${drop.dragging ? 'ring-2 ring-indigo-500 bg-indigo-50/40 dark:bg-indigo-950/30' : ''}`}>
      {bd.question && (
        <div className="rounded-md border border-amber-300 bg-amber-50 p-2.5 dark:border-amber-800 dark:bg-amber-950/40">
          <div className="mb-1 text-xs font-medium text-amber-700 dark:text-amber-300">The agent asks</div>
          <Markdown text={bd.question} className="max-h-40 overflow-y-auto text-sm" />
        </div>
      )}
      {staged.length > 0 && <AttachmentList compact attachments={staged} onRemove={(id) => void removeStaged(id)} act={act} />}
      <div className="flex items-end gap-2">
        <button type="button" className="btn px-2" title="Attach photo or document" aria-label="Attach file" onClick={() => void pickStaged()}>📎</button>
        <textarea aria-label="Message" className="input max-h-48 min-h-16 flex-1 resize-y" rows={2}
          placeholder={`${answering ? 'Your answer…' : 'Follow up on the last session…'} (${IS_MAC ? '⌘↵' : 'Ctrl+Enter'})`}
          value={text} onChange={(e) => setText(e.target.value)}
          onPaste={(e) => { const files = pastedFiles(e); if (files) void stageFiles(files) }}
          onKeyDown={(e) => { if (e.key === 'Enter' && (IS_MAC ? e.metaKey : e.ctrlKey)) { e.preventDefault(); void send() } }} />
        <div className="flex flex-col gap-1">
          <button className="btn-primary" disabled={!canSend} onClick={() => void send()}>{sending ? 'Sending…' : answering ? 'Answer' : 'Send'}</button>
          {answering && <button className="btn" onClick={() => void act(call('stopBreakdown', epicId))}>Discard</button>}
        </div>
      </div>
    </div>
  )
}
