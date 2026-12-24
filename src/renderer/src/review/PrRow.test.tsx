import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { PrSummary } from '../../../shared/review/types'
import type { Task } from '../../../shared/board/types'
import { filterPrs, PrRow } from './PrsView'

const pr = (o: Partial<PrSummary> = {}): PrSummary => ({
  number: 42, title: 'Fix login', author: 'sam', headRefName: 'fix/login', headRepositoryOwner: 'sam', isCrossRepository: false,
  state: 'OPEN', checks: 'passing', reviewDecision: 'REVIEW_REQUIRED', updatedAt: '2026-01-01T00:00:00Z', url: 'https://x/pull/42', ...o
})
const row = (o: Partial<Parameters<typeof PrRow>[0]> = {}) => renderToStaticMarkup(
  <ul><PrRow pr={pr()} working={null} error={null} onStart={() => {}} onOpenCard={() => {}} {...o} /></ul>)

it('has one primary action: start a session, or open the card that already follows the PR', () => {
  const fresh = row()
  expect(fresh).toContain('>Start session<')
  expect(fresh).not.toContain('Open card')
  const followed = row({ card: { id: 7 } as Task })
  expect(followed).toContain('>Open card<')
  expect(followed).not.toContain('Start session')
  for (const html of [fresh, followed]) { // the rest is under ⋯
    expect(html).toContain('Generate review guide')
    expect(html).toContain('Open on GitHub')
    expect(html).not.toContain('>Refresh<')
  }
})

it('shows checks and review as signals, and the state only when the PR is not open', () => {
  const open = row()
  expect(open).toContain('Checks passing')
  expect(open).toContain('Review required')
  expect(open).not.toContain('>Open<')
  expect(row({ pr: pr({ state: 'MERGED' }) })).toContain('Merged')
  expect(row({ working: 'session' })).toContain('Starting…')
  expect(row({ error: 'gh failed' })).toContain('gh failed')
})

it('filterPrs matches number, title, author and branch', () => {
  const list = [pr(), pr({ number: 7, title: 'Docs', author: 'kim', headRefName: 'docs/readme' })]
  expect(filterPrs(list, '').length).toBe(2)
  expect(filterPrs(list, '#7').map((p) => p.number)).toEqual([7])
  expect(filterPrs(list, 'LOGIN').map((p) => p.number)).toEqual([42])
  expect(filterPrs(list, 'kim').map((p) => p.number)).toEqual([7])
  expect(filterPrs(list, 'readme').map((p) => p.number)).toEqual([7])
})
