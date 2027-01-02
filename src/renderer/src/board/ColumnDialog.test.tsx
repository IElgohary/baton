// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Column, Trigger } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { ColumnDialog } from './ColumnDialog'
import { clickDom, flushDom, mountDom, type MountedDom, typeInto } from '../ui/testDom'

const harnesses: HarnessInfo[] = [
  { id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '', added: false,
    models: ['opus', 'haiku'], efforts: ['low', 'medium', 'high'], modelEfforts: { haiku: ['low'] }, temperature: { min: 0, max: 2 }, noTemperatureModels: ['', 'no-temperature'] },
  { id: 'codex', name: 'Codex', bin: 'codex', path: '/bin/codex', version: '1', loggedIn: true, authDetail: '', added: false,
    models: [], efforts: ['minimal', 'low', 'high'] },
  { id: 'pi', name: 'pi', bin: 'pi', path: '/bin/pi', version: '1', loggedIn: true, authDetail: '', added: false, models: [],
    efforts: [], effortNote: 'pi has no effort setting in this version.' }
]

const column = (trigger: Trigger | null): Column => ({
  id: 2, board_id: 1, name: 'Review', position: 1, is_done: 0, finish_on_enter: 0, trigger, verify: null
} as Column)

const agent = (over: Partial<Trigger> = {}): Trigger => ({
  harness: 'claude', model: 'opus', effort: 'high', prompt: 'Review {{task.title}}', permission: 'read',
  onSuccess: null, onFailure: null, ...over
})

let mounted: MountedDom | null = null
let invoke: ReturnType<typeof vi.fn>

beforeEach(() => {
  invoke = vi.fn(async () => ({}))
  window.api = { invoke, on: () => () => {} } as unknown as typeof window.api
})

afterEach(async () => {
  await mounted?.unmount()
  mounted = null
})

/** Mount the dialog; `save` resolves like the app's act() wrapper, so a successful save closes it. */
async function open(col: Column, onClose = vi.fn()) {
  mounted = await mountDom(<ColumnDialog column={col} columns={[col]} harnesses={harnesses} act={(p) => p} onClose={onClose} />)
  return { ...mounted, onClose }
}

/** The runner's row, found by its index in the list. */
const runner = (container: HTMLElement, index: number) => container.querySelector<HTMLElement>(`[data-runner-index="${index}"]`)!

/** The Effort dropdown inside a runner row, found through its own label. */
function effortOf(container: HTMLElement, index: number): HTMLSelectElement {
  const row = runner(container, index)
  const label = [...row.querySelectorAll('label')].find((l) => l.textContent === 'Effort')!
  return row.querySelector<HTMLSelectElement>(`select[id="${label.htmlFor}"]`)!
}

/** The harness dropdown in a runner row: the first select, ahead of Effort. */
const harnessOf = (container: HTMLElement, index: number) => runner(container, index).querySelector('select')!

/** Choose an option the way the user does, firing the change event React listens to. */
async function choose(select: HTMLSelectElement, value: string) {
  await clickDom(select)
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await flushDom()
}

/** Click a temperature button inside a runner row, found by its exact text. */
async function chooseTemperature(container: HTMLElement, index: number, text: string) {
  const button = [...runner(container, index).querySelectorAll('button')].find((b) => b.textContent === text)!
  await clickDom(button)
  await flushDom()
}

const modelOf = (container: HTMLElement, index: number) => runner(container, index).querySelector<HTMLInputElement>('input.input')!

/** The updateColumn payload sent by Save. */
async function save(container: HTMLElement) {
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Save')!
  await clickDom(button)
  await flushDom()
  const call = invoke.mock.calls.find((c) => c[0] === 'updateColumn')
  return call?.[2] as { trigger: Trigger | null }
}

