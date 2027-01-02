import { expect, test } from 'vitest'
import { withOpenCodeTemperature } from './opencode-temperature'

const MODEL = 'lmstudio/qwen/qwen3-35b'
const build = (base: string | undefined, model: string, temperature: number) =>
  JSON.parse(withOpenCodeTemperature({ base, model, temperature }))

test('from no base: the temperature goes in the model request body, including 0', () => {
  for (const base of [undefined, '', '  ']) {
    expect(build(base, MODEL, 0)).toEqual({
      providers: { lmstudio: { models: { 'qwen/qwen3-35b': { body: { temperature: 0 } } } } }
    })
  }
})

test('without provider/model the config is left as it was', () => {
  for (const model of ['', 'noslash', '/m', 'p/']) {
    expect(build(undefined, model, 0.3)).toEqual({})
    expect(build('{"model":"a/b"}', model, 0.3)).toEqual({ model: 'a/b' })
  }
})

test('existing keys are kept at every level and an existing temperature is replaced', () => {
  const base = {
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
    providers: {
      other: { name: 'Other' },
      lmstudio: {
        name: 'LM Studio',
        models: { keep: { name: 'Keep' }, 'qwen/qwen3-35b': { name: 'Qwen', body: { top_p: 0.9, temperature: 1 } } }
      }
    }
  }
  expect(build(JSON.stringify(base), MODEL, 0.1)).toEqual({
    permissions: base.permissions,
    providers: {
      other: { name: 'Other' },
      lmstudio: {
        name: 'LM Studio',
        models: { keep: { name: 'Keep' }, 'qwen/qwen3-35b': { name: 'Qwen', body: { top_p: 0.9, temperature: 0.1 } } }
      }
    }
  })
})

test('invalid base JSON throws', () => {
  expect(() => withOpenCodeTemperature({ base: '{not json', model: MODEL, temperature: 0.3 })).toThrow()
})