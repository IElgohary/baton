/**
 * Builds the value for the `OPENCODE_CONFIG_CONTENT` environment variable: an OpenCode config JSON that sets a
 * temperature for one agent and flags the session's model as accepting a temperature. Pure and side-effect free:
 * it reads no files and no environment variables, and never edits a user config file. The caller (the OpenCode
 * adapter) decides where the returned string goes.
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
      [o.agent]: { ...config.agent?.[o.agent], temperature: o.temperature }
    }
  }

  // A model id is 'provider/model': split at the FIRST slash, and the id may contain more slashes.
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
          [modelId]: { ...provider?.models?.[modelId], temperature: true }
        }
      }
    }
  }

  return JSON.stringify(result)
}