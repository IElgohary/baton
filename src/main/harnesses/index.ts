import { antigravity } from './antigravity'
import { claude } from './claude'
import { codex } from './codex'
import { pi } from './pi'
import type { Harness } from './types'

export { detectMagicMime } from './types'
export type { Harness, HarnessAttachment } from './types'
export type { HarnessUsageEvent } from './usage'
export { createHarnessApi, harnessArgs } from './api'
export type { HarnessApi, HarnessApiDeps, HarnessCache } from './api'

/** Registered harnesses. The first one is the default for new boards. */
export const harnesses: Harness[] = [claude, codex, antigravity, pi]
