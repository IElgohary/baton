import { expect, test } from 'vitest'
import { withOpenCodeTemperature } from './opencode-temperature'

test('the card example: an agent temperature and a provider model flag, from no base', () => {
  const result = withOpenCodeTemperature({ base: undefined, agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0 })
  expect(JSON.parse(result)).toEqual({
    agent: { build: { temperature: 0 } },
    provider: { lmstudio: { models: { 'qwen/qwen3-35b': { temperature: true } } } }
  })
})

test('a model with no usable slash adds no provider key', () => {
  expect(JSON.parse(withOpenCodeTemperature({ base: undefined, agent: 'build', model: '', temperature: 0.3 }))).toEqual({
    agent: { build: { temperature: 0.3 } }
  })
  expect(JSON.parse(withOpenCodeTemperature({ base: undefined, agent: 'build', model: 'noslash', temperature: 0.3 }))).toEqual({
    agent: { build: { temperature: 0.3 } }
  })
})

test('keeps every other existing key: permissions, other agents, other providers and models, and other settings on the same model', () => {
  const base = {
    permission: 'read',
    agent: {
      build: { permission: 'edit' },
      plan: { model: 'lmstudio/plan-model' }
    },
    provider: {
      lmstudio: {
        options: { baseUrl: 'http://localhost:1234' },
        models: {
          'qwen/qwen3-35b': { topP: 0.9 },
          'llama/llama3-8b': { topK: 40 }
        }
      },
      openai: {
        models: { 'gpt-4o': {} }
      }
    }
  }
  const result = withOpenCodeTemperature({ base: JSON.stringify(base), agent: 'build', model: 'lmstudio/qwen/qwen3-35b', temperature: 0.3 })
  expect(JSON.parse(result)).toEqual({
    permission: 'read',
    agent: {
      build: { permission: 'edit', temperature: 0.3 },
      plan: { model: 'lmstudio/plan-model' }
    },
    provider: {
      lmstudio: {
        options: { baseUrl: 'http://localhost:1234' },
        models: {
          'qwen/qwen3-35b': { topP: 0.9, temperature: true },
          'llama/llama3-8b': { topK: 40 }
        }
      },
      openai: {
        models: { 'gpt-4o': {} }
      }
    }
  })
})

test('an existing agent temperature is replaced', () => {
  const base = { agent: { build: { temperature: 0.7, permission: 'edit' } } }
  const result = withOpenCodeTemperature({ base: JSON.stringify(base), agent: 'build', model: '', temperature: 0.1 })
  expect(JSON.parse(result)).toEqual({
    agent: { build: { temperature: 0.1, permission: 'edit' } }
  })
})

test('an invalid JSON base throws', () => {
  expect(() => withOpenCodeTemperature({ base: '{not json', agent: 'build', model: '', temperature: 0.3 })).toThrow()
})