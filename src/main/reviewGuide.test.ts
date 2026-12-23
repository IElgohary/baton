import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, test, vi } from 'vitest'
import type { PushEvent } from '../shared/types'
import { createDb } from './db'
import type { PrContext } from './prs'
import { createReviewGuides, REVIEW_ARTIFACT, reviewGuidePrompt } from './reviewGuide'
import { fake, recordingFake } from '../../test/fake-harness'
import type { Harness } from './harnesses/types'

const sampleContext: PrContext = {
  number: 42,
  title: 'Add review guide',
  body: 'Implements read-only PR review guide.',
  headRefName: 'feat/review-guide',
  baseRefName: 'main',
  files: ['src/main/reviewGuide.ts'],
  comments: [{ author: 'alice', body: 'Looks promising' }],
  reviews: [{ author: 'bob', state: 'COMMENTED', body: 'Check edge cases' }],
  checks: 'passing',
  diff: 'diff --git a/src/main/reviewGuide.ts b/src/main/reviewGuide.ts',
  diffTruncated: false
}

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('reviewGuidePrompt', () => {
  test('includes PR context and asks for a step-based JSON guide', () => {
    const prompt = reviewGuidePrompt(sampleContext)
    expect(prompt).toContain('PR #42: Add review guide')
    expect(prompt).toContain('src/main/reviewGuide.ts')
    expect(prompt).toContain(REVIEW_ARTIFACT)
    expect(prompt).toContain('"steps"')
  })
})

/** A PR card that already has a session (as after "Start session"), plus fakes for gh and git. */
function setup(reused = true, harness: Harness = fake) {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 3, binPaths: {} })
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const [backlog] = db.getBoard(boardId).columns
  const id = db.createTask(boardId, backlog.id, 'PR #42', 'ctx')
  const cardWorktree = mkdtempSync(join(tmpdir(), 'baton-card-'))
  db.setTaskState(id, { pr_number: 42, branch: 'feat/review-guide', worktree_path: cardWorktree })
  const root = mkdtempSync(join(tmpdir(), 'baton-guides-'))
  const calls: string[] = []
  const events: PushEvent[] = []
  const guides = createReviewGuides({
    db,
    git: {
      fetchPrRef: vi.fn(async (_repo: string, n: number) => { calls.push(`fetch pull/${n}`); return `refs/baton/pr/${n}` }),
      checkoutRef: vi.fn(async (_repo: string, ref: string, dir: string) => { calls.push(`checkout ${ref} ${dir}`); mkdirSync(dir, { recursive: true }) }),
      removeWorktree: vi.fn(async (_repo: string, dir: string) => { calls.push(`remove ${dir}`) })
    },
    prs: {
      getPrContext: vi.fn(async () => ({ task: db.getTask(id), reused, ...(reused ? {} : { context: sampleContext }) })),
      prContext: vi.fn(async () => { calls.push('context'); return sampleContext })
    },
    harnesses: [harness],
    resolveBin: () => process.execPath,
    spawn,
    push: (e) => events.push(e),
    worktreeRoot: root
  })
  return { db, id, cardWorktree, root, calls, events, guides }
}

