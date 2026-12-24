import { expect, test } from 'vitest'
import { fake } from '../../../test/fake-harness'
import { setup } from '../../../test/api-setup'

test('createWorkflowFromTemplate adds every stage with its routes, after the board\'s columns', () => {
  const onEnter: number[] = []
  const { db, api, boardId } = setup({ runner: { pump: () => {}, onEnter: (id: number) => { onEnter.push(id) } } as never })
  const done = db.getBoard(boardId).columns.find((c) => c.shared_role === 'done')!
  const before = db.getBoard(boardId).columns.length

  const { workflow, agentsMdTask } = api.createWorkflowFromTemplate(boardId, 'qa', 'QA', null)
  expect(agentsMdTask).toBeNull()
  expect(onEnter).toEqual([])
  const cols = db.getBoard(boardId).columns.filter((c) => c.workflow_id === workflow.id).sort((a, b) => a.position - b.position)
  expect(cols.map((c) => c.name)).toEqual(['Write tests', 'Run & report', 'QA review'])
  expect(cols[0].position).toBe(before)
  const [write, run, review] = cols
  expect(workflow.entry_column_id).toBe(write.id)
  expect(write.trigger).toMatchObject({ harness: 'fake', model: '', permission: 'full', onSuccess: run.id, onFailure: null })
  // App bugs are findings (→ your review); a broken test or environment goes back to Write tests.
  expect(run.trigger).toMatchObject({ permission: 'full', onSuccess: review.id, onFailure: write.id })
  expect(review.trigger).toBeNull()

  const def = api.createWorkflowFromTemplate(boardId, 'default', 'Default 2', null).workflow
  const [, build, defReview] = db.getBoard(boardId).columns.filter((c) => c.workflow_id === def.id).sort((a, b) => a.position - b.position)
  expect(build.build_role).toBe('build')
  expect(defReview.review_role).toBe('review')
  expect(defReview.trigger).toMatchObject({ onSuccess: done.id, onFailure: build.id })
})

test('createWorkflowFromTemplate never picks a model: every stage uses the harness default', () => {
  const claude = { ...fake, id: 'claude' }
  const { db, api, boardId } = setup({ harnesses: [claude] })
  db.saveSettings({ maxConcurrency: 4 })
  const plan = db.getBoard(boardId).columns.find((c) => c.trigger)!
  db.updateColumn(plan.id, { trigger: { ...plan.trigger!, harness: 'claude', model: 'opus' } })
  for (const t of ['default', 'pr-review', 'qa']) {
    const { workflow } = api.createWorkflowFromTemplate(boardId, t, `${t} lane`, null)
    for (const c of db.getBoard(boardId).columns.filter((x) => x.workflow_id === workflow.id && x.trigger)) {
      for (const r of c.trigger!.runners ?? [c.trigger!]) expect([c.name, r.harness, r.model]).toEqual([c.name, 'claude', ''])
    }
  }
  const review = db.getBoard(boardId).columns.find((c) => c.name === 'Review' && c.trigger?.runners)!
  expect(review.review_role).toBe('pr-review')
  expect(review.trigger).toMatchObject({ permission: 'read' })
  expect(review.trigger!.runners).toHaveLength(4)
})

test('createWorkflowFromTemplate starts the AGENTS.md card in Ad-hoc with the chosen agent, or leaves it in Backlog', () => {
  const onEnter: number[] = []
  const { db, api, boardId } = setup({ runner: { pump: () => {}, onEnter: (id: number) => { onEnter.push(id) } } as never })
  const { columns } = db.getBoard(boardId)
  const adhoc = columns.find((c) => c.name === 'Ad-hoc')!

  const { workflow, agentsMdTask } = api.createWorkflowFromTemplate(boardId, 'qa', 'QA', { harness: 'fake', model: ' big-model ' })
  const task = db.getTask(agentsMdTask!)
  expect(task).toMatchObject({ column_id: adhoc.id, harness: 'fake', model: 'big-model', title: 'Set up the QA workflow: test runner and AGENTS.md' })
  expect(task.description).toContain('## QA browser testing')
  expect(task.description).toContain('Discuss it with me first')
  expect(task.description).toContain(`"${workflow.name}" workflow`)
  expect(onEnter).toEqual([agentsMdTask])

  db.deleteTask(agentsMdTask!)
  db.deleteColumn(adhoc.id)
  const second = api.createWorkflowFromTemplate(boardId, 'default', 'Another', { harness: 'fake', model: '' })
  expect(db.getTask(second.agentsMdTask!)).toMatchObject({ column_id: columns.find((c) => c.shared_role === 'backlog')!.id, model: null })
})

test('createWorkflowFromTemplate falls back to a registered harness when the board\'s is gone', () => {
  const { db, api, boardId } = setup()
  const plan = db.getBoard(boardId).columns.find((c) => c.trigger)!
  db.updateColumn(plan.id, { trigger: { ...plan.trigger!, harness: 'uninstalled' } })
  const { workflow } = api.createWorkflowFromTemplate(boardId, 'default', 'Fresh', null)
  expect(db.getBoard(boardId).columns.filter((c) => c.workflow_id === workflow.id).map((c) => c.trigger?.harness)).toEqual(['fake', 'fake', 'fake'])
})

test('createWorkflowFromTemplate refuses bad input without creating anything', () => {
  const { db, api, boardId } = setup()
  const count = () => db.getBoard(boardId).columns.length
  const before = count()
  expect(() => api.createWorkflowFromTemplate(boardId, 'nope', 'X', null)).toThrow(/Unknown workflow template/)
  expect(() => api.createWorkflowFromTemplate(boardId, 'qa', 'X', { harness: 'ghost', model: '' })).toThrow(/Unknown harness/)
  expect(() => api.createWorkflowFromTemplate(boardId, 'default', 'default', null)).toThrow(/already exists/)
  db.saveSettings({ maxConcurrency: 3 })
  expect(() => api.createWorkflowFromTemplate(boardId, 'pr-review', 'Review PR', null)).toThrow(/4 parallel sessions/)
  expect(count()).toBe(before)
})
