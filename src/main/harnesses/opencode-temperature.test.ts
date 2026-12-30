import { describe, expect, it } from 'vitest'
import { withOpenCodeTemperature } from './opencode-temperature'

function config(o: { base?: string | undefined; agent: string; model: string; temperature: number }) {
  return JSON.parse(withOpenCodeTemperature({ base: o.base, agent: o.agent, model: o.model, temperature: o.temperature }))
}

describe('withOpenCodeTemperature', () => {
  it('sets the agent and provider temperatures for an example call', () => {
    expect(
      config({ base: undefined, agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 }),
    ).toEqual({
      agent: { build: { temperature: 0 } },
      provider: { lmstudio: { models: { 'qwen/qwen3-35b': { temperature: true } } } },
    })
  })

  it('treats an empty model as "no provider key"', () => {
    expect(config({ base: undefined, agent: 'build', model: '', temperature: 0.2 })).toEqual({
      agent: { build: { temperature: 0.2 } },
    })
  })

  it('adds no provider key when the model has no slash', () => {
    expect(config({ base: undefined, agent: 'build', model: 'noslash', temperature: 0.2 })).toEqual({
      agent: { build: { temperature: 0.2 } },
    })
  })

  it('adds no provider key when the model has an empty provider side', () => {
    expect(config({ base: undefined, agent: 'build', model: '/x', temperature: 0.2 })).toEqual({
      agent: { build: { temperature: 0.2 } },
    })
  })

  it('adds no provider key when the model has an empty model side', () => {
    expect(config({ base: undefined, agent: 'build', model: 'x/', temperature: 0.2 })).toEqual({
      agent: { build: { temperature: 0.2 } },
    })
  })

  it('keeps a blank base as "no config"', () => {
    expect(config({ base: '  ', agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 })).toEqual({
      agent: { build: { temperature: 0 } },
      provider: { lmstudio: { models: { 'qwen/qwen3-35b': { temperature: true } } } },
    })
  })

  it('keeps every other existing key at every level', () => {
    const base = JSON.stringify({
      permission: 'ask',
      agent: {
        build: { permission: 'edit', prompt: 'be nice' },
        plan: { temperature: 0.4 },
      },
      provider: {
        lmstudio: {
          options: { baseURL: 'http://localhost:1234/v1' },
          models: {
            'qwen/qwen3-35b': { name: 'Qwen' },
            'llama/llama3': { temperature: true },
          },
        },
        openai: { models: {} },
      },
    })
    expect(
      config({ base, agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 }),
    ).toEqual({
      permission: 'ask',
      agent: {
        build: { permission: 'edit', prompt: 'be nice', temperature: 0 },
        plan: { temperature: 0.4 },
      },
      provider: {
        lmstudio: {
          options: { baseURL: 'http://localhost:1234/v1' },
          models: {
            'qwen/qwen3-35b': { name: 'Qwen', temperature: true },
            'llama/llama3': { temperature: true },
          },
        },
        openai: { models: {} },
      },
    })
  })

  it('replaces an existing agent temperature', () => {
    expect(
      config({ base: '{"agent":{"build":{"temperature":0.7}}}', agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0.1 }),
    ).toEqual({
      agent: { build: { temperature: 0.1 } },
      provider: { lmstudio: { models: { 'qwen/qwen3-35b': { temperature: true } } } },
    })
  })

  it('throws on an invalid JSON base', () => {
    expect(() => withOpenCodeTemperature({ base: '{', agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 })).toThrow()
  })
})