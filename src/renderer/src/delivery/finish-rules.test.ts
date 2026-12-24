import { describe, expect, it } from 'vitest'
import { finishButtonLabel } from './finish-rules'

describe('finishButtonLabel', () => {
  it('returns appropriate labels for merge mode', () => {
    expect(finishButtonLabel({ finish_mode: 'merge', base_branch: 'main' }, { pr_url: null })).toBe('⇡ Merge into main')
    expect(finishButtonLabel({ finish_mode: 'merge', base_branch: 'develop' }, { pr_url: 'https://github.com/foo/bar/pull/1' })).toBe('⇡ Merge into develop')
  })

  it('returns appropriate labels for pr mode', () => {
    expect(finishButtonLabel({ finish_mode: 'pr', base_branch: 'main' }, { pr_url: null })).toBe('⇡ Open PR')
    expect(finishButtonLabel({ finish_mode: 'pr', base_branch: 'main' }, { pr_url: 'https://github.com/foo/bar/pull/1' })).toBe('⇡ Update PR')
  })

  it('returns appropriate labels for publish mode', () => {
    expect(finishButtonLabel({ finish_mode: 'publish', base_branch: 'main' }, { pr_url: null })).toBe('⇡ Publish branch')
  })

  it('returns appropriate labels for notify mode', () => {
    expect(finishButtonLabel({ finish_mode: 'notify', base_branch: 'main' }, { pr_url: null })).toBe('✓ Finish')
  })
})

