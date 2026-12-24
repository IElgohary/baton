import type { Column, Task } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { call, type Act } from '../app/api'

/** Harness and model fields for choosing the agent: a harness from the list, and a model it offers. */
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
export function AgentPicker({ task, column, harnesses, act }: { task: Task; column?: Column; harnesses: HarnessInfo[]; act: Act }) {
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
