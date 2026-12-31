import { useId } from 'react'
import { TEMPERATURE_MAX, TEMPERATURE_MIN, TEMPERATURE_PRESETS, formatTemperature, isTemperature } from '../../../shared/harnesses/temperature'

interface Props {
  /** The saved temperature; null means the default. 0 is a real value. */
  value: number | null
  onChange: (value: number | null) => void
  /** The label of the button that clears the value. */
  defaultLabel?: string
  className?: string
}

/** Temperature presets plus a number field for any other value. The field saves on blur. */
export function TemperatureInput({ value, onChange, defaultLabel = 'Default', className }: Props) {
  const id = useId()
  const active = TEMPERATURE_PRESETS.find((p) => p.value === value)
  const pick = (next: number | null) => {
    if (next !== value) onChange(next)
  }
  const commit = (input: HTMLInputElement) => {
    const text = input.value.trim()
    const next = text === '' ? null : Number(text)
    if (input.validity?.badInput || (next !== null && !isTemperature(next))) {
      input.value = value === null ? '' : String(value) // not usable: show the saved value again
      return
    }
    pick(next)
  }
  return (
    <div className={className} data-temperature>
      <label htmlFor={id}>
        <span className='label'>Temperature</span>
      </label>
      <div className='flex flex-wrap items-center gap-2'>
        <button type='button' className={value === null ? 'btn-primary' : 'btn'} aria-pressed={value === null} onClick={() => pick(null)}>
          {defaultLabel}
        </button>
        {TEMPERATURE_PRESETS.map((p) => (
          <button
            key={p.value}
            type='button'
            className={p.value === value ? 'btn-primary' : 'btn'}
            aria-pressed={p.value === value}
            title={p.recommendation}
            onClick={() => pick(p.value)}
          >{`${formatTemperature(p.value)} ${p.label}`}</button>
        ))}
        <div className='w-24'>
          <input
            key={value ?? ''}
            id={id}
            className='input'
            type='number'
            min={TEMPERATURE_MIN}
            max={TEMPERATURE_MAX}
            step='0.1'
            placeholder='Default'
            defaultValue={value ?? ''}
            onBlur={(e) => commit(e.target)}
          />
        </div>
      </div>
      {active && <p className='mt-1 text-xs text-neutral-500'>{active.recommendation}</p>}
    </div>
  )
}