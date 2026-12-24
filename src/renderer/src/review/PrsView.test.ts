import { describe, expect, test } from 'vitest'
import {
  formatCheckStatus,
  formatPrBranch,
  formatPrState,
  formatRelativeTime,
  formatReviewDecision,
} from './PrsView'

describe('PrsView formatting helpers', () => {
  test('formatRelativeTime formats seconds, minutes, hours, days, months, and years', () => {
    const now = Date.parse('2026-11-30T12:00:00Z')
    expect(formatRelativeTime('2026-11-30T11:59:30Z', now)).toBe('just now')
    expect(formatRelativeTime('2026-11-30T11:55:00Z', now)).toBe('5m ago')
    expect(formatRelativeTime('2026-11-30T09:00:00Z', now)).toBe('3h ago')
    expect(formatRelativeTime('2026-11-28T12:00:00Z', now)).toBe('2d ago')
    expect(formatRelativeTime('2026-09-30T12:00:00Z', now)).toBe('2mo ago')
    expect(formatRelativeTime('2024-11-30T12:00:00Z', now)).toBe('2y ago')
    expect(formatRelativeTime('not-a-date', now)).toBe('not-a-date')
  })

  test('formatPrBranch includes fork owner only for cross-repository PRs', () => {
    expect(
      formatPrBranch({
        headRefName: 'feat/prs',
        headRepositoryOwner: 'octocat',
        isCrossRepository: false,
      }),
    ).toBe('feat/prs')
    expect(
      formatPrBranch({
        headRefName: 'feat/prs',
        headRepositoryOwner: 'contributor',
        isCrossRepository: true,
      }),
    ).toBe('contributor:feat/prs')
  })

  test('formatCheckStatus maps all CI status variants', () => {
    expect(formatCheckStatus('passing').label).toBe('Checks passing')
    expect(formatCheckStatus('failing').label).toBe('Checks failing')
    expect(formatCheckStatus('pending').label).toBe('Checks pending')
    expect(formatCheckStatus('none').label).toBe('No checks')
  })

  test('formatReviewDecision maps review states and null', () => {
    expect(formatReviewDecision('APPROVED')?.label).toBe('Approved')
    expect(formatReviewDecision('CHANGES_REQUESTED')?.label).toBe('Changes requested')
    expect(formatReviewDecision('REVIEW_REQUIRED')?.label).toBe('Review required')
    expect(formatReviewDecision(null)).toBeNull()
  })

  test('formatPrState maps OPEN, MERGED, and CLOSED', () => {
    expect(formatPrState('OPEN').label).toBe('Open')
    expect(formatPrState('MERGED').label).toBe('Merged')
    expect(formatPrState('CLOSED').label).toBe('Closed')
  })
})
