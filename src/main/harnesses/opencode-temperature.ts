/** True when a model string names both a provider and a model, i.e. 'provider/model' with both sides non-empty. */
export const namesModel = (model: string): boolean => /^[^/]+\/./.test(model)

/**
 * Builds the value for the `OPENCODE_CONFIG_CONTENT` environment variable: an OpenCode 2 config JSON that adds a
 * temperature to the request body of the session's model. OpenCode 2 reads sampling fields from
 * `providers.<provider>.models.<model>.body`, and ignores the V1 agent-level `temperature` and the V1 provider-model
 * `temperature` flag, so those keys are deliberately not written. Pure: it reads no files and no environment
 * variables, and never edits a user config file. The caller (the OpenCode adapter) decides where the string goes.
 */
export function withOpenCodeTemperature(o: {
  /** Existing config JSON, if any. */
  base: string | undefined
  /** 'provider/model', e.g. 'lmstudio/qwen/qwen3-35b'. Without both parts, no temperature is added. */
  model: string
  temperature: number
}): string {
  const config = o.base?.trim() ? JSON.parse(o.base) : {}
  if (!namesModel(o.model)) return JSON.stringify(config)

  // A model id is 'provider/model': split at the FIRST slash, and the id may contain more slashes.
  const slash = o.model.indexOf('/')
  const providerId = o.model.slice(0, slash)
  const modelId = o.model.slice(slash + 1)
  const provider = config.providers?.[providerId]
  const model = provider?.models?.[modelId]

  return JSON.stringify({
    ...config,
    providers: {
      ...config.providers,
      [providerId]: {
        ...provider,
        models: {
          ...provider?.models,
          [modelId]: { ...model, body: { ...model?.body, temperature: o.temperature } }
        }
      }
    }
  })
}