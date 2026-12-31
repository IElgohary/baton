// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TemperatureInput } from './TemperatureInput'
import { clickDom, flushDom, mountDom, typeInto } from '../ui/testDom'
import type { MountedDom } from '../ui/testDom'

const mounts: MountedDom[] = []
afterEach(async () => {
  for (const m of mounts.splice(0)) await m.unmount()
})

/** Mount the control and return the live DOM plus a spy for onChange. */
async function mount(props: Partial<Parameters<typeof TemperatureInput>[0]>) {
  const onChange = vi.fn()
  const mounted = await mountDom(<TemperatureInput value={null} onChange={onChange} {...props} />)
  mounts.push(mounted)
  const input = mounted.container.querySelector('input[type="number"]') as HTMLInputElement
  const buttons = [...mounted.container.querySelectorAll('button')] as HTMLButtonElement[]
  return {
    ...mounted,
    onChange,
    input,
    buttons,
    button: (text: string) => buttons.find((b) => b.textContent === text)!,
    reason: () => mounted.container.querySelector('p')?.textContent ?? null
  }
}

/** Trigger a blur on the number field the way a user leaving it would. */
async function blur(input: HTMLInputElement): Promise<void> {
  await flushDom()
  input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
  await flushDom()
}

describe('TemperatureInput', () => {
  it('shows the active preset pressed with its recommendation and the default button unpressed', async () => {
    const view = await mount({ value: 0 })
    expect(view.button('0.0 Deterministic').getAttribute('aria-pressed')).toBe('true')
    expect(view.button('Default').getAttribute('aria-pressed')).toBe('false')
    expect(view.reason()).toContain('repeatable, minimal drift')
  })

  it('starts on the default button and an empty field when the value is null', async () => {
    const view = await mount({ value: null })
    expect(view.button('Default').getAttribute('aria-pressed')).toBe('true')
    expect(view.input.value).toBe('')
  })

  it('shows a saved value no preset offers on the field with no button pressed', async () => {
    const view = await mount({ value: 0.25 })
    for (const b of view.buttons) expect(b.getAttribute('aria-pressed')).toBe('false')
    expect(view.input.value).toBe('0.25')
  })

  it('calls onChange with the preset value when a preset button is clicked', async () => {
    const view = await mount({ value: null })
    await clickDom(view.button('0.0 Deterministic'))
    expect(view.onChange).toHaveBeenCalledWith(0)
  })

  it('calls onChange with null when the default button is clicked from a preset value', async () => {
    const view = await mount({ value: 0.3 })
    await clickDom(view.button('Default'))
    expect(view.onChange).toHaveBeenCalledWith(null)
  })

  it('calls onChange with the typed value when the field blurs', async () => {
    const view = await mount({ value: null })
    await typeInto(view.input, '1.2')
    await blur(view.input)
    expect(view.onChange).toHaveBeenCalledWith(1.2)
  })

  it('calls onChange with null when the field is emptied and it blurs', async () => {
    const view = await mount({ value: 0.3 })
    await typeInto(view.input, '')
    await blur(view.input)
    expect(view.onChange).toHaveBeenCalledWith(null)
  })

  it('does not call onChange for an out-of-range value and shows the saved value again', async () => {
    const view = await mount({ value: 0.3 })
    await typeInto(view.input, '5')
    await blur(view.input)
    expect(view.onChange).not.toHaveBeenCalled()
    expect(view.input.value).toBe('0.3')
  })

  it('uses the given label on the button that clears the value', async () => {
    const view = await mount({ value: null, defaultLabel: 'Inherit (0.0)' })
    expect(view.buttons[0].textContent).toBe('Inherit (0.0)')
  })
})