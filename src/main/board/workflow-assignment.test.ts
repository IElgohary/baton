import { describe, expect, it } from 'vitest'
import { assertWorkflowOnBoard, workflowForMovedTask, workflowForNewTask } from './workflow-assignment'

describe('assertWorkflowOnBoard', () => {
  it('allows a workflow on the same board', () => {
    expect(() => assertWorkflowOnBoard({ board_id: 1 }, 1)).not.toThrow()
  })

  it('rejects a workflow on another board', () => {
    expect(() => assertWorkflowOnBoard({ board_id: 2 }, 1)).toThrow('Workflow is on another board')
  })
})

describe('workflowForNewTask', () => {
  const inLane = { workflow_id: 10 }
  const shared = { workflow_id: null }

  it('derives the column\'s workflow when none is requested', () => {
    expect(workflowForNewTask(undefined, inLane, 99)).toBe(10)
  })

  it('falls back to the board\'s default for a shared column', () => {
    expect(workflowForNewTask(undefined, shared, 99)).toBe(99)
  })

  it('has no workflow when the column and the board have none', () => {
    expect(workflowForNewTask(undefined, shared, null)).toBeNull()
  })

  it('uses null as "no workflow", even when the column has one', () => {
    expect(workflowForNewTask(null, inLane, 99)).toBeNull()
  })

  it('uses a requested workflow over the column\'s', () => {
    expect(workflowForNewTask(7, inLane, 99)).toBe(7)
  })
})

describe('workflowForMovedTask', () => {
  const base = {
    requested: undefined as number | null | undefined,
    task: { workflow_id: null as number | null },
    sourceSharedRole: null as string | null,
    target: { workflow_id: null as number | null },
    defaultWorkflowId: null as number | null
  }
  const move = (over: Partial<typeof base>) => workflowForMovedTask({ ...base, ...over })

  it('uses a requested workflow, and null as "none"', () => {
    expect(move({ requested: 7, target: { workflow_id: 10 }, task: { workflow_id: 11 } })).toBe(7)
    expect(move({ requested: null, target: { workflow_id: 10 }, task: { workflow_id: 11 } })).toBeNull()
  })

  it('takes the target\'s workflow when the card leaves the shared Backlog', () => {
    expect(move({ sourceSharedRole: 'backlog', target: { workflow_id: 10 }, task: { workflow_id: 11 } })).toBe(10)
  })

  it('takes the target\'s workflow when the card has none', () => {
    expect(move({ target: { workflow_id: 10 }, task: { workflow_id: null } })).toBe(10)
  })

  it('keeps the card\'s own workflow when it leaves an exclusive lane for another', () => {
    expect(move({ target: { workflow_id: 10 }, task: { workflow_id: 11 } })).toBe(11)
  })

  it('keeps the card\'s workflow when the target is shared', () => {
    expect(move({ target: { workflow_id: null }, task: { workflow_id: 11 } })).toBe(11)
  })

  it('falls back to the board\'s default when neither the card nor the target has one', () => {
    expect(move({ target: { workflow_id: null }, task: { workflow_id: null }, defaultWorkflowId: 99 })).toBe(99)
  })

  it('has no workflow when nothing supplies one', () => {
    expect(move({})).toBeNull()
  })

  it('does not let a shared Backlog card take a shared target\'s missing workflow', () => {
    expect(move({ sourceSharedRole: 'backlog', target: { workflow_id: null }, task: { workflow_id: 11 } })).toBe(11)
  })
})
