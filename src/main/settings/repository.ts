import type { Settings } from '../../shared/settings/types'
import type { Connection } from '../platform/db/connection'

const DEFAULT_SETTINGS: Settings = {
  maxConcurrency: 4, idleTimeoutMin: 10, maxTurns: 8, maxFailureBounces: 3, binPaths: {}, billingModes: {}, remoteAccess: false, browserEnabled: true,
  notifications: { question: true, done: true, failed: true, finished: true, epic: true, blocked: true }
}

export function createSettingsRepository(conn: Connection) {
  const { get, run } = conn
  function readSettings(): Settings {
    const row = get<{ value: string }>("SELECT value FROM settings WHERE key = 'app'")
    const saved: Partial<Settings> = row ? JSON.parse(row.value) : {}
    return { ...DEFAULT_SETTINGS, ...saved, notifications: { ...DEFAULT_SETTINGS.notifications, ...saved.notifications } }
  }


  return {
    // settings
    getSettings: readSettings,
    /** Missing keys fall back to the defaults. */
    saveSettings(s: Partial<Settings>) {
      run("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        JSON.stringify(s))
    },

    // usage observations (append-only history, independent of the current card/run rows)
    /**
     * Record one observation atomically with its token/charge details and cumulative checkpoint. An exact replay
     * returns the stored observation unchanged; a repeated cumulative total is stored for its timestamp but
     * counts zero. The stored collection state, not the observation's snapshot, decides coverage.
     */
  }
}

export type SettingsRepository = ReturnType<typeof createSettingsRepository>
