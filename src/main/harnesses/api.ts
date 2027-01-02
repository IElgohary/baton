import { runRpc as runRpcProcess, withServer } from '../platform/proc'
import { getHarnessesVersion } from './registry'
function validateHarnessName(raw: string, existing: Harness[], excludeId?: string): string {
  const name = raw.trim()
  if (!name) throw new Error('Name cannot be empty')
  if (name.length > 40) throw new Error('Name must be 40 characters or fewer')
  const lower = name.toLowerCase()
  const collision = existing.find((h) => h.id !== excludeId && h.name.toLowerCase() === lower)
  if (collision) throw new Error(`A harness named "${collision.name}" already exists`)
  return name
}

import { rm } from 'node:fs/promises'
import { registerAdded, renameAdded, unregisterAdded } from './registry'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { claudeAccount } from './claude'
import { type RunRpc, type RunServer } from './types'
import type { HarnessInfo } from '../../shared/harnesses/types'
import type { ExecResult } from '../platform/proc'
import type { Check } from '../platform/ipc-checks'
import { str, opt, bool } from '../platform/ipc-checks'
import type { Harness } from './types'

/** The last harness probe. The app owns the object and clears `value` when settings change. */
export interface HarnessCache {
  value: HarnessInfo[] | null
}

export interface HarnessApiDeps {
  harnesses: Harness[]
  exec: (bin: string, args: string[], opts?: { env?: Record<string, string> }) => Promise<ExecResult>
  /** Request/response process for harness catalogs (e.g. per-model effort levels). Defaults to the real runner. */
  runRpc?: (bin: string, args: string[], lines: string[], opts?: { timeoutMs?: number; env?: Record<string, string> }) => Promise<ExecResult>
  db: ReturnType<typeof import('./repository').createHarnessRepository>
  limits: { remove(id: string): void }
  userData?: string
  resolveBin: (harnessId: string) => string | null
  /** Run a command line in a visible terminal window. */
  openTerminal: (argv: string[]) => Promise<void>
  cache: HarnessCache
}

/** Harness install, version and login state, probed once and reused until a refresh or a settings save. */
export function createHarnessApi(d: HarnessApiDeps) {
  let cachedHarnessesVersion = -1
  return {
    async listHarnesses(refresh = false): Promise<HarnessInfo[]> {
      const version = getHarnessesVersion()
      if (d.cache.value && !refresh && cachedHarnessesVersion === version) return d.cache.value
      const addedIds = new Set(d.db.listAddedHarnesses().map((r) => r.id))

      const list = await Promise.all(d.harnesses.map(async (h): Promise<HarnessInfo> => {
        const path = d.resolveBin(h.id)
        // The adapter's static effort levels are reported even when the CLI is missing: users can configure it first.
        const noTemperatureModels = (models: string[]) => h.acceptsTemperature && ['', ...models].filter((m) => !h.acceptsTemperature!(m))
        const base = { id: h.id, name: h.name, bin: h.bin, path, efforts: h.efforts, effortNote: h.effortNote, temperature: h.temperature, noTemperatureModels: noTemperatureModels([]), added: addedIds.has(h.id) }
        if (!path) return { ...base, version: null, loggedIn: false, authDetail: 'Not installed', models: [] }
        const env = h.cliEnv ? { ...process.env as Record<string, string>, ...h.cliEnv } : undefined
        const rpc: RunRpc = (args, lines, opts) => (d.runRpc ?? runRpcProcess)(path, args, lines, env ? { ...opts, env } : opts)
        const serve: RunServer = (args, extra, use) => withServer(path, args, use, { env: { ...process.env, ...h.cliEnv, ...extra } })
        const p = await h.probe((args) => d.exec(path, args, env ? { env } : undefined), rpc, serve)
        return {
          ...base,
          version: p.version,
          loggedIn: p.loggedIn,
          authDetail: p.detail,
          models: p.models,
          // The CLI's own levels win; otherwise the adapter's static list stands.
          efforts: p.efforts?.length ? p.efforts : h.efforts,
          modelEfforts: p.modelEfforts,
          noTemperatureModels: noTemperatureModels(p.models)
        }
      }))
      cachedHarnessesVersion = version
      d.cache.value = list
      return list
    },
    async addHarness(type: string, name: string): Promise<string> {
      if (type !== 'claude') throw new Error('Unknown harness type')
      const trimmed = validateHarnessName(name, d.harnesses)
      if (!d.userData) throw new Error('userData path is not configured')
      const existingIds = new Set([
        ...d.harnesses.map((h) => h.id),
        ...d.db.listAddedHarnesses().map((r) => r.id)
      ])
      let id = `claude-${randomBytes(4).toString('hex')}`
      while (existingIds.has(id)) {
        id = `claude-${randomBytes(4).toString('hex')}`
      }
      const configDir = join(d.userData, 'harnesses', id)
      d.db.addAddedHarness({ id, type: 'claude', name: trimmed, created_at: Date.now() })
      try {
        registerAdded(claudeAccount({ id, name: trimmed, configDir }))
      } catch (err) {
        d.db.removeAddedHarness(id)
        throw err
      }
      d.cache.value = null
      return id
    },
    async renameHarness(id: string, name: string): Promise<void> {
      const row = d.db.listAddedHarnesses().find((r) => r.id === id)
      if (!row) {
        if (d.harnesses.some((h) => h.id === id)) throw new Error('Built-in harnesses cannot be renamed')
        throw new Error(`Harness "${id}" not found`)
      }
      const trimmed = validateHarnessName(name, d.harnesses, id)
      d.db.renameAddedHarness(id, trimmed)
      renameAdded(id, trimmed)
      d.cache.value = null
    },
    async removeHarness(id: string): Promise<void> {
      const row = d.db.listAddedHarnesses().find((r) => r.id === id)
      if (!row) {
        if (d.harnesses.some((h) => h.id === id)) throw new Error('Built-in harnesses cannot be removed')
        throw new Error(`Harness "${id}" not found`)
      }
      const boards = d.db.findBoardsUsingHarness(id)
      if (boards.length > 0) {
        throw new Error(`"${row.name}" is used by boards: ${boards.join(', ')}. Change those columns and cards first.`)
      }
      d.db.removeAddedHarness(id)
      unregisterAdded(id)
      d.limits.remove(id)
      if (d.userData) {
        await rm(join(d.userData, 'harnesses', id), { recursive: true, force: true })
      }
      d.cache.value = null
    },
    async loginHarness(id: string) {
      const h = d.harnesses.find((x) => x.id === id)
      const path = d.resolveBin(id)
      if (!h || !path) throw new Error('Harness is not installed')
      const envPrefix = h.cliEnv
        ? ['/usr/bin/env', ...Object.entries(h.cliEnv).map(([k, v]) => `${k}=${v}`)]
        : []
      await d.openTerminal([...envPrefix, path, ...h.loginArgs])
    }
  }
}

export type HarnessApi = ReturnType<typeof createHarnessApi>

export const harnessArgs: { [K in keyof HarnessApi]: Check[] } = {
  addHarness: [str, str], renameHarness: [str, str], removeHarness: [str],
  listHarnesses: [opt(bool)],
  loginHarness: [str]
}
