import { expect, test, vi } from 'vitest'
import { createOverviewLoader, refetchesOn } from './overviewRefresh'

test('a changed push refetches the Overview; card and session pushes do not', () => {
  expect(refetchesOn({ type: 'changed' })).toBe(true)
  expect(refetchesOn({ type: 'browser', taskId: 2 })).toBe(false)
  expect(refetchesOn({ type: 'session', runId: 1, taskId: 2, event: { kind: 'text', text: 'hi' } })).toBe(false)
  expect(refetchesOn({ type: 'breakdown', epicId: 3, event: { kind: 'text', text: 'hi' } })).toBe(false)
})

test('one load publishes its response', async () => {
  const load = createOverviewLoader<string>()
  const publish = vi.fn()
  await load(async () => 'only', publish)
  expect(publish.mock.calls).toEqual([['only']])
})

test('two overlapping refreshes: only the newest response is published, the stale one is dropped', async () => {
  const load = createOverviewLoader<string>()
  const publish = vi.fn()
  let resolveOld!: (v: string) => void
  let resolveNew!: (v: string) => void
  const older = load(() => new Promise<string>((r) => { resolveOld = r }), publish)
  const newer = load(() => new Promise<string>((r) => { resolveNew = r }), publish)

  resolveOld('stale') // the older call lands after the newer one started, but before it finished
  await older
  expect(publish).not.toHaveBeenCalled()

  resolveNew('fresh')
  await newer
  expect(publish.mock.calls).toEqual([['fresh']])
})

test('the stale response loses even when it lands after the newest one has already published', async () => {
  const load = createOverviewLoader<string>()
  const publish = vi.fn()
  let resolveOld!: (v: string) => void
  const older = load(() => new Promise<string>((r) => { resolveOld = r }), publish)
  await load(async () => 'fresh', publish)
  resolveOld('stale')
  await older
  expect(publish.mock.calls).toEqual([['fresh']])
})

test('a burst of pushes ends on the last response, so the page never goes backwards', async () => {
  const load = createOverviewLoader<number>()
  const seen: number[] = []
  await load(async () => 1, (v) => seen.push(v))
  let resolve2!: (v: number) => void
  let resolve3!: (v: number) => void
  const two = load(() => new Promise<number>((r) => { resolve2 = r }), (v) => seen.push(v))
  const three = load(() => new Promise<number>((r) => { resolve3 = r }), (v) => seen.push(v))
  resolve3(3)
  await three
  resolve2(2)
  await two
  expect(seen).toEqual([1, 3])
})
