import { useId } from 'react'
import type { HarnessInfo } from '../../../shared/harnesses/types'

interface Props {
  /** The selected agent's catalog entry; undefined while harness information loads or for an unknown id. */
  harness?: HarnessInfo
  /** The model the levels are narrowed to. Free text, so it may not be listed. */
  model: string
  /** The saved level; '' means the harness default. */
  value: string
  onChange: (value: string) => void
  /** The label of the first, empty option. */
  defaultLabel?: string
  /** Set by the caller when there is no agent to ask: the dropdown is then disabled with this reason. */
  unavailableReason?: string
  /** Label and select on one line, for the compact layouts of later dialogs. */
  compact?: boolean
  className?: string
}

/**
 * The levels the dropdown offers: the model's own list when the CLI reports one for that model id, else the
 * harness's. Nothing is offered when the caller has no agent.
 */
export function effortLevels(harness: HarnessInfo | undefined, model: string, unavailableReason?: string): string[] {
  if (unavailableReason) return []
  return harness?.modelEfforts && Object.hasOwn(harness.modelEfforts, model)
    ? harness.modelEfforts[model]
    : harness?.efforts ?? []
}

/**
 * Why no level can be picked, or undefined when the dropdown can be used. The first reason that applies wins.
 */
export function effortReason(harness: HarnessInfo | undefined, levels: string[], unavailableReason?: string): string | undefined {
  if (unavailableReason) return unavailableReason
  if (!harness) return undefined // still loading, or an id the app does not know: leave it usable
  if (levels.length > 0) return undefined
  if (harness.efforts?.length) return 'This model has no effort setting.'
  return harness.effortNote ?? 'This agent has no effort setting.'
}

/** A labelled Effort dropdown. A saved level the current list does not offer stays selected until changed. */
export function EffortSelect({ harness, model, value, onChange, defaultLabel = 'Harness default', unavailableReason, compact, className }: Props) {
  const id = useId()
  const reasonId = `${id}-reason`
  const levels = effortLevels(harness, model, unavailableReason)
  const reason = effortReason(harness, levels, unavailableReason)
  // A saved level keeps the control usable, so the user can clear it even when no level is offered.
  const disabled = !!reason && !value
  const options = value && !levels.includes(value) ? [...levels, value] : levels
  return (
    <div className={className}>
      <div className={compact ? 'flex items-center gap-2' : undefined}>
        <label htmlFor={id} className={compact ? 'shrink-0' : undefined}>
          <span className={`label${compact ? ' mb-0' : ''}`}>Effort</span>
        </label>
        <select id={id} className="input" value={value} disabled={disabled}
          aria-describedby={reason ? reasonId : undefined}
          onChange={(e) => onChange(e.target.value)}>
          <option value="">{defaultLabel}</option>
          {options.map((level) => <option key={level} value={level}>{level}</option>)}
        </select>
      </div>
      {reason && <p id={reasonId} className="mt-1 text-xs text-neutral-500">{reason}</p>}
    </div>
  )
}
