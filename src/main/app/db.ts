import { createHarnessRepository } from '../harnesses'
import type { PricingCatalog } from '../../shared/usage/pricing'
import { openConnection, migrate } from '../platform/db'
import { createAttachmentsRepository } from '../attachments'
import { createBoardRepository } from '../board'
import { createEpicsRepository } from '../epics'
import { createExecutionRepository } from '../execution'
import { createOverviewRepository } from '../overview'
import { createReviewRepository } from '../review'
import { createSearchRepository } from '../search'
import { createSettingsRepository } from '../settings'
import { createUsageRepository } from '../usage'
import { createVerificationRepository } from '../verification'

/**
 * The database: one SQLite file, opened and migrated, with every domain's repository merged into one flat object.
 * Each repository writes only the tables it owns (review and epic deletion are the listed exceptions); this file only
 * wires them together.
 */
export function createDb(file: string, pricingCatalog?: () => PricingCatalog) {
  const conn = openConnection(file)
  migrate(conn)
  const settings = createSettingsRepository(conn)
  const attachments = createAttachmentsRepository(conn)
  // Boards show their epics, but epics import boards: the board gets epics through this lazy link.
  const board = createBoardRepository(conn, { listEpics: (boardId) => epics.listEpics(boardId) })
  const epics = createEpicsRepository(conn, { board })
  const verification = createVerificationRepository(conn)
  const execution = createExecutionRepository(conn, { getTask: board.getTask })
  const review = createReviewRepository(conn, { getTask: board.getTask })
  const usage = createUsageRepository(conn, { getSettings: settings.getSettings, pricingCatalog })
  const search = createSearchRepository(conn)
  const overview = createOverviewRepository(conn, { getBoard: board.getBoard, listRuns: execution.listRuns })

  // Internal functions the other repositories call, or the recovery parts: not part of the Db API.
  const { clearEpic: _clearEpic, insertDraftTasks: _insertDraftTasks, recoverTasks, ...boardApi } = board
  const { listEpics: _listEpics, ...epicsApi } = epics
  const { recoverRuns, ...executionApi } = execution
  const { recoverVerificationRuns, ...verificationApi } = verification

  return {
    close: () => conn.close(),
    ...settings,
    ...attachments,
    ...boardApi,
    ...epicsApi,
    ...verificationApi,
    ...executionApi,
    ...review,
    ...usage,
    ...createHarnessRepository(conn),
    ...search,
    ...overview,
    /** After a restart: close runs that were cut off. Queued tasks stay queued. One transaction, in this order. */
    recover() {
      conn.tx(() => {
        recoverRuns()
        recoverVerificationRuns()
        recoverTasks()
      })
    }
  }
}

export type Db = ReturnType<typeof createDb>
