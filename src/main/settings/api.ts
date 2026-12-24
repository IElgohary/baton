import { bool, opt } from '../platform/ipc-checks'
import { NOTIFY_KINDS, type RemoteAccess, type Settings } from '../../shared/settings/types'
import type { Check } from '../platform/ipc-checks'
import { obj } from '../platform/ipc-checks'
import type { SettingsRepository } from './repository'

export interface SettingsApiDeps {
  db: Pick<SettingsRepository, 'getSettings' | 'saveSettings'>
  /** Remote access status, from the remote server; absent when the server isn't wired. */
  remoteAccess?: () => RemoteAccess
  /** Runs after a successful save (the harness list cache clears here). */
  onSaved: () => void
}

export function createSettingsApi(d: SettingsApiDeps) {
  return {
    getSettings: () => d.db.getSettings(),
    getRemoteAccess: (): RemoteAccess => d.remoteAccess?.() ?? { urls: [], error: 'Not available' },
    saveSettings(s: Omit<Settings, 'browserEnabled'> & Partial<Pick<Settings, 'browserEnabled'>>) {
      const int = (v: unknown, min: number, max: number) => Number.isInteger(v) && (v as number) >= min && (v as number) <= max
      if (!s || !int(s.maxConcurrency, 1, 16) || !int(s.idleTimeoutMin, 1, 1440) || !int(s.maxTurns, 1, 100)
        || !int(s.maxFailureBounces, 0, 50)
        || typeof s.binPaths !== 'object' || s.binPaths === null || Object.values(s.binPaths).some((v) => typeof v !== 'string')
        || (s.billingModes !== undefined && (typeof s.billingModes !== 'object' || s.billingModes === null || Array.isArray(s.billingModes) || Object.entries(s.billingModes).some(([k, v]) => !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(k) || !['unknown', 'metered', 'subscription'].includes(v))))
        || typeof s.notifications !== 'object' || s.notifications === null || NOTIFY_KINDS.some((k) => typeof s.notifications[k] !== 'boolean')
        || (s.browserEnabled !== undefined && typeof s.browserEnabled !== 'boolean')
        || typeof s.remoteAccess !== 'boolean') {
        throw new Error('Invalid settings')
      }
      const notifications = Object.fromEntries(NOTIFY_KINDS.map((k) => [k, s.notifications[k]])) as Settings['notifications']
      d.db.saveSettings({
        maxConcurrency: s.maxConcurrency, idleTimeoutMin: s.idleTimeoutMin, maxTurns: s.maxTurns,
        maxFailureBounces: s.maxFailureBounces, binPaths: s.binPaths, billingModes: s.billingModes ?? {}, notifications, remoteAccess: s.remoteAccess,
        browserEnabled: s.browserEnabled ?? d.db.getSettings().browserEnabled
      })
      d.onSaved()
    }
  }
}

export type SettingsApi = ReturnType<typeof createSettingsApi>

export const settingsArgs: { [K in keyof SettingsApi]: Check[] } = {
  getSettings: [],
  saveSettings: [(v) => obj(v) && opt(bool)((v as Record<string, unknown>).browserEnabled)],
  getRemoteAccess: []
}
