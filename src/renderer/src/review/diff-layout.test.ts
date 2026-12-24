// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHANGES_DIFF_LAYOUT_KEY, parseDiffLayout, readDiffLayout, writeDiffLayout, type DiffLayout } from './diff-layout'

describe('Changes diff layout storage', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('accepts only unified or split and defaults safely', () => {
    expect(parseDiffLayout('split')).toBe('split')
    expect(parseDiffLayout('unified')).toBe('unified')
    expect(parseDiffLayout('side-by-side')).toBe('unified')
    expect(parseDiffLayout(null)).toBe('unified')
    expect(parseDiffLayout(undefined)).toBe('unified')
  })

  it('reads and writes the shared reviewGuide:diffLayout key', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => { store.set(key, value) }
      }
    })
    expect(readDiffLayout()).toBe('unified')
    writeDiffLayout('split')
    expect(store.get(CHANGES_DIFF_LAYOUT_KEY)).toBe('split')
    expect(readDiffLayout()).toBe('split')
  })

  it('tolerates storage failures', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => { throw new Error('denied') },
        setItem: () => { throw new Error('denied') }
      }
    })
    expect(readDiffLayout()).toBe('unified')
    expect(() => writeDiffLayout('split')).not.toThrow()
  })
})
