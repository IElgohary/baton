import { useState } from 'react'
import type { Artifact } from '../../../shared/execution/types'
import type { EpicArtifact } from '../../../shared/epics/types'
import { call, type Act } from '../app/api'
import { ArtifactView } from '../execution/ArtifactView'

/** An epic's documents (design.md, an audit…): saved by its planning sessions or added here; its tasks read them on demand. */
export function EpicArtifacts({ epicId, artifacts, act, reload }: { epicId: number; artifacts: EpicArtifact[]; act: Act; reload: () => void }) {
  const [editing, setEditing] = useState<{ id: number | null; name: string; content: string } | null>(null)

  async function save() {
    if (!editing) return
    const ok = await act(call('saveEpicArtifact', epicId, editing.name.trim(), editing.content).then(() => true))
    if (ok) { setEditing(null); reload() }
  }
  async function remove(a: EpicArtifact) {
    if (!confirm(`Delete "${a.name}"? Tasks of this epic will no longer see it.`)) return
    if (await act(call('deleteEpicArtifact', a.id).then(() => true))) reload()
  }
  const asArtifact = (a: EpicArtifact): Artifact => ({ id: a.id, task_id: 0, run_id: 0, column_id: 0, name: a.name, content: a.content, updated_at: a.updated_at })

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <p className="flex-1 text-xs text-neutral-500">
          Other documents of this epic (the design has its own tab). Tasks see a list of them, including the design, and open one only when they need it, so put what each task must know in its description.
        </p>
        <button className="btn" onClick={() => setEditing({ id: null, name: 'design.md', content: '' })}>+ Add document</button>
      </div>
      {editing && (
        <div className="flex flex-col gap-2 rounded-md border border-indigo-300 p-3 dark:border-indigo-800">
          <label>
            <span className="label">Name</span>
            <input className="input" aria-label="Document name" value={editing.name} disabled={editing.id !== null}
              onChange={(e) => setEditing({ ...editing, name: e.target.value })} />
          </label>
          <label>
            <span className="label">Content</span>
            <textarea className="input h-56 font-mono text-xs" aria-label="Document content" value={editing.content}
              onChange={(e) => setEditing({ ...editing, content: e.target.value })} />
          </label>
          <div className="flex justify-end gap-2">
            <button className="btn" onClick={() => setEditing(null)}>Cancel</button>
            <button className="btn-primary" disabled={!editing.name.trim()} onClick={() => void save()}>Save document</button>
          </div>
        </div>
      )}
      {artifacts.length === 0 && !editing && <p className="text-sm text-neutral-500">No documents yet. Brainstorm or break down the epic, or add one yourself.</p>}
      {artifacts.map((a) => (
        <div key={a.id}>
          <ArtifactView artifact={asArtifact(a)} />
          <div className="-mt-1 mb-2 flex justify-end gap-3 text-xs">
            <button className="text-neutral-500 hover:underline" onClick={() => setEditing({ id: a.id, name: a.name, content: a.content })}>Edit</button>
            <button className="text-neutral-500 hover:text-red-600 hover:underline" onClick={() => void remove(a)}>Delete</button>
          </div>
        </div>
      ))}
    </div>
  )
}
