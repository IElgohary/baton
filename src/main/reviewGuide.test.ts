import { describe, expect, test, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { Task } from '../shared/types'
import type { Harness } from './harnesses/types'
import type { PrContext } from './prs'
import { createReviewGuides, REVIEW_ARTIFACT, reviewGuidePrompt } from './reviewGuide'

function makeFakeHarness(): Harness {
  return {
    id: 'fake',
    name: 'Fake',
    bin: 'fake',
    loginArgs: [],
    probe: async () => ({ version: null, loggedIn: true, detail: '', models: [] }),
    sessionArgs: () => [],
    encodeTurn: (text) => text,
    parser: () => ({
      line: (line) => {
        const msg = JSON.parse(line)
        if (msg.type === 'text') return [{ kind: 'text', text: msg.text }]
        if (msg.type === 'usage') return [{ kind: 'usage', usage: msg.usage }]
        if (msg.type === 'turn_end') return [{ kind: 'turn_end', ok: !msg.error, response: msg.text, error: msg.error }]
        return []
      }
    })
  }
}

function makeFakeSpawn(outputText: string, opts: { usage?: unknown; error?: string } = {}) {
  return vi.fn(() => {
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough
      stderr: PassThrough
      stdin: PassThrough
      kill: () => void
    }
    child.stdout = new PassThrough()
    child.stderr = new PassThrough()
    child.stdin = new PassThrough()
    child.kill = vi.fn()
    queueMicrotask(() => {
      if (opts.usage) child.stdout.write(JSON.stringify({ type: 'usage', usage: opts.usage }) + '\n')
      child.stdout.write(JSON.stringify({ type: 'text', text: outputText }) + '\n')
      child.stdout.write(JSON.stringify({ type: 'turn_end', text: outputText, error: opts.error }) + '\n')
      child.stdout.end()
      child.emit('close', 0, null)
    })
    return child as never
  })
}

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

describe('reviewGuidePrompt', () => {
  test('includes PR context and asks for a step-based JSON guide', () => {
    const prompt = reviewGuidePrompt(sampleContext)
    expect(prompt).toContain('#42')
    expect(prompt).toContain('Add review guide')
    expect(prompt).toContain('feat/review-guide -> main')
    expect(prompt).toContain('src/main/reviewGuide.ts')
    expect(prompt).toContain('diff --git')
    expect(prompt).toContain('alice: Looks promising')
    expect(prompt).toContain('bob (COMMENTED): Check edge cases')
    expect(prompt).toContain(REVIEW_ARTIFACT)
    expect(prompt).toContain('"steps"')
    expect(prompt).toContain('READ-ONLY MODE')
  })
})

