import type { PushEvent } from '../../shared/app/types'
import type { SessionEvent } from '../../shared/execution/types'
import { PR_COMMENTS_ARTIFACT, parsePrCommentDrafts } from '../../shared/review/comment-drafts'
import type { Db } from './runner'
import type { startSession } from './session'

type SessionSpec = Parameters<typeof startSession>[0]
export type SessionUsage = NonNullable<SessionSpec['usage']>
export type SessionArtifact = Parameters<SessionSpec['onArtifact']>[0]

export interface SessionCallbackDeps {
  db: Pick<Db, 'setRunSession' | 'saveArtifact' | 'setPrCommentDrafts' | 'allocateUsageAttempt' | 'recordUsageObservation'>
  changed: () => void
}

export interface SessionCallbackOptions {
  taskId: number
  runId: number
  columnId: number
  attribution: SessionUsage['attribution']
  requestedModel: string
  /** True once the task is being deleted: a late callback must not write. */
  isDetached: () => boolean
}

/**
 * The callbacks every session passes to `startSession`: the harness session id, produced artifacts (a PR comment
 * draft is parsed too) and the usage attribution. `isDetached` is checked on the first two.
 */
export function sessionCallbacks(deps: SessionCallbackDeps, o: SessionCallbackOptions) {
  const { db } = deps
  return {
    onSessionId: (id: string) => {
      if (!o.isDetached()) db.setRunSession(o.runId, id)
    },
    onArtifact: (x: SessionArtifact) => {
      if (o.isDetached()) return
      db.saveArtifact({ task_id: o.taskId, run_id: o.runId, column_id: o.columnId, ...x })
      if (x.name === PR_COMMENTS_ARTIFACT) {
        const parsed = parsePrCommentDrafts(x.content, { forceDraftStatus: true })
        if (parsed) db.setPrCommentDrafts(o.taskId, parsed)
      }
      deps.changed()
    },
    usage: {
      attribution: o.attribution,
      runId: o.runId,
      requestedModel: o.requestedModel,
      allocateAttempt: (sessionId: string | null) => db.allocateUsageAttempt(sessionId),
      onObservation: (observation: Parameters<Db['recordUsageObservation']>[0]) => { db.recordUsageObservation(observation) }
    } satisfies SessionUsage
  }
}

/** Persist one session event and push it to the UI. Returns false when the run is already gone. */
export function recordEvent(
  deps: { db: Pick<Db, 'appendEvent'>; push: (e: PushEvent) => void },
  taskId: number,
  runId: number,
  event: SessionEvent
): boolean {
  if (!deps.db.appendEvent(runId, event)) return false
  deps.push({ type: 'session', runId, taskId, event })
  return true
}
