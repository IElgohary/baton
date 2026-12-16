import { antigravity } from './antigravity'
import { claude } from './claude'
import { codex } from './codex'
import { pi } from './pi'
import type { Harness } from './types'

/** Registered harnesses. The first one is the default for new boards. */
export const harnesses: Harness[] = [claude, codex, antigravity, pi]
