import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  buildEpicSessionAttribution,
  buildPrReviewAttribution,
  buildTicketChatAttribution,
  emptyTokenCounts,
  type TokenCounts,
  type UsageObservation
} from '../../shared/usage/analytics'
import {
  fixtureLines,
  fixtureText,
  runFixtureSession,
  sumRollups,
  withReplacement
} from '../../../test/analytics-lifecycle-support'
import { fake } from '../../../test/fake-harness'
import { createDb } from '../platform/db'
import { antigravity } from '../harnesses/antigravity'
import { claude } from '../harnesses/claude'
import { codex } from '../harnesses/codex'
import { pi } from '../harnesses/pi'
import type { Harness } from '../harnesses/types'
import { createLimits } from '../usage/limits'
import { startSession } from '../execution/session'

const START = '2026-01-01T00:00:00.000Z'
const CLAUDE_SESSION = '7f3c2b1a-4d5e-4f60-8a9b-0c1d2e3f4a5b'
const CODEX_THREAD = '01a26167-81ba-7282-8ab5-7c392b22e1cc'
const PI_SESSION = 'sess-models-001'
const AG_SESSION = '95062f65-9f28-4925-8bc2-6b3a17e7656b'

const tokens = (overrides: Partial<TokenCounts> = {}): TokenCounts => ({ ...emptyTokenCounts(), ...overrides })
const zeroTokens = () => tokens({
  input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0
})

function setup(harness = 'claude') {
  const db = createDb(':memory:')
  db.startUsageCollection(START)
  const boardId = db.createBoard(`board-${harness}`, '/repo', 'main', harness)
  const [backlog, , , , done] = db.getBoard(boardId).columns
  const taskId = db.createTask(boardId, backlog.id, 'ticket')
  const epicId = db.createEpic(boardId, 'Epic', '', '#000000')
  return { db, boardId, backlog, done, taskId, epicId }
}

const ticket = (boardId: number, taskId: number, epicId: number | null = null) =>
  buildTicketChatAttribution({ boardId, taskId, epicId, trigger: 'column_trigger' })