describe('createReviewGuides', () => {
  test('on a card that already has a session: fresh PR context, its own checkout of the PR head, a recorded run', async () => {
    const { db, id, root, calls, events, guides } = setup()
    const res = await guides.start(1, 42, { harness: 'fake', model: 'guide' })
    expect(res).toEqual({ taskId: id, artifact: REVIEW_ARTIFACT }) // returns right away; the session runs on
    await until(() => db.listRuns(id)[0]?.ended_at != null)

    const dir = join(root, '1', `guide-${id}`)
    expect(calls).toEqual(['context', 'fetch pull/42', `checkout refs/baton/pr/42 ${dir}`, `remove ${dir}`])
    const [run] = db.listRuns(id)
    expect(run).toMatchObject({ harness: 'fake', model: 'guide', ok: 1, summary: 'Review guide saved.' })
    expect(db.listArtifacts(id).find((a) => a.name === REVIEW_ARTIFACT)?.content).toContain('"steps"')
    expect(db.runEvents(run.id).some((e) => e.kind === 'user' && e.text.includes('diff --git'))).toBe(true) // the diff reached the agent
    expect(events.some((e) => e.type === 'session' && e.taskId === id)).toBe(true) // streamed to the card
  })

  test('an agent that forgets the artifact is asked again, in the same session', async () => {
    const { db, id, guides } = setup()
    await guides.start(1, 42, { harness: 'fake', model: 'guidelate' })
    await until(() => db.listRuns(id)[0]?.ended_at != null)
    expect(db.listRuns(id)[0]).toMatchObject({ ok: 1 })
    expect(db.runEvents(db.listRuns(id)[0].id).filter((e) => e.kind === 'user')).toHaveLength(2)
  })

  test('a guide that never comes fails on the card, with the reason', async () => {
    const { db, id, guides } = setup()
    await guides.start(1, 42, { harness: 'fake', model: 'chatty' }) // "All set!" and nothing else
    await until(() => db.listRuns(id)[0]?.ended_at != null)
    expect(db.listRuns(id)[0]).toMatchObject({ ok: 0, summary: expect.stringContaining(REVIEW_ARTIFACT) })
    expect(db.getTask(id).attention).toBe('failed')
    expect(db.listArtifacts(id)).toHaveLength(0)
  })

  test('deleting the card stops its guide', async () => {
    const { db, id, root, calls, guides } = setup()
    await guides.start(1, 42, { harness: 'fake', model: 'hang' }) // never answers on its own
    guides.forget(id) // as api.deleteTask does, before the row goes
    db.deleteTask(id)
    await until(() => guides.runningCount() === 0)
    expect(calls).toContain(`remove ${join(root, '1', `guide-${id}`)}`) // its checkout is cleaned up
  })

  test('a new card uses the context it was created with; one guide per card at a time', async () => {
    const { db, id, calls, guides } = setup(false)
    await guides.start(1, 42, { harness: 'fake', model: 'slow' })
    expect(calls).not.toContain('context')
    await expect(guides.start(1, 42, { harness: 'fake', model: 'guide' })).rejects.toThrow(/already/)
    await until(() => db.listRuns(id)[0]?.ended_at != null)
  })
})

describe('review guide effort', () => {
  test('the effort reaches the harness, is stored on the run and shows in the start line', async () => {
    const rec = recordingFake()
    const { db, id, guides } = setup(true, rec.harness)
    await guides.start(1, 42, { harness: 'fake', model: 'guide', effort: 'high' })
    await until(() => db.listRuns(id)[0]?.ended_at != null)
    expect(rec.seen[0]).toMatchObject({ effort: 'high' })
    expect(db.listRuns(id)[0]).toMatchObject({ effort: 'high' })
    expect(JSON.stringify(db.runEvents(db.listRuns(id)[0].id))).toContain('guide · high effort')
  })

  test('without an effort the run stores none, the harness gets none and the start line is unchanged', async () => {
    const rec = recordingFake()
    const { db, id, guides } = setup(true, rec.harness)
    await guides.start(1, 42, { harness: 'fake', model: 'guide' })
    await until(() => db.listRuns(id)[0]?.ended_at != null)
    expect(rec.seen[0].effort).toBeUndefined()
    expect(db.listRuns(id)[0].effort).toBe('')
    expect(JSON.stringify(db.runEvents(db.listRuns(id)[0].id))).not.toContain('effort')
  })

  test('a harness without effort levels gets no effort and the run stores none', async () => {
    const rec = recordingFake({ efforts: undefined })
    const { db, id, guides } = setup(true, rec.harness)
    await guides.start(1, 42, { harness: 'fake', model: 'guide', effort: 'high' })
    await until(() => db.listRuns(id)[0]?.ended_at != null)
    expect(rec.seen[0].effort).toBeUndefined()
    expect(db.listRuns(id)[0].effort).toBe('')
  })
})

