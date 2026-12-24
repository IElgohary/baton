import type { Check } from '../platform/ipc-checks'
import { id, str } from '../platform/ipc-checks'
import { attachmentIds } from '../attachments'
import type { ExecutionRepository } from './repository'
import type { Runner } from './runner'

export interface ExecutionApiDeps {
  db: Pick<ExecutionRepository, 'listArtifacts' | 'listRuns' | 'runEvents'>
  runner: Runner
}

/** Talking to a card's agent: answers, follow-ups, new sessions, retries, stops, and the run history. */
export function createExecutionApi(d: ExecutionApiDeps) {
  return {
    retryTask: (id: number) => d.runner.retry(id),
    /** Explicitly resume a paused environment-blocked card: rerun preflight, then continue the step. */
    resumeBlockedTask: (id: number) => d.runner.resumeBlocked(id),
    answerQuestion(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Answer is empty')
      d.runner.answer(id, text.trim(), attachmentIds)
    },
    /** A fresh session on the card with the user's instruction (any column; the card stays where it is). */
    newTaskSession(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Write an instruction for the new session')
      d.runner.newSession(id, text.trim(), attachmentIds)
    },
    followUpTask(id: number, text: string, attachmentIds: number[] = []) {
      if (!text.trim() && !attachmentIds.length) throw new Error('Follow-up message is empty')
      d.runner.followUp(id, text.trim(), attachmentIds)
    },
    stopTask: (id: number) => d.runner.stop(id),
    listArtifacts: (taskId: number) => d.db.listArtifacts(taskId),
    listRuns: (taskId: number) => d.db.listRuns(taskId),
    getRunEvents: (runId: number) => d.db.runEvents(runId)
  }
}

export type ExecutionApi = ReturnType<typeof createExecutionApi>

export const executionArgs: { [K in keyof ExecutionApi]: Check[] } = {
  retryTask: [id],
  resumeBlockedTask: [id],
  answerQuestion: [id, str, attachmentIds],
  followUpTask: [id, str, attachmentIds],
  newTaskSession: [id, str, attachmentIds],
  stopTask: [id],
  listArtifacts: [id],
  listRuns: [id],
  getRunEvents: [id]
}