const waitUntil = async (done: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!done()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/* ---------------------------------------------------------------------------------------------------------
 * Provider representative-event matrix: real captured stream → parser → session enrichment → database
 * ------------------------------------------------------------------------------------------------------ */

test('Claude Code matrix: cumulative totals, resolved model, charge, resume and exact replay', async () => {
  const { db, boardId, taskId, epicId } = setup('claude')
  await runFixtureSession({
    db, harness: claude, fixture: 'claude-usage.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'sonnet', harnessVersion: '2.1.325'
  })

  const firstRun = db.usageObservationsForTicket(taskId)
  expect(firstRun).toHaveLength(2) // one result per turn; mirrored assistant/message_delta records are suppressed
  expect(firstRun[0]).toMatchObject({
    identity: { eventId: 'claude:result:result-turn-1', sessionId: CLAUDE_SESSION, runId: null, attempt: 1 },
    attribution: { kind: 'ticket_chat', boardId, taskId, epicId, trigger: 'column_trigger' },
    model: { provider: null, requestedModel: 'sonnet', resolvedModel: 'claude-sonnet-4-5-20250929' },
    tokens: tokens({ input: 1000, output: 200, cache_read: 4000, cache_write: 150, reasoning: 70 }),
    semantics: 'cumulative',
    charge: { amount: 0.0123, currency: 'USD', source: 'harness' },
    harness: { id: 'claude', version: '2.1.325' }
  })
  expect(firstRun[1].countedTokens).toEqual(tokens({
    input: 600, output: 150, cache_read: 5000, cache_write: 110, reasoning: 60
  }))
  expect(firstRun[1].countedCharge?.amount).toBeCloseTo(0.0111)

  const beforePricing = db.getAnalytics('global', null, { groupBy: 'resolved_model' })
  expect(beforePricing.groups.find((g) => g.resolvedModel === 'claude-sonnet-4-5-20250929')?.totals.costCoverage)
    .toEqual({ priced: 2, partial: 0, unpriced: 0 })

  await runFixtureSession({
    db, harness: claude, fixture: 'claude-resume.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'sonnet', resume: CLAUDE_SESSION
  })
  const afterResume = db.usageObservationsForSession(CLAUDE_SESSION)
  expect(afterResume).toHaveLength(3)
  const resumed = afterResume[2]
  expect(resumed.identity).toMatchObject({ sessionId: CLAUDE_SESSION, attempt: 2 })
  expect(resumed.tokens).toEqual(tokens({ input: 2100, output: 450, cache_read: 12000, cache_write: 300, reasoning: 180 }))
  expect(resumed.countedTokens).toEqual(tokens({ input: 500, output: 100, cache_read: 3000, cache_write: 40, reasoning: 50 }))
  expect(resumed.countedCharge?.amount).toBeCloseTo(0.0066)

  // Replaying the same captured events with the same attempt is an exact no-op.
  await runFixtureSession({
    db, harness: claude, fixture: 'claude-duplicate.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'sonnet', allocateAttempt: () => 1
  })
  expect(db.usageObservationsForSession(CLAUDE_SESSION)).toHaveLength(3)

  // A later repeated cumulative total is retained for its timestamp but contributes no tokens or charge.
  const repeated = db.recordUsageObservation({
    ...resumed,
    identity: { ...resumed.identity, eventId: 'claude:result:repeated-total' },
    timestamps: { ...resumed.timestamps, observedAt: '2026-05-01T12:06:00.000Z' }
  })
  expect(repeated).toMatchObject({ inserted: true, duplicate: true, countedTokens: zeroTokens() })
  expect(repeated.countedCharge?.amount).toBe(0)
})

test('Codex matrix: thread totals, unpriced usage, resume and duplicate handling', async () => {
  const { db, boardId, taskId, epicId } = setup('codex')
  await runFixtureSession({
    db, harness: codex, fixture: 'codex-usage.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'gpt-6.1-terra', harnessVersion: 'codex-cli 0.175.0'
  })

  const firstRun = db.usageObservationsForTicket(taskId)
  expect(firstRun).toHaveLength(2)
  expect(firstRun[0]).toMatchObject({
    identity: { sessionId: CODEX_THREAD, attempt: 1 },
    model: { provider: 'openai', requestedModel: 'gpt-6.1-terra', resolvedModel: 'gpt-6.1-terra' },
    tokens: tokens({ input: 1444, output: 5, cache_read: 11904, cache_write: 0, reasoning: 0 }),
    semantics: 'cumulative',
    charge: null,
    billingBasis: 'unknown'
  })
  expect(firstRun[1].countedTokens).toEqual(tokens({
    input: 183, output: 5, cache_read: 13184, cache_write: 0, reasoning: 0
  }))

  const cod = db.getAnalytics('global', null, { groupBy: 'resolved_model', harness: 'codex' })
  const model = cod.groups.find((g) => g.resolvedModel === 'gpt-6.1-terra')!
  expect(model.totals.reportedCharges).toEqual([])
  expect(model.totals.costCoverage).toEqual({ priced: 0, partial: 0, unpriced: 2 })

  await runFixtureSession({
    db, harness: codex, fixture: 'codex-usage-resume.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'gpt-6.1-terra', resume: CODEX_THREAD
  })
  const afterResume = db.usageObservationsForSession(CODEX_THREAD)
  expect(afterResume).toHaveLength(3)
  const resumed = afterResume[2]
  expect(resumed.identity.attempt).toBe(2)
  expect(resumed.tokens).toEqual(tokens({ input: 1829, output: 15, cache_read: 38272, cache_write: 0, reasoning: 0 }))
  expect(resumed.countedTokens).toEqual(tokens({ input: 202, output: 5, cache_read: 13184, cache_write: 0, reasoning: 0 }))

  await runFixtureSession({
    db, harness: codex, fixture: 'codex-usage.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'gpt-6.1-terra', allocateAttempt: () => 1
  })
  expect(db.usageObservationsForSession(CODEX_THREAD)).toHaveLength(3)
})

test('pi matrix: incremental steps, resolved models, a reported zero charge, resume and duplicate ids', async () => {
  const { db, boardId, taskId, epicId } = setup('pi')
  await runFixtureSession({
    db, harness: pi, fixture: 'pi-usage-models.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'moonshotai/kimi-k2.7-code', harnessVersion: '1.5.2'
  })

  const firstRun = db.usageObservationsForTicket(taskId)
  expect(firstRun).toHaveLength(3) // three assistant messages; message_update snapshots are not observations
  expect(firstRun.map((o) => o.model.resolvedModel)).toEqual([
    'moonshotai/kimi-k2.7-code-20260101',
    'claude-opus-4-5-20251101',
    'claude-opus-4-5-20251101'
  ])
  expect(firstRun.map((o) => o.semantics)).toEqual(['incremental', 'incremental', 'incremental'])
  expect(firstRun.map((o) => o.countedTokens)).toEqual([
    tokens({ input: 100, output: 20, cache_read: 10, cache_write: 0, reasoning: 5 }),
    tokens({ input: 200, output: 30, cache_read: 0, cache_write: 40, reasoning: null }),
    tokens({ input: 250, output: 12, cache_read: 60, cache_write: 0, reasoning: 3 })
  ])
  expect(firstRun[2].charge).toEqual({ amount: 0, currency: 'USD', source: 'harness' })

  const priced = db.getAnalytics('global', null, { groupBy: 'resolved_model', harness: 'pi' })
  expect(priced.groups.find((g) => g.resolvedModel === 'moonshotai/kimi-k2.7-code-20260101')?.totals.costCoverage)
    .toEqual({ priced: 0, partial: 0, unpriced: 1 })
  expect(priced.groups.find((g) => g.resolvedModel === 'claude-opus-4-5-20251101')?.totals.costCoverage)
    .toEqual({ priced: 1, partial: 1, unpriced: 0 })

  // The captured resume payload, with its stable session id, continues the same session as attempt 2.
  const resumeLines = withReplacement(fixtureLines('pi-usage-resume.jsonl'), 'sess-resume-001', PI_SESSION)
  await runFixtureSession({
    db, harness: pi, lines: resumeLines, attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'moonshotai/kimi-k2.7-code', resume: PI_SESSION
  })
  const resumed = db.usageObservationsForSession(PI_SESSION).filter((o) => o.identity.attempt === 2)
  expect(resumed).toHaveLength(2)
  expect(resumed.map((o) => o.countedTokens)).toEqual([
    tokens({ input: 500, output: 40, cache_read: 0, cache_write: 0, reasoning: 0 }),
    tokens({ input: 50, output: 5, cache_read: 200, cache_write: 0, reasoning: null })
  ])
  expect(db.usageObservationsForSession(PI_SESSION).every((o) => o.identity.sessionId === PI_SESSION)).toBe(true)

  await runFixtureSession({
    db, harness: pi, fixture: 'pi-usage-duplicates.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'moonshotai/kimi-k2.7-code'
  })
  const duplicates = db.usageObservationsForSession('sess-dup-001')
  expect(duplicates).toHaveLength(2) // two logical messages, each captured twice
  expect(duplicates.reduce((sum, o) => sum + (o.countedTokens.input ?? 0), 0)).toBe(30)

  await runFixtureSession({
    db, harness: pi, fixture: 'pi-usage-duplicates.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'moonshotai/kimi-k2.7-code', allocateAttempt: () => 1
  })
  expect(db.usageObservationsForSession('sess-dup-001')).toHaveLength(2)
})

test('Antigravity matrix: conversation totals, resume delta, repeated total and missing charge', async () => {
  const { db, boardId, taskId, epicId } = setup('antigravity')
  await runFixtureSession({
    db, harness: antigravity, fixture: 'antigravity-full.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'gemini-3.8-flash-medium'
  })
  const [full] = db.usageObservationsForSession(AG_SESSION)
  expect(full).toMatchObject({
    identity: { sessionId: AG_SESSION, attempt: 1 },
    model: { provider: 'google', requestedModel: 'gemini-3.8-flash-medium', resolvedModel: 'gemini-3.8-flash-medium' },
    tokens: tokens({ input: 12966, output: 453, cache_read: 8389, cache_write: null, reasoning: 331 }),
    semantics: 'cumulative',
    charge: null
  })

  // The captured resume result, kept on the same conversation and model, continues its cumulative baseline.
  const resumeLines = withReplacement(
    withReplacement(fixtureLines('antigravity-resume.jsonl'), 'aa5d4040-20a5-498f-b311-18dfdf812375', AG_SESSION),
    'gemini-3.8-pro-high',
    'gemini-3.8-flash-medium'
  )
  await runFixtureSession({
    db, harness: antigravity, lines: resumeLines, attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'gemini-3.8-flash-medium', resume: AG_SESSION
  })
  const resumed = db.usageObservationsForSession(AG_SESSION).find((o) => o.identity.attempt === 2)!
  expect(resumed.tokens).toEqual(tokens({ input: 30120, output: 5120, cache_read: 61234, cache_write: 0, reasoning: 3900 }))
  expect(resumed.countedTokens).toEqual(tokens({ input: 17154, output: 4667, cache_read: 52845, cache_write: 0, reasoning: 3569 }))
  expect(resumed.countedCharge).toEqual({ amount: 0.0425, currency: 'USD', source: 'harness' })

  // A repeated conversation total is kept only as zero-contribution context; the exact replay is dropped.
  await runFixtureSession({
    db, harness: antigravity, fixture: 'antigravity-repeated.jsonl', attribution: ticket(boardId, taskId, epicId),
    requestedModel: 'gemini-3.8-flash-medium'
  })
  const repeated = db.usageObservationsForSession('c0ffee00-1111-4222-8333-444455556666')
  expect(repeated).toHaveLength(2) // first result + later repeated total; the exact replay is not stored twice
  expect(repeated[0].countedTokens).toEqual(tokens({ input: 1000, output: 200, cache_read: 400, cache_write: 25, reasoning: 50 }))
  expect(repeated[1].countedTokens).toEqual(zeroTokens())
  expect(repeated[1].countedCharge?.amount).toBe(0)
})

/* ---------------------------------------------------------------------------------------------------------
 * Cross-scope reconciliation with real provider events, archived/deleted tickets and pre-collection rows
 * ------------------------------------------------------------------------------------------------------ */

test('global, board, ticket and chat scopes reconcile with the same filters', async () => {
  const db = createDb(':memory:')
  db.startUsageCollection(START)
  const boardA = db.createBoard('alpha', '/a', 'main', 'claude')
  const boardB = db.createBoard('beta', '/b', 'main', 'pi')
  const [backlogA, , , , doneA] = db.getBoard(boardA).columns
  const [backlogB] = db.getBoard(boardB).columns
  const ticketA = db.createTask(boardA, backlogA.id, 'ticket A')
  const ticketB = db.createTask(boardB, backlogB.id, 'ticket B')
  const archived = db.createTask(boardA, doneA.id, 'archived card')
  const deleted = db.createTask(boardA, backlogA.id, 'deleted card')
  const epic = db.createEpic(boardA, 'Epic A', '', '#000000')

  await runFixtureSession({
    db, harness: claude, fixture: 'claude-usage.jsonl', attribution: ticket(boardA, ticketA, epic),
    requestedModel: 'sonnet'
  })
  await runFixtureSession({
    db, harness: codex, fixture: 'codex-usage.jsonl',
    attribution: buildPrReviewAttribution({ boardId: boardA, taskId: ticketA, prNumber: 42, prUrl: 'https://example.test/pr/42' }),
    requestedModel: 'gpt-6.1-terra'
  })
  await runFixtureSession({
    db, harness: antigravity, fixture: 'antigravity-full.jsonl',
    attribution: buildEpicSessionAttribution({ boardId: boardA, epicId: epic, mode: 'brainstorm' }),
    requestedModel: 'gemini-3.8-flash-medium'
  })
  await runFixtureSession({
    db, harness: antigravity, fixture: 'antigravity-resume.jsonl',
    attribution: buildPrReviewAttribution({ boardId: boardA, taskId: ticketA, prNumber: 43, prUrl: 'https://example.test/pr/43' }),
    requestedModel: 'gemini-3.8-pro-high'
  })
  await runFixtureSession({
    db, harness: pi, fixture: 'pi-usage-models.jsonl', attribution: ticket(boardB, ticketB),
    requestedModel: 'moonshotai/kimi-k2.7-code'
  })
  await runFixtureSession({
    db, harness: pi, fixture: 'pi-usage-duplicates.jsonl', attribution: ticket(boardA, archived),
    requestedModel: 'moonshotai/kimi-k2.7-code'
  })
  await runFixtureSession({
    db, harness: antigravity, fixture: 'antigravity-repeated.jsonl', attribution: ticket(boardA, deleted),
    requestedModel: 'gemini-3.8-flash-medium'
  })

  // A reported chat from before collection is context only; it still belongs to the ticket.
  const preCollection = db.recordUsageObservation({
    schemaVersion: 1,
    event: 'usage_observation',
    identity: { eventId: 'pre-collection-chat', sessionId: 'pre-collection-session', runId: null, attempt: 1 },
    attribution: ticket(boardA, ticketA, epic),
    model: { provider: 'anthropic', requestedModel: 'opus', resolvedModel: 'claude-opus-4-5' },
    tokens: tokens({ input: 1000, output: 100 }),
    semantics: 'incremental',
    charge: { amount: 5, currency: 'USD', source: 'harness' },
    billingBasis: 'subscription',
    timestamps: {
      observedAt: '2025-12-31T23:00:00.000Z', sessionStartedAt: '2025-12-31T22:00:00.000Z',
      collectedAt: '2025-12-31T23:00:01.000Z', durationMs: null
    },
    collection: { status: 'active', coverage: 'pre_collection' },
    harness: { id: 'claude', version: null }
  })
  expect(preCollection.observation.collection.coverage).toBe('pre_collection')

  expect(db.archiveDone(doneA.id)).toBe(1)
  db.deleteTask(deleted)

  const query = {
    startDate: '2026-01-01',
    endDate: '2027-12-31',
    groupBy: ['day', 'harness', 'resolved_model', 'activity_type', 'ticket', 'epic', 'pr_review'] as const
  }
  const global = db.getAnalytics('global', null, query)
  const alpha = db.getAnalytics('board', boardA, query)
  const beta = db.getAnalytics('board', boardB, query)
  const ticketResult = db.getAnalytics('ticket', ticketA, query)
  const chatResult = db.getAnalytics('chat', ticketA, query)

  expect(global.totals.tokens.input).toBe(47893)
  expect(global.totals).toEqual(sumRollups(global.activity))
  expect(alpha.totals).toEqual(sumRollups(alpha.activity))
  expect(beta.totals).toEqual(sumRollups(beta.activity))
  expect(alpha.totals.tokens.input + beta.totals.tokens.input).toBe(global.totals.tokens.input)

  expect(ticketResult.totals.tokens.input).toBe(33347) // chat 1600 + PR reviews 31747
  expect(chatResult.totals.tokens.input).toBe(1600) // ticket chat only; epic and PR-review are excluded
  expect(ticketResult.totals).toEqual(sumRollups(ticketResult.activity))
  expect(chatResult.totals).toEqual(sumRollups(chatResult.activity))
  expect(ticketResult.activity.find((a) => a.kind === 'pr_review')?.tokens.input).toBe(31747)
  expect(chatResult.activity.find((a) => a.kind === 'pr_review')?.tokens.input).toBe(0)
  expect(alpha.activity.find((a) => a.kind === 'epic_session')?.tokens.input).toBe(12966)
  expect(ticketResult.activity.find((a) => a.kind === 'epic_session')?.observations).toBe(0)

  // Epic sessions contribute to board/global totals but not to any ticket or chat total.
  expect(ticketResult.totals.tokens.input + (alpha.activity.find((a) => a.kind === 'epic_session')?.tokens.input ?? 0))
    .toBeLessThan(alpha.totals.tokens.input)

  // Archived and deleted cards keep their stable ticket id; only the deleted title is unavailable.
  const ticketGroups = global.groups.filter((g) => g.groupBy === 'ticket')
  expect(ticketGroups.find((g) => g.ticketId === archived)).toMatchObject({
    ticketTitle: 'archived card', totals: { tokens: { input: 30 } }
  })
  expect(ticketGroups.find((g) => g.ticketId === deleted)).toMatchObject({
    ticketTitle: null, totals: { tokens: { input: 1000 } }
  })
  expect(db.getAnalytics('ticket', deleted, { startDate: '2026-01-01', endDate: '2027-12-31' }).totals.tokens.input)
    .toBe(1000)

  // Pre-collection is reported separately, never added to the ticket/chat collected totals.
  const all = db.getAnalytics('global', null)
  const allChat = db.getAnalytics('chat', ticketA)
  expect(all.preCollection).toMatchObject({
    observations: 1,
    reportedTokens: { input: 1000, output: 100 },
    reportedCharges: [{ currency: 'USD', amount: 5 }]
  })
  expect(allChat.totals.preCollectionObservations).toBe(1)
  expect(allChat.totals.tokens.input).toBe(1600)

  // Identical filters reconcile at every scope, and exact resolved-model filtering never uses requestedModel.
  for (const filter of [
    {},
    { harness: 'pi' },
    { harness: 'claude' },
    { resolvedModel: 'claude-sonnet-4-5-20250929' },
    { resolvedModel: 'gpt-6.1-terra' },
    { startDate: '2026-05-01', endDate: '2026-05-01' }
  ]) {
    const g = db.getAnalytics('global', null, filter)
    const a = db.getAnalytics('board', boardA, filter)
    const b = db.getAnalytics('board', boardB, filter)
    expect(a.totals.tokens.input + b.totals.tokens.input, JSON.stringify(filter)).toBe(g.totals.tokens.input)
    expect(g.totals, JSON.stringify(filter)).toEqual(sumRollups(g.activity))
    expect(db.getAnalytics('ticket', ticketA, filter).totals.tokens.input, JSON.stringify(filter))
      .toBeLessThanOrEqual(g.totals.tokens.input)
    expect(db.getAnalytics('chat', ticketA, filter).totals.tokens.input, JSON.stringify(filter))
      .toBeLessThanOrEqual(db.getAnalytics('ticket', ticketA, filter).totals.tokens.input)
  }
  expect(db.getAnalytics('global', null, { resolvedModel: 'opus' }).totals.observations).toBe(0)
  expect(db.getAnalytics('global', null, { resolvedModel: 'moonshotai/kimi-k2.7-code' }).totals.observations).toBe(0)

  for (const grouping of ['day', 'harness', 'resolved_model', 'activity_type', 'ticket', 'epic', 'pr_review'] as const) {
    const groups = global.groups.filter((g) => g.groupBy === grouping)
    expect(groups.length, grouping).toBeGreaterThan(0)
    expect(sumRollups(groups.map((g) => g.totals)), grouping).toEqual(global.totals)
  }
})

/* ---------------------------------------------------------------------------------------------------------
 * Session lifecycles: failed, stopped, epic and PR-review sessions
 * ------------------------------------------------------------------------------------------------------ */

function runFake(
  db: ReturnType<typeof createDb>, scenario: string, attribution: UsageObservation['attribution']
) {
  return startSession({
    harness: fake, bin: process.execPath, cwd: process.cwd(), model: scenario, permission: 'read',
    firstTurn: 'go', maxTurns: 1, idleTimeoutMin: 1, spawn,
    onEvent: () => {}, onSessionId: () => {}, onArtifact: () => {},
    usage: {
      attribution, runId: null, requestedModel: scenario, harnessVersion: 'fake-1',
      allocateAttempt: (sessionId) => db.allocateUsageAttempt(sessionId),
      onObservation: (observation) => { db.recordUsageObservation(observation) }
    }
  })
}

test('usage survives a failed session, a stopped session, and keeps epic/PR identity', async () => {
  const { db, boardId, taskId, epicId } = setup('fake')

  const failed = runFake(db, 'usagefail', ticket(boardId, taskId, epicId))
  expect(await failed.result).toMatchObject({ type: 'failed' })
  expect(db.usageObservationsForTicket(taskId)).toMatchObject([{
    tokens: tokens({ input: 7, output: 3, cache_read: 0, cache_write: 0, reasoning: null }),
    countedTokens: tokens({ input: 7, output: 3, cache_read: 0, cache_write: 0, reasoning: null })
  }])
  expect(db.getAnalytics('global', null).totals.tokens.input).toBe(7)

  const stoppedTask = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'stopped')
  const stopped = runFake(db, 'usagehang', ticket(boardId, stoppedTask))
  await waitUntil(() => db.usageObservationsForTicket(stoppedTask).length === 1)
  stopped.kill('stopped by test')
  expect(await stopped.result).toMatchObject({ type: 'failed' })
  expect(db.usageObservationsForTicket(stoppedTask)).toMatchObject([{
    tokens: tokens({ input: 9, output: 4, cache_read: 0, cache_write: 0, reasoning: null })
  }])
  expect(db.getAnalytics('ticket', stoppedTask).totals.tokens.input).toBe(9)

  const epicSession = db.recordUsageObservation({
    schemaVersion: 1,
    event: 'usage_observation',
    identity: { eventId: 'epic-session', sessionId: 'epic', runId: null, attempt: 1 },
    attribution: buildEpicSessionAttribution({ boardId, epicId, mode: 'breakdown' }),
    model: { provider: 'fake', requestedModel: 'epic', resolvedModel: 'fake-model' },
    tokens: tokens({ input: 11 }), semantics: 'incremental', charge: null, billingBasis: 'unknown',
    timestamps: { observedAt: '2026-12-10T10:00:00.000Z', sessionStartedAt: null, collectedAt: '2026-12-10T10:00:01.000Z', durationMs: null },
    collection: { status: 'active', coverage: 'collected' }, harness: { id: 'fake', version: null }
  })
  expect(epicSession.observation.attribution).toEqual({ kind: 'epic_session', boardId, epicId, mode: 'breakdown' })
  expect(epicSession.observation.identity.runId).toBeNull()
  expect(db.getAnalytics('ticket', stoppedTask).activity.find((a) => a.kind === 'epic_session')?.observations).toBe(0)
  expect(db.getAnalytics('board', boardId).activity.find((a) => a.kind === 'epic_session')?.tokens.input).toBe(11)

  const reviewed = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'reviewed')
  const review = db.recordUsageObservation({
    schemaVersion: 1,
    event: 'usage_observation',
    identity: { eventId: 'pr-review', sessionId: 'review', runId: null, attempt: 1 },
    attribution: buildPrReviewAttribution({ boardId, taskId: reviewed, prNumber: 42, prUrl: 'https://example.test/pr/42' }),
    model: { provider: 'fake', requestedModel: 'review', resolvedModel: 'fake-model' },
    tokens: tokens({ input: 13 }), semantics: 'incremental', charge: null, billingBasis: 'unknown',
    timestamps: { observedAt: '2026-12-10T10:01:00.000Z', sessionStartedAt: null, collectedAt: '2026-12-10T10:01:01.000Z', durationMs: null },
    collection: { status: 'active', coverage: 'collected' }, harness: { id: 'fake', version: null }
  })
  expect(review.observation.attribution).toMatchObject({
    kind: 'pr_review', boardId, taskId: reviewed, prNumber: 42, prUrl: 'https://example.test/pr/42'
  })
  expect(db.getAnalytics('ticket', reviewed).totals.tokens.input).toBe(13)
  expect(db.getAnalytics('chat', reviewed).totals.tokens.input).toBe(0)
})