describe('createReviewGuides', () => {
  test('runs read-only session and saves review-guide.json artifact', async () => {
    const artifacts = new Map<string, string>()
    const task = {
      id: 1,
      board_id: 1,
      column_id: 1,
      title: 'Add review guide',
      description: '',
      position: 0,
      branch: 'feat/review-guide',
      worktree_path: '/tmp/wt/1',
      pr_number: 42,
      session_id: null,
      harness: null,
      model: null,
      status: 'idle',
      error: null,
      blocked_by: [],
      pending_question: null,
      created_at: ''
    } as unknown as Task

    const guides = createReviewGuides({
      db: {
        getBoard: () => ({ board: { id: 1, repo_path: '/repo', base_branch: 'main' } }),
        upsertArtifact: (_taskId: number, name: string, content: string) => {
          artifacts.set(name, content)
        },
        allocateUsageAttempt: () => 1,
        recordUsageObservation: () => {}
      } as never,
      git: {
        headSha: vi.fn().mockResolvedValue('abc123'),
        isDirty: vi.fn().mockResolvedValue(false),
        resetHard: vi.fn(),
        fetchPrHead: vi.fn()
      } as never,
      prs: {
        getPrContext: vi.fn().mockResolvedValue({ task, context: sampleContext, reused: false })
      } as never,
      harnesses: [makeFakeHarness()],
      resolveBin: () => '/usr/bin/fake',
      spawn: makeFakeSpawn(`<artifact name="review-guide.json">{"summary":"Great PR","steps":[{"id":"step-1","title":"Read it","description":"d","files":[],"comments":[]}]}</artifact>\n[DONE]`)
    })

    const res = await guides.start(1, 42, { harness: 'fake', model: 'm1' })
    expect(res).toEqual({ taskId: 1, artifact: REVIEW_ARTIFACT })
    expect(artifacts.get('review-guide.json')).toContain('"steps"')
  })

  test('rejects and resets if worktree is dirty or HEAD moved', async () => {
    const resetHard = vi.fn().mockResolvedValue(undefined)
    const task = {
      id: 1,
      board_id: 1,
      column_id: 1,
      title: 'Add review guide',
      branch: 'feat/review-guide',
      worktree_path: '/tmp/wt/1',
      pr_number: 42
    } as Task

    const guides = createReviewGuides({
      db: {
        getBoard: () => ({ board: { id: 1, repo_path: '/repo', base_branch: 'main' } }),
        upsertArtifact: vi.fn(),
        allocateUsageAttempt: () => 1,
        recordUsageObservation: () => {}
      } as never,
      git: {
        headSha: vi.fn().mockResolvedValueOnce('abc123').mockResolvedValueOnce('def456'),
        isDirty: vi.fn().mockResolvedValue(true),
        resetHard,
        fetchPrHead: vi.fn()
      } as never,
      prs: {
        getPrContext: vi.fn().mockResolvedValue({ task, context: sampleContext, reused: false })
      } as never,
      harnesses: [makeFakeHarness()],
      resolveBin: () => '/usr/bin/fake',
      spawn: makeFakeSpawn(`<artifact name="review-guide.json">ok</artifact>\n[DONE]`)
    })

    await expect(guides.start(1, 42, { harness: 'fake', model: 'm1' })).rejects.toThrow(/Read-only violation/)
    expect(resetHard).toHaveBeenCalledWith('/tmp/wt/1', 'abc123')
  })

  test('regenerate fetches latest head first and replaces review-guide.json artifact', async () => {
    const artifacts = new Map<string, string>([['review-guide.json', 'old guide']])
    const fetchPrHead = vi.fn().mockResolvedValue(undefined)
    const resetHard = vi.fn().mockResolvedValue(undefined)
    const task = {
      id: 1,
      board_id: 1,
      column_id: 1,
      title: 'Add review guide',
      branch: 'feat/review-guide',
      worktree_path: '/tmp/wt/1',
      pr_number: 42
    } as Task

    const guides = createReviewGuides({
      db: {
        getBoard: () => ({ board: { id: 1, repo_path: '/repo', base_branch: 'main' } }),
        upsertArtifact: (_taskId: number, name: string, content: string) => {
          artifacts.set(name, content)
        },
        allocateUsageAttempt: () => 1,
        recordUsageObservation: () => {}
      } as never,
      git: {
        headSha: vi.fn().mockResolvedValue('newsha'),
        isDirty: vi.fn().mockResolvedValue(false),
        resetHard,
        fetchPrHead
      } as never,
      prs: {
        getPrContext: vi.fn().mockResolvedValue({ task, reused: true })
      } as never,
      harnesses: [makeFakeHarness()],
      resolveBin: () => '/usr/bin/fake',
      spawn: makeFakeSpawn(`<artifact name="review-guide.json">new guide</artifact>\n[DONE]`)
    })

    await guides.start(1, 42, { harness: 'fake', model: 'm1' })
    expect(fetchPrHead).toHaveBeenCalledWith('/repo', 42, 'feat/review-guide')
    expect(resetHard).toHaveBeenCalledWith('/tmp/wt/1', 'feat/review-guide')
    expect(artifacts.get('review-guide.json')).toBe('new guide')
  })
})

const reviewUsage = {
  eventId: 'rg-usage-1',
  sessionId: 'rg-session',
  observedAt: '2026-01-01T10:00:01.000Z',
  durationMs: 123,
  tokens: { input: 20, output: 10, cache_read: 0, cache_write: null, reasoning: null },
  charge: { amount: 0.004, currency: 'USD' as const, source: 'harness' as const },
  model: { provider: 'anthropic', requestedModel: null, resolvedModel: 'claude-opus-4-5' },
  semantics: 'incremental' as const,
  billingBasis: 'metered' as const
}

const reviewTask = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  board_id: 1,
  column_id: 1,
  title: 'Add review guide',
  branch: 'feat/review-guide',
  worktree_path: '/tmp/wt/1',
  pr_number: 42,
  pr_url: 'https://github.com/o/r/pull/42',
  ...overrides
}) as Task

