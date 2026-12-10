// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest'
import type { BoardData } from '../../shared/types'
import { BoardHeader } from './Board'
import { clickDom, mountDom, typeInto } from './testDom'

const data: BoardData = {
  board: { id: 1, name: 'Board', repo_path: '/repo', base_branch: 'main', finish_mode: 'notify', verification_required: 0, verification_checks: [] },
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