test('a mid-session model change keeps a separate cumulative baseline per model', () => {
  const db = createDb(':memory:')
  db.startUsageCollection('2026-01-01T10:00:00.000Z')
  const record = (eventId: string, model: string, input: number, output: number, at: string) =>
    db.recordUsageObservation({
      schemaVersion: 1,
      event: 'usage_observation',
      identity: { eventId, sessionId: 'model-change', runId: null, attempt: 1 },
      attribution: buildTicketChatAttribution({ boardId: 1, taskId: 1, trigger: 'column_trigger' }),
      model: { provider: 'anthropic', requestedModel: null, resolvedModel: model },
      tokens: tokens({ input, output }),
      semantics: 'cumulative',
      charge: null,
      billingBasis: 'unknown',
      timestamps: { observedAt: at, sessionStartedAt: '2026-01-01T10:00:00.000Z', collectedAt: at, durationMs: null },
      collection: { status: 'active', coverage: 'collected' },
      harness: { id: 'claude', version: null }
    })

  const a1 = record('model-a-1', 'model-a', 100, 50, '2026-01-01T10:01:00.000Z')
  const a2 = record('model-a-2', 'model-a', 160, 70, '2026-01-01T10:02:00.000Z')
  // The new model's first total counts in full; the old baseline must not absorb it.
  const b1 = record('model-b-1', 'model-b', 40, 20, '2026-01-01T10:03:00.000Z')
  const b2 = record('model-b-2', 'model-b', 55, 25, '2026-01-01T10:04:00.000Z')
  const a3 = record('model-a-3', 'model-a', 200, 90, '2026-01-01T10:05:00.000Z')

  expect(a1.countedTokens).toEqual(tokens({ input: 100, output: 50 }))
  expect(a2.countedTokens).toEqual(tokens({ input: 60, output: 20 }))
  expect(b1.countedTokens).toEqual(tokens({ input: 40, output: 20 }))
  expect(b2.countedTokens).toEqual(tokens({ input: 15, output: 5 }))
  expect(a3.countedTokens).toEqual(tokens({ input: 40, output: 20 }))
  expect(db.listUsageCheckpoints().map((c) => [c.modelKey, c.tokens.input]).sort())
    .toEqual([['model-a', 200], ['model-b', 55]])
  expect(db.getAnalytics('global', null, { groupBy: 'resolved_model' }).groups
    .filter((g) => g.groupBy === 'resolved_model')
    .map((g) => [g.key, g.totals.tokens.input]))
    .toEqual([['model-a', 200], ['model-b', 55]])
})

