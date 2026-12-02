import { describe, expect, it } from 'vitest'
import { createPreviewCache } from './Attachments'

describe('createPreviewCache', () => {
  it('evicts least-recently-used entries when exceeding maxEntries or maxChars', () => {
    const cache = createPreviewCache(2, 20)
    cache.set(1, 'aaaaaa') // 6
    cache.set(2, 'bbbbbb') // 6
    expect(cache.get(1)).toBe('aaaaaa') // 1 is now most recent; 2 is oldest
    cache.set(3, 'cccccc') // evicts 2
    expect(cache.has(2)).toBe(false)
    expect(cache.has(1)).toBe(true)
    expect(cache.has(3)).toBe(true)

    cache.set(4, 'ddddddddddddddd') // 15 chars: 6+6+15 > 20, evicts 1 and 3
    expect(cache.has(1)).toBe(false)
    expect(cache.has(3)).toBe(false)
    expect(cache.get(4)).toBe('ddddddddddddddd')

    cache.set(5, 'x'.repeat(25)) // larger than maxChars: skipped without wiping cache
    expect(cache.has(5)).toBe(false)
    expect(cache.has(4)).toBe(true)
  })
})