describe('ColumnDialog effort dropdowns', () => {
  it('shows one Effort dropdown per runner, beside its model', async () => {
    const { container } = await open(column(agent({
      runners: [
        { harness: 'claude', model: 'opus', prompt: 'a', effort: 'low' },
        { harness: 'codex', model: '', prompt: 'b' }
      ]
    })))
    expect(container.querySelectorAll('[data-runner-index]')).toHaveLength(2)
    expect(effortOf(container, 0).value).toBe('low')
    expect(effortOf(container, 1).value).toBe('')
    expect([...effortOf(container, 1).options].map((o) => o.textContent)).toEqual(['Harness default', 'minimal', 'low', 'high'])
  })

  it('shows the saved level, even one the harness no longer lists', async () => {
    const { container } = await open(column(agent({ effort: 'xhigh' })))
    expect(effortOf(container, 0).value).toBe('xhigh')
    expect([...effortOf(container, 0).options].map((o) => o.textContent)).toContain('xhigh')
  })

  it('narrows the levels to the model the runner has typed', async () => {
    const { container } = await open(column(agent({ model: 'haiku', effort: '' })))
    expect([...effortOf(container, 0).options].map((o) => o.textContent)).toEqual(['Harness default', 'low'])
    await typeInto(modelOf(container, 0), 'opus')
    expect([...effortOf(container, 0).options].map((o) => o.textContent)).toEqual(['Harness default', 'low', 'medium', 'high'])
  })

  it('resets the effort when the harness changes and keeps it when the model changes', async () => {
    const { container } = await open(column(agent({ effort: 'high' })))
    await typeInto(modelOf(container, 0), 'haiku')
    expect(effortOf(container, 0).value).toBe('high')
    await choose(harnessOf(container, 0), 'codex')
    expect(effortOf(container, 0).value).toBe('')
    expect([...effortOf(container, 0).options].map((o) => o.textContent)).toEqual(['Harness default', 'minimal', 'low', 'high'])
  })

  it('disables the dropdown with the reason when the harness has no effort setting', async () => {
    const { container } = await open(column(agent({ harness: 'pi', model: '', effort: '' })))
    expect(effortOf(container, 0).disabled).toBe(true)
    expect(runner(container, 0).textContent).toContain('pi has no effort setting in this version.')
  })

  it('copies the previous runner\'s effort into a new runner', async () => {
    const { container } = await open(column(agent({ effort: 'medium' })))
    await clickDom([...container.querySelectorAll('button')].find((b) => b.textContent === '+ Add runner')!)
    await flushDom()
    expect(effortOf(container, 1).value).toBe('medium')
  })

  it('saves the chosen level on the trigger and its runner', async () => {
    const { container } = await open(column(agent({ effort: 'medium' })))
    await choose(effortOf(container, 0), 'high')
    const trigger = (await save(container))!.trigger!
    expect(trigger.effort).toBe('high')
    expect(trigger.runners).toBeUndefined()
  })

  it('saves no effort when the harness default is chosen', async () => {
    const { container } = await open(column(agent({ effort: 'medium' })))
    await choose(effortOf(container, 0), '')
    const trigger = (await save(container))!.trigger!
    expect(trigger.effort).toBeUndefined()
  })

  it('saves each runner\'s own effort', async () => {
    const { container, onClose } = await open(column(agent({
      effort: undefined,
      runners: [
        { harness: 'claude', model: 'opus', prompt: 'a', effort: 'low' },
        { harness: 'claude', model: 'haiku', prompt: 'b', effort: 'high' }
      ]
    })))
    const trigger = (await save(container))!.trigger!
    expect(trigger.runners?.map((r) => r.effort)).toEqual(['low', 'high'])
    expect(onClose).toHaveBeenCalled()
  })
})

describe('ColumnDialog temperature', () => {
  it('shows the temperature control only when the harness supports it', async () => {
    const { container } = await open(column(agent({
      runners: [
        { harness: 'claude', model: 'opus', prompt: 'a' },
        { harness: 'codex', model: '', prompt: 'b' }
      ]
    })))
    expect(runner(container, 0).querySelector('[data-temperature]')).not.toBeNull()
    expect(runner(container, 1).querySelector('[data-temperature]')).toBeNull()
  })

  it('hides the control for a model that takes no temperature, and while no model is chosen', async () => {
    const { container } = await open(column(agent({
      runners: [
        { harness: 'claude', model: 'no-temperature', prompt: 'a' },
        { harness: 'claude', model: '', prompt: 'b' },
        { harness: 'claude', model: 'my-own-model', prompt: 'c' }
      ]
    })))
    expect([0, 1, 2].map((i) => runner(container, i).querySelector('[data-temperature]') !== null)).toEqual([false, false, true])
  })

  it('saves the temperature of the clicked preset, including 0', async () => {
    const { container } = await open(column(agent()))
    await chooseTemperature(container, 0, '0.0 Deterministic')
    const trigger = (await save(container))!.trigger!
    expect(trigger.temperature).toBe(0)
  })

  it('saves no temperature when Default is clicked', async () => {
    const { container } = await open(column(agent({ temperature: 0.3 })))
    await chooseTemperature(container, 0, 'Default')
    const trigger = (await save(container))!.trigger!
    expect(trigger).not.toHaveProperty('temperature')
  })

  it('drops the temperature when the harness changes to one without it', async () => {
    const { container } = await open(column(agent({ temperature: 0.3 })))
    await choose(harnessOf(container, 0), 'codex')
    const trigger = (await save(container))!.trigger!
    expect(trigger).not.toHaveProperty('temperature')
  })

  it('saves each runner\'s own temperature', async () => {
    const { container } = await open(column(agent({
      runners: [
        { harness: 'claude', model: 'opus', prompt: 'a' },
        { harness: 'claude', model: 'haiku', prompt: 'b' }
      ]
    })))
    await chooseTemperature(container, 0, '0.0 Deterministic')
    await chooseTemperature(container, 1, '0.7 Exploratory')
    const trigger = (await save(container))!.trigger!
    expect(trigger.runners?.map((r) => r.temperature)).toEqual([0, 0.7])
  })
})
