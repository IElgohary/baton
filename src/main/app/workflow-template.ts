import { opt } from '../platform/ipc-checks'
import { isEffort } from '../../shared/harnesses/effort'
import { agentsMdTaskTitle, setupTaskDescription } from '../../shared/board/workflowTemplates'
import { validateTriggerShape, isVerifyColumn } from '../../shared/board/columns'
import { workflowTemplate } from '../../shared/board/workflowTemplates'
import type { Harness } from '../harnesses'
import type { Runner } from '../execution'
import { id, nullable, queryStr, shape, str, type Check } from '../platform/ipc-checks'
import type { Db } from './db'

export interface WorkflowTemplateDeps {
  db: Db
  runner: Runner
  harnesses: Harness[]
}

/**
 * Adds a built-in workflow template as a new workflow, and optionally a card that writes the template's AGENTS.md
 * guidance into the repository. Both happen in one place, so the card can refer to the new workflow.
 */
export function createWorkflowTemplateApi(d: WorkflowTemplateDeps) {
  return {
    /**
     * Add a built-in workflow template's stages as a new workflow. With `agentsMd`, also add a card that merges the
     * template's AGENTS.md section into the repository, run by that harness and model: in the board's Ad-hoc ⚡ column
     * (it starts right away), or in Backlog when the board has none.
     */
    createWorkflowFromTemplate(boardId: number, templateId: string, name: string, agentsMd: { harness: string; model: string; effort?: string } | null) {
      const template = workflowTemplate(templateId)
      if (!template) throw new Error(`Unknown workflow template "${templateId}"`)
      const isHarness = (id: string) => d.harnesses.some((h) => h.id === id)
      if (agentsMd && !isHarness(agentsMd.harness)) throw new Error(`Unknown harness "${agentsMd.harness}"`)
      if (agentsMd?.effort !== undefined && !isEffort(agentsMd.effort)) throw new Error(`Invalid effort "${agentsMd.effort}"`)
      const { columns } = d.db.getBoard(boardId)
      // Everything that can fail is checked before the workflow is written, so a refusal leaves the board unchanged.
      const target = agentsMd ? columns.find(isVerifyColumn) ?? columns.find((c) => c.shared_role === 'backlog') : undefined
      if (agentsMd && !target) throw new Error('The board has no Ad-hoc or Backlog column for the AGENTS.md card')
      const boardHarness = columns.find((c) => c.trigger)?.trigger?.harness
      const harness = boardHarness && isHarness(boardHarness) ? boardHarness : d.harnesses[0]?.id
      if (!harness) throw new Error('No agent harness is available for the workflow\'s stages')
      const maxConcurrency = d.db.getSettings().maxConcurrency
      const index = (key?: string) => key === undefined ? null : key === 'done' ? 'done' as const : template.stages.findIndex((s) => s.key === key)
      const stages = template.stages.map((st) => {
        if (!st.agent) return { name: st.name, role: st.role, trigger: null, onSuccess: null, onFailure: null }
        const runners = st.agent.runners.map((r) => ({ harness, model: '', prompt: r.prompt })) // '' = the harness's default model
        const trigger = { ...runners[0], permission: st.agent.permission, ...(runners.length > 1 ? { runners } : {}) }
        // The same checks as a column edit: known harness, and a parallel group that fits the concurrency setting.
        validateTriggerShape({ ...trigger, onSuccess: null, onFailure: null }, { isHarness, maxConcurrency })
        return { name: st.name, role: st.role, trigger, onSuccess: index(st.agent.onSuccess), onFailure: index(st.agent.onFailure) }
      })
      const workflow = d.db.createWorkflowWithStages(boardId, name, stages)
      let agentsMdTask: number | null = null
      if (agentsMd && target) {
        agentsMdTask = d.db.createTask(boardId, target.id, agentsMdTaskTitle(template, workflow.name), setupTaskDescription(template, workflow.name))
        d.db.updateTask(agentsMdTask, { harness: agentsMd.harness, model: agentsMd.model.trim() || null, effort: agentsMd.effort || null })
        d.db.setGuidance(workflow.id, agentsMdTask)
        d.runner.onEnter(agentsMdTask)
      }
      return { workflow, agentsMdTask }
    }
  }
}

export type WorkflowTemplateApi = ReturnType<typeof createWorkflowTemplateApi>

export const workflowTemplateArgs: { [K in keyof WorkflowTemplateApi]: Check[] } = {
  createWorkflowFromTemplate: [id, queryStr, str, nullable(shape({ harness: queryStr, model: queryStr, effort: opt(isEffort) }))],
}
