import { expect, test } from 'vitest'
import { validateTriggerShape } from './columns'
import { agentsMdTaskDescription, agentsMdTaskTitle, NO_COMMANDS, setupTaskDescription, WORKFLOW_TEMPLATES, workflowTemplate } from './workflowTemplates'

test('the built-in templates are Default, Review PR and QA', () => {
  expect(WORKFLOW_TEMPLATES.map((t) => t.name)).toEqual(['Default', 'Review PR', 'QA'])
  expect(workflowTemplate('qa')?.name).toBe('QA')
  expect(workflowTemplate('nope')).toBeUndefined()
})

for (const t of WORKFLOW_TEMPLATES) {
  test(`${t.name}: stages, routes and AGENTS.md section hold together`, () => {
    const keys = t.stages.map((s) => s.key)
    expect(new Set(keys).size).toBe(keys.length)
    expect(t.stages.length).toBeGreaterThan(0)
    for (const s of t.stages) {
      if (!s.agent) continue
      for (const route of [s.agent.onSuccess, s.agent.onFailure]) {
        if (route !== undefined && route !== 'done') expect(keys, `${s.key} → ${route}`).toContain(route)
      }
      expect(s.agent.runners.length).toBeGreaterThan(0)
      for (const r of s.agent.runners) expect(r.prompt.trim()).not.toBe('')
      // The same rule the DB enforces: a fan-out never gets write access.
      const runners = s.agent.runners.map((r) => ({ harness: 'h', model: '', prompt: r.prompt }))
      expect(() => validateTriggerShape({ ...runners[0], permission: s.agent!.permission, onSuccess: null, onFailure: null,
        ...(runners.length > 1 ? { runners } : {}) })).not.toThrow()
    }
    // Prompts that point at an AGENTS.md section name one this template adds.
    const heading = t.agentsMd.split('\n')[0]
    expect(heading).toMatch(/^## /)
    for (const s of t.stages) for (const r of s.agent?.runners ?? []) {
      for (const [, name] of r.prompt.matchAll(/AGENTS\.md "([^"]+)"/g)) expect(heading).toBe(`## ${name}`)
    }
    expect(agentsMdTaskDescription(t, 'My flow')).toContain('"My flow" workflow')
    expect(agentsMdTaskDescription(t, 'My flow')).toContain(t.agentsMd)
  })
}

test('read-only review stages are told they cannot run commands, so they never fail a card for it', () => {
  const reviewers = WORKFLOW_TEMPLATES.flatMap((t) => t.stages)
    .filter((s) => s.agent?.permission === 'read' && s.key !== 'plan')
  expect(reviewers.map((s) => s.name)).toEqual(['Review', 'Review', 'Draft comments'])
  for (const s of reviewers) for (const r of s.agent!.runners) expect(r.prompt).toContain(NO_COMMANDS)
})

test('only QA has setup work: its card agrees the tooling with you before building and documenting it', () => {
  expect(WORKFLOW_TEMPLATES.filter((t) => t.setup).map((t) => t.id)).toEqual(['qa'])
  const qa = workflowTemplate('qa')!
  const text = setupTaskDescription(qa, 'QA')
  expect(text).toContain('Discuss it with me first')
  expect(text).toContain('qa-setup.md')
  expect(text).toContain('built-in HTML reporter')
  expect(text).toContain(qa.agentsMd)
  expect(agentsMdTaskTitle(qa, 'QA')).toBe('Set up the QA workflow: test runner and AGENTS.md')
  const plain = workflowTemplate('default')!
  expect(setupTaskDescription(plain, 'D')).toBe(agentsMdTaskDescription(plain, 'D'))
  expect(agentsMdTaskTitle(plain, 'D')).toBe("Add the D workflow's guidance to AGENTS.md")
})
