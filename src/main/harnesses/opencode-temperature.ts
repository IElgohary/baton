/**
 * Puts a temperature into OpenCode's inline config (`OPENCODE_CONFIG_CONTENT`), keeping every other key.
 */

/**
 * Returns the OpenCode config JSON with `temperature` set for `o.agent` and, when `o.model` names a
 * provider/model pair, marks that model as accepting a temperature.
 */
export function withOpenCodeTemperature(o: {
  /** Existing config JSON, if any. */
  base: string | undefined
  /** The OpenCode agent the session runs, e.g. 'build' or 'plan'. */
  agent: string
  /** 'provider/model', e.g. 'lmstudio/qwen/qwen3-35b'. '' means the default model. */
  model: string
  temperature: number
}): string {
  const config = o.base?.trim() ? JSON.parse(o.base) : {}
  const result = {
    ...config,
    agent: {
      ...config.agent,
      [o.agent]: { ...config.agent?.[o.agent], temperature: o.temperature },
    },
  }

  const slash = o.model.indexOf('/')
  if (slash > 0 && slash < o.model.length - 1) {
    const providerId = o.model.slice(0, slash)
    const modelId = o.model.slice(slash + 1)
    const provider = config.provider?.[providerId]
    result.provider = {
      ...config.provider,
      [providerId]: {
        ...provider,
        models: {
          ...provider?.models,
          [modelId]: { ...provider?.models?.[modelId], temperature: true },
        },
      },
    }
  }

  return JSON.stringify(result)
}