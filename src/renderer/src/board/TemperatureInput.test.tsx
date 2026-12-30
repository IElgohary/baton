// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TEMPERATURE_PRESETS } from '../../../shared/harnesses/temperature'
import { TemperatureInput } from './TemperatureInput'
import { clickDom, flushDom, mountDom, type MountedDom, typeInto } from '../ui/testDom'

const mounts: MountedDom[] = []
afterEach(async () => {
  for (const m of mounts.splice(0)) await m.unmount()
})

/** Mount the control and return helpers to read and drive it. */
async function mount(props: Partial<Parameters<typeof TemperatureInput>[0]>) {
  const onChange = vi.fn()
  const mounted = await mountDom(<TemperatureInput value={null} onChange={onChange} {...props} />)
  mounts.push(mounted)
  const container = mounted.container
  const input = container.querySelector('input')!
  const buttons = () => [...container.querySelectorAll('button')]
  const button = (text: string) => buttons().find((b) => b.textContent === text)!
  const recommendation = () => container.querySelector('p')?.textContent ?? null
  return { ...mounted, input, onChange, buttons, button, recommendation }
}

/** Leave the field the way a user does, which is when the control commits it. */
async function blur(input: HTMLInputElement) {
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await flushDom()
}

describe('TemperatureInput', () => {
  it('marks the matching preset pressed and shows its recommendation', async () => {
    const { button, recommendation } = await mount({ value: 0 })
    expect(button('0.0 Deterministic').getAttribute('aria-pressed')).toBe('true')
    expect(button('Default').getAttribute('aria-pressed')).toBe('false')
    expect(recommendation()).toBe(TEMPERATURE_PRESETS.find((p) => p.value === 0)!.recommendation)
  })

  it('presses Default and leaves the field empty when no value is saved', async () => {
    const { button, input } = await mount({ value: null })
    expect(button('Default').getAttribute('aria-pressed')).toBe('true')
    expect(input.value).toBe('')
  })

  it('presses no preset and shows the typed value for a value no preset matches', async () => {
    const { buttons, input } = await mount({ value: 0.25 })
    expect(buttons().every((b) => b.getAttribute('aria-pressed') === 'false')).toBe(true)
    expect(input.value).toBe('0.25')
  })

  it('calls onChange with the preset value when a preset button is clicked', async () => {
    const { button, onChange } = await mount({ value: null })
    await clickDom(button('0.0 Deterministic'))
    expect(onChange).toHaveBeenCalledWith(0)
  })

  it('calls onChange with null when the default button is clicked', async () => {
    const { button, onChange } = await mount({ value: 0.3 })
    await clickDom(button('Default'))
    expect(onChange).toHaveBeenCalledWith(null)
  })

  it('saves a typed value on blur, and null when the field is emptied', async () => {
    const { input, onChange } = await mount({ value: 0.3 })
    await typeInto(input, '1.2')
    await blur(input)
    expect(onChange).toHaveBeenLastCalledWith(1.2)
    await typeInto(input, '')
    await blur(input)
    expect(onChange).toHaveBeenLastCalledWith(null)
  })

  it('restores the saved value and does not call onChange when the typed value is out of range', async () => {
    const { input, onChange } = await mount({ value: 0.3 })
    await typeInto(input, '5')
    await blur(input)
    expect(onChange).not.toHaveBeenCalled()
    expect(input.value).toBe('0.3')
  })

  it('uses the defaultLabel as the text of the first button', async () => {
    const { buttons } = await mount({ value: null, defaultLabel: 'Inherit (0.0)' })
    expect(buttons()[0].textContent).toBe('Inherit (0.0)')
  })
})