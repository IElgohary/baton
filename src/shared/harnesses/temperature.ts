import type { Task, Trigger } from '../board/types'
import type { HarnessInfo } from './types'

/** The lowest and highest sampling temperature a card, column or run may store. */
export const TEMPERATURE_MIN = 0
export const TEMPERATURE_MAX = 2

/** Goal-based starting points for the temperature inputs. Storage stays a plain number; users may type any value. */
export const TEMPERATURE_PRESETS: readonly { value: number; label: string; recommendation: string }[] = [
  { value: 0, label: 'Deterministic', recommendation: 'Build, bug fixes, writing tests, refactors — repeatable, minimal drift' },
  { value: 0.1, label: 'Strict', recommendation: 'Code review, PR review, verification — thorough, low hallucination' },
  { value: 0.3, label: 'Balanced', recommendation: 'Planning, architecture, technical specs — structured with light exploration' },
  { value: 0.7, label: 'Exploratory', recommendation: 'Brainstorming, ideation, exploring alternatives — broader creativity' },
]

/** A usable temperature: a finite number in [0, 2]. 0 is valid. */
export const isTemperature = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= TEMPERATURE_MIN && value <= TEMPERATURE_MAX

/** Whether to offer a temperature for this agent and model ('': no model chosen). */
export const offersTemperature = (harness: Pick<HarnessInfo, 'temperature' | 'noTemperatureModels'> | undefined, model: string): boolean =>
  Boolean(harness?.temperature) && !harness?.noTemperatureModels?.includes(model)

/**
 * The temperature a card's run uses: the card's own (0 included), else the trigger's when it runs the same harness,
 * else undefined (the harness default).
 */
export function effectiveTemperature(
  task: Pick<Task, 'temperature'>,
  trigger: Pick<Trigger, 'harness' | 'temperature'> | null | undefined,
  harnessId: string,
): number | undefined {
  if (task.temperature != null) return task.temperature
  if (trigger && harnessId === trigger.harness && trigger.temperature != null) return trigger.temperature
  return undefined
}

/** Display form: integers keep one decimal place (1 → '1.0'); other values print as they are (0.25 → '0.25'). */
export const formatTemperature = (value: number | null | undefined): string =>
  value == null ? '' : Number.isInteger(value) ? value.toFixed(1) : String(value)
