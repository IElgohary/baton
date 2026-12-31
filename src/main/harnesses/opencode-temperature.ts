/**
 * Puts a temperature into OpenCode's inline config (`OPENCODE_CONFIG_CONTENT`), keeping every other key.
 *
 * OpenCode 2 reads a model's sampling settings from its `body` (provider-specific request fields), so the temperature
 * is written at `providers.<id>.models.<modelId>.body.temperature`. The V1 keys this used to write are ignored by V2:
 * an agent's `request.body` (where a V1 `temperature` lived) is "kept but not sent to the model", and a provider-model
 * `temperature` is an accepted-but-unsupported field. A model-level `body` also avoids depending on which agent is
 * active and does not use the variant slot that `effort` uses; a selected variant that sets `temperature` still wins.
 */

/**
 * Returns the OpenCode config JSON with `temperature` set on `o.model`'s request body, keeping every other key.
 * A model with no provider/model pair (e.g. '') has no entry to carry a temperature, so the config is returned as is.
 */
export function withOpenCodeTemperature(o: {
  /** Existing config JSON, if any. */
  base: string | undefined
  /** 'provider/model', e.g. 'lmstudio/qwen/qwen3-35b'. '' means the default model. */
  model: string
  temperature: number
}): string {
  const config = o.base?.trim() ? JSON.parse(o.base) : {}
  const slash = o.model.indexOf('/')
  if (slash <= 0 || slash >= o.model.length - 1) return o.base?.trim() ? o.base : '{}'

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
          [modelId]: { ...model, body: { ...model?.body, temperature: o.temperature } },
        },
      },
    },
  })
}