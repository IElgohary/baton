import { describe, expect, it } from 'vitest'
import { defaultColumns, defaultEntryIndex, defaultTrigger, type DefaultColumn } from './default-columns'

const cols = defaultColumns('harness-a')
const NAMES = ['Backlog', 'Plan', 'Build', 'Review', 'Done', 'Ad-hoc']
/** Fake ids for the six columns: 100 for Backlog, 101 for Plan and so on. */
const ids = cols.map((_c, i) => 100 + i)

describe('defaultColumns', () => {
  it('has the six default columns in order', () => {
    expect(cols.map((c) => c.name)).toEqual(NAMES)
  })

  it('gives Backlog and Done their shared roles and nothing else', () => {
    expect(cols.map((c) => c.shared_role ?? null)).toEqual(['backlog', null, null, null, 'done', null])
  })

  it('marks only Done as done and as finishing on entry', () => {
    expect(cols.map((c) => c.is_done ?? 0)).toEqual([0, 0, 0, 0, 1, 0])
    expect(cols.map((c) => c.finish_on_enter ?? 0)).toEqual([0, 0, 0, 0, 1, 0])
  })

  it('gives the ⚡ columns the default harness and no routes yet', () => {
    const triggered = cols.filter((c) => c.trigger)
    expect(triggered.map((c) => c.name)).toEqual(['Plan', 'Build', 'Review', 'Ad-hoc'])
    for (const c of triggered) expect(c.trigger).toMatchObject({ harness: 'harness-a', model: '', onSuccess: null, onFailure: null })
  })

  it('makes Review the only failing-back column', () => {
    expect(cols.filter((c) => c.failBack).map((c) => c.name)).toEqual(['Review'])
  })

  it('gives read permission to Plan and Review, full to Build and Ad-hoc', () => {
    expect(cols.map((c) => c.trigger?.permission)).toEqual([undefined, 'read', 'full', 'read', undefined, 'full'])
  })
})

describe('defaultEntryIndex', () => {
  it('is Plan', () => {
    expect(defaultEntryIndex(cols)).toBe(1)
  })

  it('falls back to the first exclusive column when there is no Plan', () => {
    const noPlan: DefaultColumn[] = [{ name: 'Backlog', shared_role: 'backlog' }, { name: 'Build' }, { name: 'Done', shared_role: 'done' }]
    expect(defaultEntryIndex(noPlan)).toBe(1)
  })

  it('is the first column when every column is shared', () => {
    expect(defaultEntryIndex([{ name: 'Backlog', shared_role: 'backlog' }])).toBe(0)
  })
})

describe('defaultTrigger', () => {
  it('returns null for a column without a trigger', () => {
    expect(defaultTrigger(cols, ids, 0)).toBeNull()
    expect(defaultTrigger(cols, ids, 4)).toBeNull()
  })

  it('chains success from Plan to Build, with no failure route', () => {
    expect(defaultTrigger(cols, ids, 1)).toMatchObject({ onSuccess: 102, onFailure: null })
  })

  it('chains Build to Review', () => {
    expect(defaultTrigger(cols, ids, 2)).toMatchObject({ onSuccess: 103, onFailure: null })
  })

  it('sends Review\'s success to Done and its failure back to Build', () => {
    expect(defaultTrigger(cols, ids, 3)).toMatchObject({ onSuccess: 104, onFailure: 102 })
  })

  it('leaves Ad-hoc going nowhere on its own', () => {
    expect(defaultTrigger(cols, ids, 5)).toMatchObject({ onSuccess: null, onFailure: null })
  })
})
