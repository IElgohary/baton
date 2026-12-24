import { flushDom } from '../ui/testDom'
// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest'
import type { BoardData } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { freeWorkflowName } from './AddWorkflowDialog'
import { BoardHeader } from './BoardHeader'
import { clickDom, mountDom, typeInto } from '../ui/testDom'

const data: BoardData = {
  board: { id: 1, name: 'Board', repo_path: '/repo', base_branch: 'main', verification_required: 0, verification_checks: [] },
  columns: [], tasks: [], epics: [], workflows: []
}
let mounted: Awaited<ReturnType<typeof mountDom>> | undefined
afterEach(async () => { await mounted?.unmount(); mounted = undefined; vi.restoreAllMocks() })

test('opens the workflow form and creates a workflow with the default entry column', async () => {
  const invoke = vi.fn().mockResolvedValue({ id: 2 })
  window.api = { invoke, on: () => () => {} }
  mounted = await mountDom(<BoardHeader data={data} act={(p) => p} />)
  await clickDom([...mounted.container.querySelectorAll('button')].find((b) => b.textContent === '+ Add workflow')!)
  const dialog = mounted.container.querySelector('[role="dialog"]')!
  const inputs = dialog.querySelectorAll('input')
  await typeInto(inputs[0], '  Quick fix  ')
  await clickDom(dialog.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenCalledWith('createWorkflow', 1, 'Quick fix', { name: 'Quick fix' })
  expect(mounted.container.querySelector('[role="dialog"]')).toBeNull()
})

test('keeps the form and entered names after creation fails', async () => {
  const invoke = vi.fn().mockRejectedValue(new Error('Cannot create workflow'))
  window.api = { invoke, on: () => () => {} }
  mounted = await mountDom(<BoardHeader data={data} act={async (p) => p.catch(() => undefined)} />)
  await clickDom([...mounted.container.querySelectorAll('button')].find((b) => b.textContent === '+ Add workflow')!)
  const dialog = mounted.container.querySelector('[role="dialog"]')!
  const inputs = dialog.querySelectorAll('input')
  await typeInto(inputs[0], 'Quick fix')
  await typeInto(inputs[1], 'Quick build')
  await clickDom(dialog.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenCalledWith('createWorkflow', 1, 'Quick fix', { name: 'Quick build' })
  expect(mounted.container.querySelector('[role="dialog"]')).not.toBeNull()
  expect(inputs[0].value).toBe('Quick fix')
  expect(inputs[1].value).toBe('Quick build')
})

const harnesses: HarnessInfo[] = [
  { id: 'codex', name: 'Codex', bin: 'codex', path: null, version: null, loggedIn: false, authDetail: '', models: [], added: false },
  { id: 'claude', name: 'Claude Code', bin: 'claude', path: null, version: null, loggedIn: true, authDetail: '', models: ['opus', 'sonnet'], efforts: ['low', 'high'], added: false }
]
const withQa: BoardData = {
  ...data,
  workflows: [{ id: 1, board_id: 1, name: 'QA', entry_column_id: 9 }],
  columns: [{ id: 5, board_id: 1, name: 'Ad-hoc', position: 4, is_done: 0, finish_on_enter: 0, verify: null,
    trigger: { harness: 'claude', model: '', prompt: 'x', permission: 'full', onSuccess: null, onFailure: null } }]
}

async function openTemplate(board: BoardData, id: string) {
  mounted = await mountDom(<BoardHeader data={board} act={(p) => p} harnesses={harnesses} />)
  await clickDom([...mounted.container.querySelectorAll('button')].find((b) => b.textContent === '+ Add workflow')!)
  const dialog = mounted.container.querySelector('[role="dialog"]')!
  await clickDom(dialog.querySelector(`[data-workflow-template="${id}"]`)!)
  return dialog
}

test('a template prefills a free name and adapts AGENTS.md with the chosen agent and model', async () => {
  const invoke = vi.fn().mockResolvedValue({ workflow: { id: 2 }, agentsMdTask: 7 })
  window.api = { invoke, on: () => () => {} }
  const dialog = await openTemplate(withQa, 'qa')
  const [name, , model] = dialog.querySelectorAll('input')
  expect(name.value).toBe('QA 2')
  expect(dialog.textContent).toContain('Write tests → Run & report → QA review')
  expect(dialog.textContent).toContain('starts in Ad-hoc')
  expect(dialog.textContent).toContain('## QA browser testing')
  expect((dialog.querySelector('select') as HTMLSelectElement).value).toBe('claude') // the first signed-in agent
  await typeInto(model as HTMLInputElement, 'opus')
  await clickDom(dialog.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenCalledWith('createWorkflowFromTemplate', 1, 'qa', 'QA 2', { harness: 'claude', model: 'opus', effort: '' })
  expect(mounted!.container.querySelector('[role="dialog"]')).toBeNull()
})

test('unticking AGENTS.md creates only the workflow; without Ad-hoc the card would wait in Backlog', async () => {
  const invoke = vi.fn().mockResolvedValue({ workflow: { id: 2 }, agentsMdTask: null })
  window.api = { invoke, on: () => () => {} }
  const dialog = await openTemplate(data, 'pr-review')
  expect(dialog.textContent).toContain('in Backlog')
  expect(dialog.textContent).not.toContain('Raise to')
  await clickDom(dialog.querySelector('input[type="checkbox"]')!)
  await clickDom(dialog.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenCalledWith('createWorkflowFromTemplate', 1, 'pr-review', 'Review PR', null)
})

test('a template that needs more sessions than the limit allows offers to raise it', async () => {
  const invoke = vi.fn(async (channel: string) => channel === 'getSettings' ? { maxConcurrency: 3, maxTurns: 8 } : { workflow: { id: 2 } })
  window.api = { invoke: invoke as never, on: () => () => {} }
  const dialog = await openTemplate(data, 'pr-review')
  const submit = dialog.querySelector('button[type="submit"]')!
  expect(submit.textContent).toBe('Raise to 4 and add')
  await clickDom(submit)
  expect(invoke.mock.calls.map((c) => c[0])).toEqual(['getSettings', 'saveSettings', 'createWorkflowFromTemplate'])
  expect(invoke).toHaveBeenCalledWith('saveSettings', { maxConcurrency: 4, maxTurns: 8 })
})

test('freeWorkflowName numbers a taken name', () => {
  expect(freeWorkflowName('QA', [])).toBe('QA')
  expect(freeWorkflowName('QA', [{ name: 'qa' }, { name: 'QA 2' }])).toBe('QA 3')
})

const effortOf = (dialog: Element) => {
  const label = [...dialog.querySelectorAll('label')].find((l) => l.querySelector('span')?.textContent === 'Effort')
  return label ? dialog.querySelector<HTMLSelectElement>(`select[id="${label.htmlFor}"]`) : null
}
async function choose(select: HTMLSelectElement, value: string) {
  await clickDom(select)
  select.value = value
  select.dispatchEvent(new Event('change', { bubbles: true }))
  await flushDom()
}

test('sends the chosen effort with the AGENTS.md agent', async () => {
  const invoke = vi.fn().mockResolvedValue({ workflow: { id: 2 }, agentsMdTask: 7 })
  window.api = { invoke, on: () => () => {} }
  const dialog = await openTemplate(withQa, 'qa')
  expect(effortOf(dialog)!.value).toBe('')
  await choose(effortOf(dialog)!, 'high')
  await typeInto(dialog.querySelectorAll('input')[2] as HTMLInputElement, 'opus')
  await clickDom(dialog.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenLastCalledWith('createWorkflowFromTemplate', 1, 'qa', 'QA 2', { harness: 'claude', model: 'opus', effort: 'high' })
})

test('changing the agent resets the effort', async () => {
  const invoke = vi.fn().mockResolvedValue({ workflow: { id: 2 }, agentsMdTask: 7 })
  window.api = { invoke, on: () => () => {} }
  const dialog = await openTemplate(withQa, 'qa')
  await choose(effortOf(dialog)!, 'low')
  await choose(dialog.querySelector('select')!, 'codex')
  expect(effortOf(dialog)!.value).toBe('')
  await clickDom(dialog.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenLastCalledWith('createWorkflowFromTemplate', 1, 'qa', 'QA 2', { harness: 'codex', model: '', effort: '' })
})

test('hides the Effort dropdown when AGENTS.md is not updated', async () => {
  window.api = { invoke: vi.fn().mockResolvedValue({ workflow: { id: 2 }, agentsMdTask: null }), on: () => () => {} }
  const dialog = await openTemplate(data, 'pr-review')
  expect(effortOf(dialog)).not.toBeNull()
  await clickDom(dialog.querySelector('input[type="checkbox"]')!)
  expect(effortOf(dialog)).toBeNull()
})
