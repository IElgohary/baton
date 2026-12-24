import { createApi } from '../src/main/app/api'
import { createDb } from '../src/main/app/db'
import type { createPrs } from '../src/main/review/prs'
import { fake } from './fake-harness'
import type { VerificationCheck } from '../src/shared/verification/types'

/** Shared fixtures for the API tests, split by domain. The limits service is not what these tests exercise. */
export const limitsStub = {
  snapshot: () => ({ harnesses: [], limits: [] }),
  refresh: async () => { throw new Error('not used') },
  refreshAll: async () => ({ harnesses: [], limits: [] })
} as never

/** API with real DB and stubbed side effects: enough to test input validation. */
export function setup(o: Partial<Parameters<typeof createApi>[0]> = {}) {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const api = createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: { pump: () => {}, onEnter: () => {} } as never,
    breakdowns: {} as never, finisher: {} as never, prs: {} as never,
    git: { assertBranch: async (_r: string, n: string) => { if (n !== 'main') throw new Error('bad') } } as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {},
    ...o
  })
  return { db, api, col: db.getBoard(boardId).columns[1], boardId }
}

/** API with a real DB and the real PR service, but a fake gh runner. */
export function setupWithPrs(db: ReturnType<typeof createDb>, prs: ReturnType<typeof createPrs>) {
  return createApi({
    limits: limitsStub,
    db, harnesses: [fake],
    runner: {} as never, breakdowns: {} as never, finisher: {} as never, prs, git: {} as never,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }), resolveBin: () => null,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
}

/** A complete, valid verification check for the tests that build configs by hand. */
export const verificationCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test', '--run'], cwd: 'src', env: { CI: '1' },
  required: true, preflight: false, timeoutSeconds: 60, ...patch
})
