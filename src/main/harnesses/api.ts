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
  exec: (bin: string, args: string[]) => Promise<ExecResult>
  resolveBin: (harnessId: string) => string | null
  /** Run a command line in a visible terminal window. */
  openTerminal: (argv: string[]) => Promise<void>
  cache: HarnessCache
}

/** Harness install, version and login state, probed once and reused until a refresh or a settings save. */
export function createHarnessApi(d: HarnessApiDeps) {
  return {
    async listHarnesses(refresh = false): Promise<HarnessInfo[]> {
      if (d.cache.value && !refresh) return d.cache.value
      const list = await Promise.all(d.harnesses.map(async (h): Promise<HarnessInfo> => {
        const path = d.resolveBin(h.id)
        const base = { id: h.id, name: h.name, bin: h.bin, path }
        if (!path) return { ...base, version: null, loggedIn: false, authDetail: 'Not installed', models: [] }
        const p = await h.probe((args) => d.exec(path, args))
        return { ...base, version: p.version, loggedIn: p.loggedIn, authDetail: p.detail, models: p.models }
      }))
      d.cache.value = list
      return list
    },
    async loginHarness(id: string) {
      const h = d.harnesses.find((x) => x.id === id)
      const path = d.resolveBin(id)
      if (!h || !path) throw new Error('Harness is not installed')
      await d.openTerminal([path, ...h.loginArgs])
    }
  }
}

export type HarnessApi = ReturnType<typeof createHarnessApi>

export const harnessArgs: { [K in keyof HarnessApi]: Check[] } = {
  listHarnesses: [opt(bool)],
  loginHarness: [str]
}
