export type Permission = 'read' | 'full'

export interface HarnessInfo {
  id: string
  name: string
  bin: string
  path: string | null
  version: string | null
  loggedIn: boolean
  authDetail: string
  models: string[]
  /** Effort levels for the harness, lowest to highest: the installed CLI's when it reports them, else the adapter's. */
  efforts?: string[]
  /** Effort levels per model id (an empty list: the model has no effort setting). */
  modelEfforts?: Record<string, string[]>
  /** Why the harness has no effort setting, when it has none. */
  effortNote?: string
  /** Sampling temperature range the harness accepts; absent when it has no temperature setting. */
  temperature?: { min: number; max: number }
  /** Model ids that take no temperature ('': no model chosen). Any other model is assumed to take one. */
  noTemperatureModels?: string[]
  added: boolean
}
