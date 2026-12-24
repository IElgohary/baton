import { useState } from 'react'
import type { BoardData } from '../../../shared/board/types'
import type { HarnessInfo } from '../../../shared/harnesses/types'
import { orderedWorkflows } from '../../../shared/board/workflows'
import { call, type Act } from '../app/api'
import { InlineEdit } from '../ui/InlineEdit'
import { boardScripts } from '../verification/script-config'
import { AddWorkflowDialog } from './AddWorkflowDialog'
import { BoardSettings } from './BoardSettings'

/** Board name, repo, a one-line summary of its settings, workflow lanes, a subtle verification gate, and settings. */
export function BoardHeader({ data, act, harnesses = [], laneFilter = null, onLaneFilter }: {
  data: BoardData; act: Act; harnesses?: HarnessInfo[]; laneFilter?: number | null; onLaneFilter?: (id: number | null) => void
}) {
  const { board } = data
  const workflows = data.workflows ?? []
  const [settings, setSettings] = useState(false)
  const [addingWorkflow, setAddingWorkflow] = useState(false)
  const checkCount = boardScripts(board).length
  const scriptsRequired = (board.scripts_required ?? board.verification_required) === 1
  const gate = scriptsRequired || checkCount > 0
  const gateLabel = scriptsRequired ? 'Verification required' : 'Verification configured'
  return (
    <header className="flex flex-wrap items-center gap-3 border-b border-neutral-200 px-4 py-2 dark:border-neutral-800">
      <InlineEdit value={board.name} className="min-w-0 flex-1 text-lg font-semibold md:flex-none md:shrink-0" onSave={(v) => act(call('renameBoard', board.id, v))} />
      <span className="hidden min-w-0 flex-1 truncate text-xs text-neutral-500 md:block" title={board.repo_path}>{board.repo_path}</span>
      {workflows.length > 1 && (
        <div data-workflow-filters className="flex w-full items-center gap-1 overflow-x-auto text-xs md:w-auto md:shrink-0">
          <button className={`shrink-0 rounded px-2 py-0.5 max-md:min-h-10 ${laneFilter === null ? 'bg-neutral-200 font-medium dark:bg-neutral-700' : 'hover:bg-neutral-200 dark:hover:bg-neutral-800'}`}
            onClick={() => onLaneFilter?.(null)}>All lanes</button>
          {orderedWorkflows(workflows, data.columns).map((w) => (
            <button key={w.id} data-workflow-filter={w.name} className={`shrink-0 rounded px-2 py-0.5 max-md:min-h-10 ${laneFilter === w.id ? 'bg-neutral-200 font-medium dark:bg-neutral-700' : 'hover:bg-neutral-200 dark:hover:bg-neutral-800'}`}
              onClick={() => onLaneFilter?.(w.id)}>{w.name}</button>
          ))}
        </div>
      )}
      <button className="shrink-0 rounded-md px-2 py-1 max-md:min-h-11 text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
        title="Add a workflow with its own entry column" onClick={() => setAddingWorkflow(true)}>+ Add workflow</button>
      {gate && (
        <span data-script-gate="true" data-verification-gate="true" className="shrink-0 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-xs text-emerald-700 dark:border-emerald-900/70 dark:bg-emerald-950/40 dark:text-emerald-300"
          title={`${gateLabel}: ${checkCount} trusted check${checkCount === 1 ? '' : 's'}`} aria-label={`${gateLabel}: ${checkCount} trusted check${checkCount === 1 ? '' : 's'}`}>
          ✓ <span>Scripts</span>
        </span>
      )}
      <button className="flex shrink-0 items-center gap-2 rounded-md px-2 py-1 text-xs text-neutral-500 hover:bg-neutral-200 dark:hover:bg-neutral-800"
        title="Board settings: base branch, scripts, delete" onClick={() => setSettings(true)}>
        <span className="hidden md:inline"><code>{board.base_branch}</code></span><span className="text-sm">⚙</span><span className="md:hidden">Settings</span>
      </button>
      {settings && <BoardSettings data={data} act={act} onClose={() => setSettings(false)} />}
      {addingWorkflow && <AddWorkflowDialog boardId={board.id} act={act} harnesses={harnesses} workflows={workflows} columns={data.columns} onClose={() => setAddingWorkflow(false)} />}
    </header>
  )
}
