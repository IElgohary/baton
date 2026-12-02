import { useState } from 'react'
import type { Attachment, UploadAttachmentInput } from '../../shared/types'
import { call, type Act } from './api'
import { AttachmentList, pasteFilesFromEvent, useFileDrop } from './Attachments'
import { Markdown } from './Markdown'

const IS_MAC = navigator.userAgent.includes('Mac')

interface Props {
  question: string
  /** Resolves truthy once the answer was sent; the typed text is kept otherwise. */
  onSend: (text: string, attachmentIds?: number[]) => Promise<unknown>
  /** Optional target so the user can attach photos/documents while answering. */
  target?: { kind: 'task' | 'epic'; id: number }
  act?: Act
  /** Optional secondary action, e.g. discarding a brainstorm question. */
  onDiscard?: () => void
  discardLabel?: string
}

/** Shows an agent's question and sends the user's answer (with optional photos/documents), with Cmd/Ctrl+Enter. */
export function AnswerBox({ question, onSend, target, act, onDiscard, discardLabel = 'Discard question' }: Props) {
  const [text, setText] = useState('')
  const [staged, setStaged] = useState<Attachment[]>([])
  const [sending, setSending] = useState(false)
  const canAttach = Boolean(target && act)

  const stageFiles = async (files: UploadAttachmentInput[]) => {
    if (!target || !act) return
    const added: Attachment[] = []
    for (const f of files) {
      const a = await act(call('stageAttachment', target.kind, target.id, f))
      if (a) added.push(a)
    }
    if (added.length) setStaged((cur) => [...cur, ...added])
  }
  const pickStaged = async () => {
    if (!target || !act) return
    const added = await act(call('pickStagedAttachments', target.kind, target.id))
    if (added?.length) setStaged((cur) => [...cur, ...added])
  }
  const removeStaged = async (id: number) => {
    if (!act) return
    const ok = await act(call('deleteAttachment', id).then(() => true))
    if (ok) setStaged((cur) => cur.filter((x) => x.id !== id))
  }
  const drop = useFileDrop(stageFiles)

  const canSend = (text.trim().length > 0 || staged.length > 0) && !sending
  const send = async () => {
    if (!canSend) return
    setSending(true)
    try {
      const ids = staged.map((a) => a.id)
      const ok = ids.length ? await onSend(text, ids) : await onSend(text)
      if (ok) { setText(''); setStaged([]) }
    } finally { setSending(false) }
  }
  return (
    <div {...(canAttach ? drop.dropProps : {})}
      className={`rounded-md border border-amber-300 bg-amber-50 p-3 dark:border-amber-800 dark:bg-amber-950/40 ${drop.dragging ? 'ring-2 ring-indigo-500' : ''}`}>
      <div className="mb-1 text-xs font-medium text-amber-700 dark:text-amber-300">❓ The agent is waiting for your answer</div>
      <Markdown text={question} className="mb-2 text-sm" />
      {staged.length > 0 && (
        <div className="mb-2">
          <AttachmentList compact attachments={staged} onRemove={(id) => void removeStaged(id)} act={act} />
        </div>
      )}
      <textarea autoFocus className="input h-20" placeholder={`Your answer… (${IS_MAC ? '⌘↵' : 'Ctrl+Enter'} to send)`} value={text}
        onChange={(e) => setText(e.target.value)}
        onPaste={(e) => { if (canAttach) void pasteFilesFromEvent(e).then((files) => files && stageFiles(files)) }}
        onKeyDown={(e) => { if (e.key === 'Enter' && (IS_MAC ? e.metaKey : e.ctrlKey)) void send() }} />
      <div className="mt-2 flex items-center justify-end gap-2">
        {canAttach && (
          <button type="button" className="btn mr-auto" onClick={() => void pickStaged()}>📎 Attach photo or doc</button>
        )}
        {onDiscard && <button className="btn" onClick={onDiscard}>{discardLabel}</button>}
        <button className="btn-primary" disabled={!canSend} onClick={() => void send()}>Send answer</button>
      </div>
    </div>
  )
}
