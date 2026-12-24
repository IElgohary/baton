/** Kinds of system notification, each switchable in Settings. */
export const NOTIFY_KINDS = ['question', 'done', 'failed', 'finished', 'epic', 'blocked'] as const

export type NotifyKind = (typeof NOTIFY_KINDS)[number]

export interface Settings {
  maxConcurrency: number
  idleTimeoutMin: number
  /** Turns per session before giving up when the agent never reports [DONE]/[FAILED]. */
  maxTurns: number
  /** Max automatic onFailure bounces before stopping (0 disables automatic bouncing). */
  maxFailureBounces: number
  binPaths: Record<string, string>
  /** User-selected payment method by provider; missing entries remain unknown. */
  billingModes?: Record<string, 'unknown' | 'metered' | 'subscription'>
  notifications: Record<NotifyKind, boolean>
  /** Serve the app to this machine's Tailscale network. */
  remoteAccess: boolean
  /** Allow new card sessions with a capable harness to use the card browser. */
  browserEnabled: boolean
}

/** Where the app can be opened remotely: links carrying the access token, or why it can't be. */
export interface RemoteAccess {
  urls: string[]
  error: string | null
}
