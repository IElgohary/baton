import { antigravity } from './antigravity'
import { claude } from './claude'
import { codex } from './codex'
import { pi } from './pi'
import type { Harness } from './types'

/** Registered harnesses. The first one is the default for new boards. */
export const harnesses: Harness[] = [claude, codex, antigravity, pi]

export function registerAdded(h: Harness): void {
  harnesses.push(h)
}

export function unregisterAdded(id: string): boolean {
  const idx = harnesses.findIndex((h) => h.id === id)
  if (idx === -1) return false
  harnesses.splice(idx, 1)
  return true
}

export function renameAdded(id: string, name: string): boolean {
  const idx = harnesses.findIndex((h) => h.id === id)
  if (idx === -1) return false
  harnesses[idx] = { ...harnesses[idx], name }
  return true
}
