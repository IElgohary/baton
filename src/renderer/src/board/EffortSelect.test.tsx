// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { EffortSelect } from './EffortSelect'
import { mountDom, type MountedDom } from '../ui/testDom'

const claude: HarnessInfo = {
  id: 'claude', name: 'Claude Code', bin: 'claude', path: '/bin/claude', version: '1', loggedIn: true, authDetail: '', added: false,
  models: ['opus', 'haiku'], efforts: ['low', 'medium', 'high'], modelEfforts: { opus: ['low', 'medium', 'high', 'max'], haiku: [] }
}
const pi: HarnessInfo = {
  id: 'pi', name: 'pi', bin: 'pi', path: '/bin/pi', version: '1', loggedIn: true, authDetail: '', added: false, models: [],
  efforts: [], effortNote: 'pi has no effort setting in this version.'
}
const antigravity: HarnessInfo = {
  id: 'antigravity', name: 'Antigravity', bin: 'agy', path: null, version: null, loggedIn: false, authDetail: '', added: false, models: [], efforts: []
}

const renderSelect = (props: Partial<Parameters<typeof EffortSelect>[0]>) =>
  renderToStaticMarkup(<EffortSelect model="" value="" onChange={() => {}} {...props} />)

const mounts: MountedDom[] = []
afterEach(async () => {
  for (const m of mounts.splice(0)) await m.unmount()
})

/** The option labels and the selected value of the rendered dropdown, read from the live DOM. */
async function mount(props: Partial<Parameters<typeof EffortSelect>[0]>) {
  const onChange = vi.fn()
  const mounted = await mountDom(<EffortSelect model="" value="" onChange={onChange} {...props} />)
  mounts.push(mounted)
  const select = mounted.container.querySelector('select')!
  return {
    ...mounted,
    select,
    onChange,
    options: () => [...select.options].map((o) => o.textContent),
    reason: () => mounted.container.querySelector('p')?.textContent ?? null,
  }
}

describe('EffortSelect', () => {
  it('is labelled Effort and starts with the default option', () => {
    const html = renderSelect({ harness: claude, model: 'opus' })
    expect(html).toContain('>Effort</span>')
    expect(html).toContain('>Harness default</option>')
    expect(renderSelect({ harness: claude, model: 'opus', defaultLabel: 'Column default' })).toContain('>Column default</option>')
  })

  it('offers the harness levels, narrowed to the model when the CLI reports them per model', async () => {
    const plain = await mount({ harness: claude, model: 'sonnet' })
    expect(plain.options()).toEqual(['Harness default', 'low', 'medium', 'high'])

    const narrowed = await mount({ harness: claude, model: 'opus' })
    expect(narrowed.options()).toEqual(['Harness default', 'low', 'medium', 'high', 'max'])
  })

  it('does not treat inherited object keys as models', async () => {
    const mounted = await mount({ harness: claude, model: 'constructor' })
    expect(mounted.options()).toEqual(['Harness default', 'low', 'medium', 'high'])
  })

  it('keeps a saved level the list does not offer, selected, with harness info or while it is loading', async () => {
    const loaded = await mount({ harness: claude, model: 'opus', value: 'xhigh' })
    expect(loaded.options()).toEqual(['Harness default', 'low', 'medium', 'high', 'max', 'xhigh'])
    expect(loaded.select.value).toBe('xhigh')

    const loading = await mount({ harness: undefined, model: 'opus', value: 'high' })
    expect(loading.options()).toEqual(['Harness default', 'high'])
    expect(loading.select.value).toBe('high')
    expect(loading.select.disabled).toBe(false)
    expect(loading.reason()).toBeNull()
  })

  it('shows the harness effort note and disables the dropdown when the harness has no levels', async () => {
    const html = renderSelect({ harness: pi, model: '' })
    expect(html).toContain('disabled=""')
    expect(html).toContain('pi has no effort setting in this version.')
    expect(html).toContain('aria-describedby=')

    const mounted = await mount({ harness: antigravity, model: '' })
    expect(mounted.select.disabled).toBe(true)
    expect(mounted.reason()).toBe('This agent has no effort setting.')
  })

  it('says the model has no effort setting when the model list is empty but the harness has levels', async () => {
    const mounted = await mount({ harness: claude, model: 'haiku' })
    expect(mounted.select.disabled).toBe(true)
    expect(mounted.reason()).toBe('This model has no effort setting.')
  })

  it('shows the caller reason when there is no agent, even though the harness is known', async () => {
    const mounted = await mount({ harness: claude, model: 'opus', unavailableReason: 'Choose an agent to set the effort.' })
    expect(mounted.select.disabled).toBe(true)
    expect(mounted.options()).toEqual(['Harness default'])
    expect(mounted.reason()).toBe('Choose an agent to set the effort.')
  })

  it('stays enabled and clearable while a saved level exists, even where no level is offered', async () => {
    const mounted = await mount({ harness: pi, model: '', value: 'high' })
    expect(mounted.select.disabled).toBe(false)
    expect(mounted.reason()).toBe('pi has no effort setting in this version.')
    mounted.select.value = ''
    mounted.select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(mounted.onChange).toHaveBeenCalledWith('')
  })

  it('reports a chosen level through onChange', async () => {
    const mounted = await mount({ harness: claude, model: 'opus' })
    mounted.select.value = 'high'
    mounted.select.dispatchEvent(new Event('change', { bubbles: true }))
    expect(mounted.onChange).toHaveBeenCalledWith('high')
  })

  it('links the reason to the select without changing the accessible name', async () => {
    const mounted = await mount({ harness: antigravity, model: '' })
    const reason = mounted.container.querySelector('p')!
    expect(mounted.select.getAttribute('aria-describedby')).toBe(reason.id)
    expect(mounted.container.querySelector('label')!.getAttribute('for')).toBe(mounted.select.id)
    expect(mounted.container.querySelector('label')!.textContent).toBe('Effort')
  })

  it('stays usable when the harness is still loading', async () => {
    const mounted = await mount({ harness: undefined, model: '', value: '' })
    expect(mounted.select.disabled).toBe(false)
    expect(mounted.reason()).toBeNull()
  })

  it('lays the label and select out on one line in compact mode', () => {
    const html = renderSelect({ harness: claude, model: 'opus', compact: true })
    expect(html).toContain('flex items-center gap-2')
  })
})