/* ---------------------------------------------------------------------------------------------------------
 * Restart persistence
 * ------------------------------------------------------------------------------------------------------ */

test('observations, checkpoints, collection state and attempts survive a restart', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-analytics-')), 'db.sqlite')
  let db = createDb(file)
  db.startUsageCollection(START)
  const boardId = db.createBoard('restart', '/repo', 'main', 'claude')
  const taskId = db.createTask(boardId, db.getBoard(boardId).columns[0].id, 'restart ticket')
  const attribution = ticket(boardId, taskId)

  await runFixtureSession({ db, harness: claude, fixture: 'claude-usage.jsonl', attribution, requestedModel: 'sonnet' })
  expect(db.allocateUsageAttempt(CLAUDE_SESSION)).toBe(2) // the primary run consumed attempt 1
  db.close()

  db = createDb(file)
  expect(db.getUsageCollectionState()).toEqual({ status: 'active', startedAt: START })
  expect(db.usageObservationsForSession(CLAUDE_SESSION)).toHaveLength(2)
  expect(db.getUsageCheckpointForSession(CLAUDE_SESSION)).toMatchObject({
    lastAttempt: 1, tokens: tokens({ input: 1600, output: 350, cache_read: 9000, cache_write: 260, reasoning: 130 })
  })

  await runFixtureSession({
    db, harness: claude, fixture: 'claude-resume.jsonl', attribution, requestedModel: 'sonnet', resume: CLAUDE_SESSION
  })
  const resumed = db.usageObservationsForSession(CLAUDE_SESSION).at(-1)!
  expect(resumed.identity.attempt).toBe(3) // the test consumed attempt 2 before closing; the resumed process gets 3
  expect(resumed.countedTokens).toEqual(tokens({ input: 500, output: 100, cache_read: 3000, cache_write: 40, reasoning: 50 }))
  db.close()

  db = createDb(file)
  expect(db.getUsageCollectionState()).toEqual({ status: 'active', startedAt: START })
  expect(db.usageObservationsForSession(CLAUDE_SESSION)).toHaveLength(3)
  expect(db.allocateUsageAttempt(CLAUDE_SESSION)).toBe(4)
  expect(db.getUsageCheckpointForSession(CLAUDE_SESSION)?.tokens.input).toBe(2100)
  expect(db.getAnalytics('ticket', taskId).totals.tokens.input).toBe(2100)
  db.close()
})

