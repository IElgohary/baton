import { mkdirSync } from 'node:fs'
import { antigravity } from './antigravity'
import { claude } from './claude'
import { codex } from './codex'
import { opencode } from './opencode'
import { pi } from './pi'
import type { Harness } from './types'

/** Registered harnesses. The first one is the default for new boards. */
export const harnesses: Harness[] = [claude, codex, antigravity, pi, opencode]

let harnessesVersion = 0

export function getHarnessesVersion(): number {
  return harnessesVersion
}

export function registerAdded(h: Harness): void {
  if (h.cliEnv?.CLAUDE_CONFIG_DIR) {
    mkdirSync(h.cliEnv.CLAUDE_CONFIG_DIR, { recursive: true })
  }
  harnesses.push(h)
  harnessesVersion++
}

export function unregisterAdded(id: string): boolean {
  const idx = harnesses.findIndex((h) => h.id === id)
  if (idx === -1) return false
  harnesses.splice(idx, 1)
  harnessesVersion++
  return true
}

export function renameAdded(id: string, name: string): boolean {
  const idx = harnesses.findIndex((h) => h.id === id)
  if (idx === -1) return false
  harnesses[idx] = { ...harnesses[idx], name }
  harnessesVersion++
  return true
}
