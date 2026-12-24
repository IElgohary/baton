import { opt } from '../platform/ipc-checks'
import { isEffort } from '../../shared/harnesses/effort'
import type { Harness } from '../harnesses'
import type { Prs } from '../review'
import type { Runner } from '../execution'
import { id, str, type Check } from '../platform/ipc-checks'
import type { Db } from './db'

export interface PrSessionDeps {
  db: Db
  prs: Prs
  runner: Runner
  harnesses: Harness[]
}

/** Opens (or reuses) a card for a pull request and starts its review session with the chosen agent. */
export function createPrSessionApi(d: PrSessionDeps) {
  return {
    async openPrSession(boardId: number, number: number, harness: string, model: string, effort?: string) {
      if (!d.harnesses.some((h) => h.id === harness)) throw new Error(`Unknown harness "${harness}"`)
      if (effort !== undefined && !isEffort(effort)) throw new Error(`Invalid effort "${effort}"`)
      const res = await d.prs.getPrContext(boardId, number)
      if (!res.reused) {
        d.db.updateTask(res.task.id, { harness, model: model || null, effort: effort || null })
        d.runner.startAdhoc(res.task.id)
      }
      return { task: d.db.getTask(res.task.id), reused: res.reused }
    }
  }
}

export type PrSessionApi = ReturnType<typeof createPrSessionApi>

export const prSessionArgs: { [K in keyof PrSessionApi]: Check[] } = {
  openPrSession: [id, id, str, str, opt(isEffort)],
}
