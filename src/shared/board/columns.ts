import { isEffort } from '../harnesses/effort'
import type { AgentRunnerConfig, Column, Trigger } from './types'

/** The ⚡ column verify cards wait in: one named Verify… or Ad-hoc. */
export const isVerifyColumn = (c: Pick<Column, 'name' | 'trigger'>) => Boolean(c.trigger) && /verif|ad-?hoc/i.test(c.name)

/** True when a column runs board scripts instead of an agent. */
export const isScriptColumn = (c: Pick<Column, 'script' | 'verify'> & Partial<Pick<Column, 'trigger'>>) =>
  Boolean(c.script ?? c.verify)

/** The default Ad-hoc column's prompt: the card itself is the instruction. */
export const ADHOC_PROMPT = '{{task.title}}\n\n{{task.description}}'

/** A defensive cap for renderer/DB input; real groups are normally two or three reviewers. */
export const MAX_RUNNERS = 16

/** One runner in canonical form. `effort` is left out when empty, so triggers without effort keep their JSON. */
const runnerOf = ({ harness, model, prompt, effort }: AgentRunnerConfig): AgentRunnerConfig =>
  effort ? { harness, model, prompt, effort } : { harness, model, prompt }

/** The effective runners of a trigger. An older trigger without `runners` is a group of one. */
export function runnerConfigs(t: Pick<Trigger, 'harness' | 'model' | 'prompt' | 'effort' | 'runners'>): AgentRunnerConfig[] {
  return t.runners && t.runners.length > 0
    ? t.runners.map(runnerOf)
    : [runnerOf({ harness: t.harness, model: t.model, prompt: t.prompt, effort: t.effort })]
}

/** True when this trigger starts several runners for one card. */
export const isFanout = (t: Pick<Trigger, 'harness' | 'model' | 'prompt' | 'effort' | 'runners'>) => runnerConfigs(t).length > 1

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export interface TriggerValidation {
  /** Known harness ids, when the caller has a registry (the API does; the DB does not). */
  isHarness?: (id: string) => boolean
  /** Optional configured concurrency limit; a group wider than it could never start. */
  maxConcurrency?: number
}

/**
 * Validate a trigger coming from the renderer or persisted JSON. Structural rules and the write-permission
 * guard live here so every entry point applies the same rules. Returns the trigger unchanged.
 */
export function validateTriggerShape(t: unknown, o: TriggerValidation = {}): Trigger {
  if (!isRecord(t)) throw new Error('Invalid trigger')
  const route = (v: unknown) => v === null || Number.isInteger(v)
  if (typeof t.harness !== 'string' || typeof t.model !== 'string' || typeof t.prompt !== 'string'
    || !route(t.onSuccess) || !route(t.onFailure)) {
    throw new Error('Invalid trigger')
  }
  if (t.effort !== undefined && !isEffort(t.effort)) throw new Error(`Invalid effort "${String(t.effort)}"`)
  if (t.permission !== 'read' && t.permission !== 'full') throw new Error(`Invalid permission "${String(t.permission)}"`)

  const raw = t.runners
  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.length === 0) throw new Error('Invalid trigger')
    if (raw.length > MAX_RUNNERS) throw new Error(`A column can run at most ${MAX_RUNNERS} agents at once`)
    for (const r of raw) {
      if (!isRecord(r) || typeof r.harness !== 'string' || !r.harness.trim()
        || typeof r.model !== 'string' || typeof r.prompt !== 'string') {
        throw new Error('Invalid trigger')
      }
      if (r.effort !== undefined && !isEffort(r.effort)) throw new Error(`Invalid effort "${String(r.effort)}"`)
      if (!r.prompt.trim()) throw new Error('Runner prompt is empty')
      if (o.isHarness && !o.isHarness(r.harness)) throw new Error(`Unknown harness "${r.harness}"`)
    }
  }

  const runners = runnerConfigs(t as unknown as Trigger)
  if (!runners[0].prompt.trim()) throw new Error('Trigger prompt is empty')
  if (!raw && o.isHarness && !o.isHarness(t.harness)) throw new Error(`Unknown harness "${t.harness}"`)
  if (t.permission === 'full' && runners.length > 1) {
    throw new Error('A full-auto column can only run one agent; use Read-only to fan out')
  }
  if (o.maxConcurrency !== undefined && runners.length > o.maxConcurrency) {
    throw new Error(`This column needs ${runners.length} parallel sessions, but Settings allow only ${o.maxConcurrency}. Raise the limit or remove a runner.`)
  }
  return t as unknown as Trigger
}

/**
 * Serialize a trigger in the canonical shape: one runner keeps the old top-level-only JSON, several runners
 * carry the list and mirror the first runner in the top-level fields for older code and databases.
 */
export function canonicalTrigger(t: Trigger): Trigger {
  const runners = runnerConfigs(t)
  const first = runners[0]
  // Drop any top-level effort first, so a stale one is cleared unless the first runner carries its own.
  const { effort: _effort, ...rest } = t
  const base: Trigger = { ...rest, harness: first.harness, model: first.model, prompt: first.prompt, ...(first.effort ? { effort: first.effort } : {}) }
  if (runners.length > 1) return { ...base, runners }
  const { runners: _runners, ...single } = base
  return single
}
