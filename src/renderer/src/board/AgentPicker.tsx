import { modelLabel } from '../../../shared/harnesses/effort'
import { formatTemperature, offersTemperature } from '../../../shared/harnesses/temperature'
import { type ReactNode } from 'react'
import { EffortSelect } from './EffortSelect'
import { TemperatureInput } from './TemperatureInput'
import type { Column, Task } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { call, type Act } from '../app/api'

/** Harness and model fields for choosing the agent: a harness from the list, and a model it offers. */
export function HarnessModelPicker({
  harness, model, harnesses, listId, emptyOptionLabel, modelPlaceholder,
  onHarnessChange, onModelChange, children
}: {
  harness: string
  model: string
  harnesses: HarnessInfo[]
  listId: string
  emptyOptionLabel?: string
  modelPlaceholder?: string
  onHarnessChange: (harness: string) => void
  onModelChange: (model: string) => void
  /** Extra fields after the model, such as the effort dropdown. They wrap onto their own line when narrow. */
  children?: ReactNode
}) {
  const models = harnesses.find((h) => h.id === harness)?.models ?? []
  return (
    <div className={`flex flex-wrap gap-3 ${children ? '' : 'md:flex-nowrap'}`}>
      <label className="w-full md:w-56">
        <span className="label">Agent</span>
        <select className="input" value={harness} onChange={(e) => onHarnessChange(e.target.value)}>
          {emptyOptionLabel !== undefined && <option value="">{emptyOptionLabel}</option>}
          {harnesses.map((h) => <option key={h.id} value={h.id}>{h.name}{h.path ? '' : ' (not installed)'}</option>)}
        </select>
      </label>
      <label className={children ? 'min-w-48 flex-1' : 'flex-1'}>
        <span className="label">Model</span>
        <input key={`${listId}-${harness}-${model}`} className="input" list={listId}
          placeholder={modelPlaceholder ?? 'Harness default'} defaultValue={model}
          onBlur={(e) => onModelChange(e.target.value.trim())} />
        <datalist id={listId}>{models.map((m) => <option key={m} value={m} />)}</datalist>
      </label>
      {children}
    </div>
  )
}

/** The card's own harness/model; empty = whatever the ⚡ column it enters uses. */
export function AgentPicker({ task, column, harnesses, act }: { task: Task; column?: Column; harnesses: HarnessInfo[]; act: Act }) {
  const trigger = column?.trigger
  const fallback = trigger
    ? `${harnesses.find((h) => h.id === trigger.harness)?.name ?? trigger.harness} · ${modelLabel(trigger.model, trigger.effort)}`
    : 'set by each ⚡ column'
  // The agent this card runs with, and whether that is the column's (then the column's model and effort carry over).
  const harnessId = task.harness || trigger?.harness || ''
  const inherits = !!trigger && harnessId === trigger.harness
  const model = task.model ?? (inherits ? trigger?.model ?? '' : '')
  const harness = harnesses.find((h) => h.id === harnessId)
  const inheritLabel = !inherits ? 'Default'
    : trigger?.temperature != null ? `Inherit (${formatTemperature(trigger.temperature)})` : 'Inherit'
  return (
    <HarnessModelPicker
      harness={task.harness ?? ''}
      model={task.model ?? ''}
      harnesses={harnesses}
      listId={`task-models-${task.id}`}
      emptyOptionLabel={`Column default (${fallback})`}
      modelPlaceholder={task.harness ? 'Harness default' : 'Column default'}
      onHarnessChange={(h) => act(call('updateTask', task.id, { harness: h || null, model: null, effort: null, temperature: null }))}
      onModelChange={(m) => {
        const model = m || null
        if (model !== task.model) act(call('updateTask', task.id, { model }))
      }}
    >
      <EffortSelect
        className="w-40"
        harness={harnesses.find((h) => h.id === harnessId)}
        model={model}
        value={task.effort ?? ''}
        defaultLabel={!task.harness || inherits ? 'Column default' : 'Harness default'}
        unavailableReason={harnessId ? undefined : 'Choose an agent to set the effort.'}
        onChange={(effort) => act(call('updateTask', task.id, { effort: effort || null }))}
      />
      {offersTemperature(harness, model) && (
        <TemperatureInput className='w-full' value={task.temperature ?? null} defaultLabel={inheritLabel}
          onChange={(temperature) => act(call('updateTask', task.id, { temperature }))} />
      )}
    </HarnessModelPicker>
  )
}
