// @vitest-environment happy-dom
import { act } from 'react'
import { afterEach, expect, test, vi } from 'vitest'
import { createDb } from '../../../main/app/db'
import { Board } from './Board'
import { clickDom, mountDom, typeInto } from '../ui/testDom'

vi.mock('../ui/useMobileLayout', () => ({ useMobileLayout: () => true }))

let mounted: Awaited<ReturnType<typeof mountDom>> | undefined
afterEach(async () => { await mounted?.unmount(); mounted = undefined })

test('mobile board switches between individual stages and creates tasks in the selected workflow', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('Board', '/repo', 'main', 'codex')
  const quick = db.createWorkflow(boardId, 'Quick fix', 'Quick Build')
  const data = db.getBoard(boardId)
  const backlog = data.columns.find((c) => c.shared_role === 'backlog')!
  const build = data.columns.find((c) => c.workflow_id === quick.id)!
  db.createTask(boardId, backlog.id, 'Plan the work')
  db.createTask(boardId, build.id, 'Implement the fix')
  const invoke = vi.fn().mockResolvedValue(100)
  window.api = { invoke, on: () => () => {} }
  mounted = await mountDom(<Board data={db.getBoard(boardId)} setData={() => {}} harnesses={[]} act={(p) => p}
    epicFilter={null} enabledStatuses={['created', 'ready', 'in_progress', 'done']} />)
  const container = mounted.container
  const cards = () => [...container.querySelectorAll('[data-card]')].map((c) => c.textContent)
  expect(cards()).toEqual([expect.stringContaining('Plan the work')])
  await clickDom(container.querySelector('[data-workflow-filter="Quick fix"]')!)
  const stage = container.querySelector<HTMLSelectElement>('select[aria-label="Board column"]')!
  expect([...stage.options].map((option) => option.value)).toEqual([
    String(backlog.id), String(build.id), String(data.columns.find((c) => c.shared_role === 'done')!.id)
  ])
  await clickDom(container.querySelector('[aria-label="Next column"]')!)
  expect(stage.value).toBe(String(build.id))
  expect(cards()).toEqual([expect.stringContaining('Implement the fix')])
  await clickDom([...container.querySelectorAll('button')].find((b) => b.textContent === '+ Add task')!)
  await typeInto(container.querySelector<HTMLInputElement>('input[aria-label="Task title"]')!, 'New task')
  await clickDom(container.querySelector('button[type="submit"]')!)
  expect(invoke).toHaveBeenCalledWith('createTask', boardId, build.id, 'New task', '', null)
  await act(async () => {
    stage.value = String(backlog.id)
    stage.dispatchEvent(new Event('change', { bubbles: true }))
  })
  expect(cards()).toEqual([expect.stringContaining('Plan the work')])
})