test('persists PR-review usage with the PR identity and no run row', async () => {
  const observations: import('../shared/analytics').UsageObservation[] = []
  const allocated: (string | null)[] = []
  const guides = createReviewGuides({
    db: {
      getBoard: () => ({ board: { id: 1, repo_path: '/repo', base_branch: 'main' } }),
      upsertArtifact: () => {},
      allocateUsageAttempt: (id: string | null) => { allocated.push(id); return 3 },
      recordUsageObservation: (o: import('../shared/analytics').UsageObservation) => { observations.push(o) }
    } as never,
    git: {
      headSha: vi.fn().mockResolvedValue('abc123'),
      isDirty: vi.fn().mockResolvedValue(false),
      resetHard: vi.fn(),
      fetchPrHead: vi.fn()
    } as never,
    prs: {
      getPrContext: vi.fn().mockResolvedValue({ task: reviewTask(), context: sampleContext, reused: false })
    } as never,
    harnesses: [makeFakeHarness()],
    resolveBin: () => '/usr/bin/fake',
    spawn: makeFakeSpawn(`<artifact name="review-guide.json">{"summary":"ok","steps":[]}</artifact>\n[DONE]`, { usage: reviewUsage })
  })

  await guides.start(1, 42, { harness: 'fake', model: 'm1' })
  expect(observations).toHaveLength(1)
  expect(observations[0]).toMatchObject({
    attribution: {
      kind: 'pr_review', boardId: 1, taskId: 1, prNumber: 42, prUrl: 'https://github.com/o/r/pull/42'
    },
    identity: { eventId: 'rg-usage-1', sessionId: 'rg-session', runId: null, attempt: 3 },
    model: { provider: 'anthropic', requestedModel: 'm1', resolvedModel: 'claude-opus-4-5' },
    tokens: reviewUsage.tokens,
    charge: reviewUsage.charge,
    harness: { id: 'fake', version: null },
    timestamps: { observedAt: reviewUsage.observedAt, durationMs: 123 }
  })
  expect(allocated).toEqual(['rg-session'])
})

test('persists usage when the review guide session fails or never produces a guide', async () => {
  const observations: import('../shared/analytics').UsageObservation[] = []
  const make = (spawn: ReturnType<typeof makeFakeSpawn>) => createReviewGuides({
    db: {
      getBoard: () => ({ board: { id: 1, repo_path: '/repo', base_branch: 'main' } }),
      upsertArtifact: () => {},
      allocateUsageAttempt: () => 1,
      recordUsageObservation: (o: import('../shared/analytics').UsageObservation) => { observations.push(o) }
    } as never,
    git: {
      headSha: vi.fn().mockResolvedValue('abc123'),
      isDirty: vi.fn().mockResolvedValue(false),
      resetHard: vi.fn(),
      fetchPrHead: vi.fn()
    } as never,
    prs: {
      getPrContext: vi.fn().mockResolvedValue({ task: reviewTask(), context: sampleContext, reused: false })
    } as never,
    harnesses: [makeFakeHarness()],
    resolveBin: () => '/usr/bin/fake',
    spawn
  })

  await expect(make(makeFakeSpawn('partial', { usage: reviewUsage, error: 'model exploded' }))
    .start(1, 42, { harness: 'fake', model: 'm1' })).rejects.toThrow(/model exploded/)
  expect(observations).toHaveLength(1)

  await expect(make(makeFakeSpawn('no artifact here\n[DONE]', { usage: reviewUsage }))
    .start(1, 42, { harness: 'fake', model: 'm1' })).rejects.toThrow(/without producing/)
  expect(observations).toHaveLength(2)
})

test('persists usage even when the read-only safety check rejects the session', async () => {
  const observations: import('../shared/analytics').UsageObservation[] = []
  const guides = createReviewGuides({
    db: {
      getBoard: () => ({ board: { id: 1, repo_path: '/repo', base_branch: 'main' } }),
      upsertArtifact: () => {},
      allocateUsageAttempt: () => 1,
      recordUsageObservation: (o: import('../shared/analytics').UsageObservation) => { observations.push(o) }
    } as never,
    git: {
      headSha: vi.fn().mockResolvedValueOnce('abc123').mockResolvedValueOnce('def456'),
      isDirty: vi.fn().mockResolvedValue(true),
      resetHard: vi.fn(),
      fetchPrHead: vi.fn()
    } as never,
    prs: {
      getPrContext: vi.fn().mockResolvedValue({ task: reviewTask(), context: sampleContext, reused: false })
    } as never,
    harnesses: [makeFakeHarness()],
    resolveBin: () => '/usr/bin/fake',
    spawn: makeFakeSpawn('<artifact name="review-guide.json">ok</artifact>\n[DONE]', { usage: reviewUsage })
  })

  await expect(guides.start(1, 42, { harness: 'fake', model: 'm1' })).rejects.toThrow(/Read-only violation/)
  expect(observations).toHaveLength(1)
})
