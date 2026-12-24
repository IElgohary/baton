import { createBrowserApi } from './browser-api'
import { type Browsers } from './browser'
import { type BrowserStream } from './browser-stream'
import type { RemoteAccess } from '../../shared/settings/types'
import type { TaskVerification } from '../../shared/verification/types'
import { createAttachmentsApi, type AttachmentTarget, type Attachments } from '../attachments'
import { createBoardApi } from '../board'
import { createDeliveryApi, type Finisher } from '../delivery'
import { createEpicsApi, type Breakdowns } from '../epics'
import { createExecutionApi, type Runner } from '../execution'
import { createHarnessApi, type Harness, type HarnessCache } from '../harnesses'
import { createOverviewApi } from '../overview'
import type { Git } from '../platform/git'
import type { ExecResult } from '../platform/proc'
import { createReviewApi, type Prs, type ReviewGuides } from '../review'
import { createSearchApi } from '../search'
import { createSettingsApi } from '../settings'
import { createUsageApi, type Limits, type PricingCatalogService, type ProviderBillingService } from '../usage'
import { createVerificationApi, validColumnScript, validColumnVerification, type Verifier } from '../verification'
import { createDeleteApi } from './delete'
import type { Db } from './db'
import { createOpenApi } from './open'
import { mergeUnique } from './merge'
import { createPrSessionApi } from './pr-session'
import { createVerifyCardApi } from './verify-card'
import { createWorkflowTemplateApi } from './workflow-template'

export interface ApiDeps {
  db: Db
  runner: Runner
  verifier?: Pick<Verifier, 'run'>
  /** The same live verification snapshot the finish gate uses. */
  verification?: (taskId: number) => Promise<TaskVerification>
  breakdowns: Breakdowns
  finisher: Finisher
  prs: Prs
  reviewGuides?: ReviewGuides
  browsers?: Pick<Browsers, 'destroy' | 'getState' | 'newTab' | 'closeTab' | 'selectTab' | 'navigate' | 'back' | 'forward' | 'reload' | 'view'>
  /** Pointer, keyboard and scroll input for a card's page (the remote view and the desktop window both use it). */
  browserInput?: Pick<BrowserStream, 'click' | 'type' | 'key' | 'scroll'>
  git: Git
  harnesses: Harness[]
  /** Electron userData directory, used for per-harness config directories. */
  userData?: string
  /** The isolated limit refresh service; reads are side-effect free, refreshes are explicit. */
  limits: Limits
  pricing?: PricingCatalogService
  billing?: ProviderBillingService
  exec: (bin: string, args: string[], opts?: { env?: Record<string, string> }) => Promise<ExecResult>
  /** Request/response process for harness catalogs (e.g. per-model effort levels). Defaults to the real runner. */
  runRpc?: (bin: string, args: string[], lines: string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult>
  resolveBin: (harnessId: string) => string | null
  attachments?: Attachments
  pickAttachments?: () => Promise<string[]>
  pickDirectory: () => Promise<string | null>
  openPath: (path: string) => Promise<void>
  /** Open an http(s) URL in the browser. */
  openExternal: (url: string) => Promise<void>
  /** Run a command line in a visible terminal window. */
  openTerminal: (argv: string[]) => Promise<void>
  remoteAccess?: () => RemoteAccess
}

/**
 * Everything the renderer can call. Each key becomes an IPC channel (see index.ts).
 * Methods starting with "list" or "get" are reads; every other call tells the renderer to refetch.
 *
 * This file only composes: each domain's methods live in its own `api.ts`, and the operations that span several
 * domains live beside this file. Every port passed to a domain is a lazy wrapper, so a stub dependency is never read
 * at construction time.
 */
export function createApi(d: ApiDeps) {
  /** The harness probe is cached until a refresh or a settings save clears it. */
  const harnessCache: HarnessCache = { value: null }
  /** Attachments and epic-scoped operations need their target to exist; the lookup needs the database. */
  const assertTarget = (target: AttachmentTarget) => {
    if (target.kind === 'task') d.db.getTask(target.id)
    else if (!d.db.getEpic(target.id)) throw new Error(`Epic ${target.id} not found`)
  }

  const combined = createVerifyCardApi(d)
  return mergeUnique(
    createBrowserApi(d),
    createBoardApi({
      db: d.db,
      git: d.git,
      ports: {
        includeInCombined: combined.includeInCombined,
        archiveBrowser: async (id) => { await d.browsers?.destroy(id, { allowRestore: true }) },
        onEnter: (taskId) => d.runner.onEnter(taskId),
        pump: () => d.runner.pump(),
        removeDoneWorktrees: () => d.finisher.removeDone(),
        pickDirectory: () => d.pickDirectory(),
        isHarness: (id) => d.harnesses.some((h) => h.id === id),
        defaultHarness: () => d.harnesses[0]?.id,
        maxConcurrency: () => d.db.getSettings().maxConcurrency,
        getEpic: (id) => d.db.getEpic(id),
        validColumnScript,
        validColumnVerification
      }
    }),
    createVerificationApi({
      db: d.db, git: d.git, verifier: d.verifier, verification: d.verification
    }),
    createExecutionApi({ db: d.db, runner: d.runner }),
    createAttachmentsApi({
      attachments: d.attachments,
      pickAttachments: d.pickAttachments,
      assertTarget,
      openPath: (path) => d.openPath(path)
    }),
    createDeliveryApi({
      db: d.db,
      finisher: d.finisher,
      breakdowns: d.breakdowns,
      isGuideRunning: (cardId) => !!d.reviewGuides?.isRunning(cardId)
    }),
    createReviewApi({ db: d.db, prs: d.prs, reviewGuides: d.reviewGuides, git: d.git }),
    createEpicsApi({ db: d.db, breakdowns: d.breakdowns }),
    createUsageApi({ db: d.db, pricing: d.pricing, billing: d.billing, limits: d.limits }),
    createSettingsApi({
      db: d.db,
      remoteAccess: d.remoteAccess,
      onSaved: () => { harnessCache.value = null }
    }),
    createHarnessApi({ db: d.db, limits: d.limits, userData: d.userData, runRpc: d.runRpc,
      harnesses: d.harnesses, exec: d.exec, resolveBin: d.resolveBin, openTerminal: d.openTerminal, cache: harnessCache
    }),
    createSearchApi({ db: d.db }),
    createOverviewApi({ db: d.db, breakdowns: d.breakdowns }),
    createDeleteApi({ browsers: d.browsers,
      db: d.db, runner: d.runner, breakdowns: d.breakdowns, finisher: d.finisher,
      attachments: d.attachments, reviewGuides: d.reviewGuides
    }),
    createPrSessionApi({ db: d.db, prs: d.prs, runner: d.runner, harnesses: d.harnesses }),
    createWorkflowTemplateApi({ db: d.db, runner: d.runner, harnesses: d.harnesses }),
    combined.api,
    createOpenApi({ attachments: d.attachments,
      db: d.db,
      openPath: (path) => d.openPath(path),
      openExternal: (url) => d.openExternal(url)
    })
  )
}

export type Api = ReturnType<typeof createApi>
