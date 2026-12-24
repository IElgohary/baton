import { browserArgs } from './browser-api'
import type { Api } from './api'
import { mergeUnique } from './merge'
import type { Check } from '../platform/ipc-checks'
import { attachmentsArgs } from '../attachments'
import { createBoardArgs } from '../board'
import { deliveryArgs } from '../delivery'
import { epicsArgs } from '../epics'
import { executionArgs } from '../execution'
import { harnessArgs } from '../harnesses'
import { overviewArgs } from '../overview'
import { reviewArgs } from '../review'
import { searchArgs } from '../search'
import { settingsArgs } from '../settings'
import { usageArgs } from '../usage'
import { columnScriptArg, columnVerificationArg, verificationArgs } from '../verification'
import { deleteArgs } from './delete'
import { openArgs } from './open'
import { prSessionArgs } from './pr-session'
import { verifyCardArgs } from './verify-card'
import { workflowTemplateArgs } from './workflow-template'

/**
 * Argument checks for every API method, run before the method on each IPC call. Renderer input is untrusted:
 * a malformed call fails with a clear error instead of reaching the database, git or an agent. Each domain keeps the
 * checks for its own methods; this file only composes them. The type below makes TypeScript require an entry for
 * every API method, so a new method can't skip validation.
 * (Deeper checks — triggers, settings, branch names — live in the methods themselves.)
 */
export const ARGS: { [K in keyof Api]: Check[] } = mergeUnique(
  browserArgs,
  usageArgs,
  createBoardArgs({ columnScript: columnScriptArg, columnVerification: columnVerificationArg }),
  verificationArgs,
  executionArgs,
  attachmentsArgs,
  deliveryArgs,
  reviewArgs,
  epicsArgs,
  settingsArgs,
  harnessArgs,
  searchArgs,
  overviewArgs,
  deleteArgs,
  prSessionArgs,
  workflowTemplateArgs,
  verifyCardArgs,
  openArgs
)

/** Throws unless `name` is an API method and `args` pass its checks (no extra arguments). */
export function checkArgs(name: string, args: unknown[]): void {
  const checks = Object.hasOwn(ARGS, name) ? (ARGS as Record<string, Check[]>)[name] : undefined
  if (!checks) throw new Error(`Unknown method "${name}"`)
  if (args.length > checks.length || !checks.every((c, i) => c(args[i]))) throw new Error(`Invalid arguments for ${name}`)
}
