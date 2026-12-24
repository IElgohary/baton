import { describe, expect, it } from 'vitest'
import { createActiveRegistry, type Active, type FanoutActive, type PreflightActive } from './active'

const preflight = (): PreflightActive => ({
  kind: 'preflight', columnId: 1, route: true, updateStatus: true, detached: false,
  cancelled: false, reason: null, previousBlocker: null
})

const fanout = (liveChildren: number): FanoutActive => ({
  kind: 'fanout', columnId: 1, route: true, updateStatus: true, detached: false, move: true, groupId: 1,
  children: Array.from({ length: liveChildren + 1 }, (_, index) => ({
    index, effort: '', config: { harness: 'h', model: '', prompt: '' }, label: `r${index}`, runId: index + 1,
    live: index < liveChildren, terminal: false, question: false, stop: null, forceStop: null, killReason: null
  })),
  outcomes: new Map(), cancelled: false, killReason: null, context: null
})

describe('active registry', () => {
  it('resolves true at once when the task has no work', async () => {
    const reg = createActiveRegistry(1000)
    await expect(reg.waitForIdle(7)).resolves.toBe(true)
  })

  it('wakes waiters when its work is removed', async () => {
    const reg = createActiveRegistry(1000)
    const a = preflight()
    reg.add(7, a)
    const idle = reg.waitForIdle(7)
    reg.remove(7, a)
    await expect(idle).resolves.toBe(true)
    expect(reg.has(7)).toBe(false)
  })

  it('does nothing when a newer entry has replaced the one being removed', async () => {
    const reg = createActiveRegistry(20)
    const stale = preflight()
    const current = preflight()
    reg.add(7, stale)
    reg.handOver(7, current)
    reg.remove(7, stale)
    expect(reg.get(7)).toBe(current)
    await expect(reg.waitForIdle(7)).resolves.toBe(false) // still busy: no waiter was woken by the stale removal
  })

  it('hands work over without waking waiters, so the card stays busy', async () => {
    const reg = createActiveRegistry(20)
    const pre = preflight()
    reg.add(7, pre)
    const idle = reg.waitForIdle(7)
    const agent: Active = { ...pre, kind: 'verification', cancelled: false, reason: null }
    reg.handOver(7, agent)
    await expect(idle).resolves.toBe(false) // the wait only times out; nothing woke it
    expect(reg.get(7)).toBe(agent)
  })

  it('reports false after the wait limit when work never ends', async () => {
    const reg = createActiveRegistry(15)
    reg.add(7, preflight())
    await expect(reg.waitForIdle(7)).resolves.toBe(false)
  })

  it('counts one slot per entry, and one per live fan-out child', () => {
    const reg = createActiveRegistry(20)
    reg.add(1, preflight())
    reg.add(2, fanout(2))
    reg.add(3, fanout(0))
    expect(reg.slotCount()).toBe(1 + 2 + 0)
  })
})