/* ---------------------------------------------------------------------------------------------------------
 * Provider limits: real adapters, explicit unavailable reasons, isolated failures
 * ------------------------------------------------------------------------------------------------------ */

const limitsDir = join(__dirname, '../../../test/fixtures/limits')
const limitFixture = (name: string) => fixtureText(name, limitsDir)
const NO_RPC = async () => ({ code: 0, stdout: '', stderr: '' })

function limitsDeps(fail?: string) {
  const harnesses: Harness[] = [claude, codex, pi, antigravity]
  return createLimits({
    harnesses,
    resolveBin: (id) => id,
    exec: async (bin, args) => {
      if (bin === fail) return { code: 1, stdout: '', stderr: `${bin} offline` }
      if (bin === 'claude') {
        return args[0] === 'auth'
          ? { code: 0, stdout: limitFixture('claude-auth.json'), stderr: '' }
          : { code: 0, stdout: limitFixture('claude-usage.json'), stderr: '' }
      }
      if (bin === 'codex') return { code: 0, stdout: limitFixture('codex-debug-models.json'), stderr: '' }
      if (bin === 'antigravity') return { code: 0, stdout: limitFixture('agy-usage.json'), stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    runRpc: async (bin) => {
      if (bin === 'codex') return { code: 0, stdout: limitFixture('codex-rate-limits.json'), stderr: '' }
      if (bin === 'pi') return { code: 0, stdout: limitFixture('pi-models.json'), stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    now: () => new Date('2026-12-10T12:00:00.000Z')
  })
}

test('all four adapters report discoverable limits or an explicit unsupported reason', async () => {
  const snapshot = await limitsDeps().refreshAll()
  const row = (id: string) => snapshot.harnesses.find((h) => h.harnessId === id)!

  for (const id of ['claude', 'codex', 'pi', 'antigravity']) {
    expect(row(id).status, id).toBe('available')
    expect(row(id).records.length, id).toBeGreaterThan(0)
  }

  expect(row('claude').unavailable).toEqual(expect.arrayContaining([
    { kind: 'context_window', reason: 'unsupported', detail: expect.any(String) },
    { kind: 'api_rate', reason: 'unsupported', detail: expect.any(String) },
    { kind: 'spend', reason: 'unsupported', detail: expect.any(String) }
  ]))
  expect(row('codex').unavailable).toEqual(expect.arrayContaining([
    { kind: 'api_rate', reason: 'unsupported', detail: expect.any(String) }
  ]))
  expect(row('pi').unavailable).toEqual(expect.arrayContaining([
    { kind: 'quota', reason: 'unsupported', detail: expect.any(String) },
    { kind: 'reset', reason: 'unsupported', detail: expect.any(String) },
    { kind: 'api_rate', reason: 'unsupported', detail: expect.any(String) },
    { kind: 'spend', reason: 'unsupported', detail: expect.any(String) }
  ]))
  expect(row('antigravity').unavailable).toEqual(expect.arrayContaining([
    { kind: 'context_window', reason: 'unsupported', detail: expect.any(String) }
  ]))
  // Limits are account/model data, never usage tokens or fabricated charges.
  expect(snapshot.limits.every((limit) => !('tokens' in limit))).toBe(true)
})

test('one provider failing or malformed does not fabricate values or block the others', async () => {
  const failed = await limitsDeps('claude').refreshAll()
  expect(failed.harnesses.find((h) => h.harnessId === 'claude')).toMatchObject({
    status: 'unavailable', checkedAt: null, records: [], error: expect.stringContaining('offline')
  })
  for (const id of ['codex', 'pi', 'antigravity']) {
    expect(failed.harnesses.find((h) => h.harnessId === id)).toMatchObject({ status: 'available' })
    expect(failed.harnesses.find((h) => h.harnessId === id)!.records.length).toBeGreaterThan(0)
  }

  const malformed = createLimits({
    harnesses: [claude, codex, pi, antigravity],
    resolveBin: (id) => id,
    exec: async (bin, args) => {
      if (bin === 'antigravity') return { code: 0, stdout: limitFixture('agy-usage-old.json'), stderr: '' }
      if (bin === 'claude') {
        return args[0] === 'auth'
          ? { code: 0, stdout: limitFixture('claude-auth.json'), stderr: '' }
          : { code: 0, stdout: limitFixture('claude-usage.json'), stderr: '' }
      }
      if (bin === 'codex') return { code: 0, stdout: limitFixture('codex-debug-models.json'), stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    runRpc: async (bin) => {
      if (bin === 'codex') return { code: 0, stdout: limitFixture('codex-rate-limits.json'), stderr: '' }
      if (bin === 'pi') return { code: 0, stdout: limitFixture('pi-models.json'), stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    now: () => new Date('2026-12-10T12:00:00.000Z')
  }).refreshAll()
  const malformedSnapshot = await malformed
  expect(malformedSnapshot.harnesses.find((h) => h.harnessId === 'antigravity')).toMatchObject({
    status: 'unavailable', records: [], checkedAt: null, error: expect.stringMatching(/no enabled quota buckets/)
  })
  expect(malformedSnapshot.harnesses.find((h) => h.harnessId === 'pi')?.status).toBe('available')
  expect(malformedSnapshot.limits.every((limit) => limit.status !== 'unavailable')).toBe(true)
})

// Keep the NO_RPC helper part of the documented adapter contract; it proves the one-shot adapters never
// require a request/response process (and would fail, not silently pass, if they did).
test('one-shot limit adapters do not require an RPC process', async () => {
  expect(await claude.limits!(
    async (args) => args[0] === 'auth'
      ? { code: 0, stdout: limitFixture('claude-auth.json'), stderr: '' }
      : { code: 0, stdout: limitFixture('claude-usage.json'), stderr: '' },
    NO_RPC
  )).toMatchObject({ records: expect.any(Array) })
  expect(await antigravity.limits!(
    async () => ({ code: 0, stdout: limitFixture('agy-usage.json'), stderr: '' }),
    NO_RPC
  )).toMatchObject({ records: expect.any(Array) })
})
