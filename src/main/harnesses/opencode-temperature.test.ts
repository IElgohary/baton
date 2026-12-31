import { describe, expect, it } from 'vitest'
import { withOpenCodeTemperature } from './opencode-temperature'

function config(o: { base?: string | undefined; model: string; temperature: number }) {
  return JSON.parse(withOpenCodeTemperature({ base: o.base, model: o.model, temperature: o.temperature }))
}

describe('withOpenCodeTemperature', () => {
  it('sets the temperature on the model request body', () => {
    expect(
      config({ model: 'lmstudio/qwen/qwen3-35b', temperature: 0.7 }),
    ).toEqual({
      providers: {
        lmstudio: {
          models: {
            'qwen/qwen3-35b': {
              body: {
                temperature: 0.7,
              },
            },
          },
        },
      },
    })
  })

  it('returns the config unchanged when the model has no provider/model pair', () => {
    expect(config({ model: '', temperature: 0.2 })).toEqual({})
    expect(config({ model: 'noslash', temperature: 0.2 })).toEqual({})
    expect(config({ model: '/x', temperature: 0.2 })).toEqual({})
    expect(config({ model: 'x/', temperature: 0.2 })).toEqual({})
  })

  it('keeps a blank base as "no config"', () => {
    expect(config({ base: '  ', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 })).toEqual({
      providers: {
        lmstudio: {
          models: {
            'qwen/qwen3-35b': {
              body: {
                temperature: 0,
              },
            },
          },
        },
      },
    })
  })

  it('keeps every other existing key at every level', () => {
    const base = JSON.stringify({
      permission: 'ask',
      providers: {
        lmstudio: {
          options: { baseURL: 'http://localhost:1234/v1' },
          models: {
            'qwen/qwen3-35b': { name: 'Qwen' },
            'llama/llama3': { body: { temperature: 0.4 } },
          },
        },
        openai: { models: {} },
      },
    })
    expect(
      config({ base, model: 'lmstudio/qwen/qwen3-35b', temperature: 0 }),
    ).toEqual({
      permission: 'ask',
      providers: {
        lmstudio: {
          options: { baseURL: 'http://localhost:1234/v1' },
          models: {
            'qwen/qwen3-35b': { name: 'Qwen', body: { temperature: 0 } },
            'llama/llama3': { body: { temperature: 0.4 } },
          },
        },
        openai: { models: {} },
      },
    })
  })

  it('replaces an existing body temperature', () => {
    expect(
      config({ base: '{"providers":{"lmstudio":{"models":{"qwen/qwen3-35b":{"body":{"temperature":0.9}}}}}}', model: 'lmstudio/qwen/qwen3-35b', temperature: 0.1 }),
    ).toEqual({
      providers: {
        lmstudio: {
          models: {
            'qwen/qwen3-35b': {
              body: {
                temperature: 0.1,
              },
            },
          },
        },
      },
    })
  })

  it('throws on an invalid JSON base', () => {
    expect(() => withOpenCodeTemperature({ base: '{', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 })).toThrow()
  })
})