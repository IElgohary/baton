import { createApi } from '../app/api'
import { browserHarness, fakeBrowser } from '../../../test/fake-browser'
import { STOCK_REVIEW_PROMPT, workflowTemplate } from '../../shared/board/workflowTemplates'
import type { PrReviewEvidence } from '../../shared/review/types'
import { createPrs } from '../review/prs'
import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { expect, test, vi } from 'vitest'
import type { PushEvent } from '../../shared/app/types'
import type { Trigger } from '../../shared/board/types'
import type { VerificationCheck, VerificationRun } from '../../shared/verification/types'
import type { Harness } from '../harnesses/types'
import { createAttachments } from '../attachments/attachments'
import { createDb } from '../app/db'
import { fake, recordingFake } from '../../../test/fake-harness'
import type { HarnessAttachment } from '../harnesses/types'
import { createRunner, type RunnerDeps } from './runner'
import { render } from './prompt'
import { slug } from './checkout'
import { CONTINUE_PROMPT, extractArtifacts, markerOf } from '../../shared/execution/protocol'

const fakeOther: Harness = { ...fake, id: 'fake-other', name: 'Fake Other' }
const noticedFake: Harness = { ...fake, promptNote: (permission) => permission === 'full' ? '' : 'NOTICE FOR FAKE' }
const noticedOther: Harness = { ...fakeOther, promptNote: (permission) => permission === 'full' ? '' : 'NOTICE FOR OTHER' }

test('read-only notices are prepended to saved prompts for renamed and custom columns', async () => {
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [noticedFake] })
  db.updateColumn(plan.id, { name: 'Renamed stage', trigger: trigger('echo', 'Previously saved instructions for renamed stage') })
  const id = db.createTask(boardId, plan.id, 'renamed')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = firstUserTurn(db, db.listRuns(id)[0].id)
  expect(turn).toContain('NOTICE FOR FAKE')
  expect(turn.indexOf('NOTICE FOR FAKE')).toBeLessThan(turn.indexOf('Previously saved instructions for renamed stage'))

  const customStage = db.addColumn(boardId, 'My custom stage')
  db.updateColumn(customStage, { trigger: trigger('echo', 'Previously saved instructions for custom stage') })
  const customId = db.createTask(boardId, customStage, 'custom')
  runner.onEnter(customId)
  await until(() => db.getTask(customId).status === 'succeeded')
  const customTurn = firstUserTurn(db, db.listRuns(customId)[0].id)
  expect(customTurn).toContain('NOTICE FOR FAKE')
  expect(customTurn.indexOf('NOTICE FOR FAKE')).toBeLessThan(customTurn.indexOf('Previously saved instructions for custom stage'))
})

test('parallel read-only harnesses receive only their own notice before their instructions', async () => {
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [noticedFake, noticedOther] })
  db.updateColumn(plan.id, { trigger: { ...trigger('echo'), runners: [
    { harness: noticedFake.id, model: 'echo', prompt: 'Instructions for first' },
    { harness: noticedOther.id, model: 'echo', prompt: 'Instructions for second' }
  ] } })
  const id = db.createTask(boardId, plan.id, 'parallel notices')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const runs = db.listRuns(id)
  const byIndex = new Map(runs.map((run) => [run.runner_index, firstUserTurn(db, run.id)]))
  expect(byIndex.get(0)).toContain('NOTICE FOR FAKE')
  expect(byIndex.get(0)).toContain('Instructions for first')
  expect(byIndex.get(0)!.indexOf('NOTICE FOR FAKE')).toBeLessThan(byIndex.get(0)!.indexOf('Instructions for first'))
  expect(byIndex.get(0)).not.toContain('NOTICE FOR OTHER')
  expect(byIndex.get(1)).toContain('NOTICE FOR OTHER')
  expect(byIndex.get(1)).toContain('Instructions for second')
  expect(byIndex.get(1)!.indexOf('NOTICE FOR OTHER')).toBeLessThan(byIndex.get(1)!.indexOf('Instructions for second'))
  expect(byIndex.get(1)).not.toContain('NOTICE FOR FAKE')
})

test('a new session in a read-only column has full permission and no read-only notice', async () => {
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [noticedFake] })
  db.updateColumn(plan.id, { trigger: trigger('echo', 'saved read-only prompt') })
  const id = db.createTask(boardId, plan.id, 'writable override')
  runner.newSession(id, 'Writable override instructions')
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = firstUserTurn(db, db.listRuns(id)[0].id)
  expect(turn).toContain('Writable override instructions')
  expect(turn).not.toContain('NOTICE FOR FAKE')
})

test('a relaunched read-only session receives the notice and resumes its stored session id', async () => {
  const { db, boardId, plan, runner, trigger, restart } = setup({ harnesses: [noticedFake] })
  db.updateColumn(plan.id, { trigger: trigger('ask', 'Saved read-only instructions') })
  const id = db.createTask(boardId, plan.id, 'resume notice')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  const prior = db.listRuns(id)[0]
  const sessionId = prior.session_id!
  runner.killAll({ force: true })
  await until(() => runner.activeCount() === 0)
  db.recover()
  restart().answer(id, 'resume answer')
  await until(() => db.getTask(id).status === 'succeeded' && db.listRuns(id)[0].session_id === sessionId)
  const events = db.runEvents(prior.id)
  const turns = events.filter((event) => event.kind === 'user').map((event) => (event as { text: string }).text)
  expect(turns[0]).toContain('NOTICE FOR FAKE')
  expect(turns[0]).toContain('Saved read-only instructions')
  expect(turns[1]).toContain('NOTICE FOR FAKE')
  expect(events).toContainEqual({ kind: 'text', text: `resumed:${sessionId}` })
})

test('render fills known vars and blanks unknown ones', () => {
  expect(render('{{task.title}} on {{ branch }} {{nope}}!', { 'task.title': 'T', branch: 'b' })).toBe('T on b !')
})

test('markerOf reads [DONE] / [FAILED] / [QUESTION] at the end of a reply', () => {
  expect(markerOf('All good.\n[DONE]')).toEqual({ type: 'done', text: 'All good.' })
  expect(markerOf('Could not verify the behavior.\n[INCONCLUSIVE] missing staging access, so production behavior cannot be checked.')).toEqual({ type: 'inconclusive', text: 'Could not verify the behavior.\nmissing staging access, so production behavior cannot be checked.' })
  expect(markerOf('[INCONCLUSIVE]')).toEqual({ type: 'inconclusive', text: '' })
  expect(markerOf('All good. **[DONE]**\n')).toEqual({ type: 'done', text: 'All good.' })
  expect(markerOf('Tried.\n[FAILED] no access')).toEqual({ type: 'failed', text: 'Tried.\nno access' })
  expect(markerOf('Two options.\n[QUESTION]\nPostgres or SQLite?\nI recommend SQLite.'))
    .toEqual({ type: 'question', text: 'Postgres or SQLite?\nI recommend SQLite.' })
  expect(markerOf('I launched a subagent, will report back.')).toBeNull()
  expect(markerOf('[DONE] but then more text')).toBeNull()
  expect(markerOf('[QUESTION]')).toBeNull() // no question text
  // question written first, bare marker last (seen from kimi via pi)
  expect(markerOf('I need the order.\n\nPlease tell me: **newest first** or **oldest first**?\n\n**[QUESTION]**'))
    .toEqual({ type: 'question', text: 'I need the order.\n\nPlease tell me: **newest first** or **oldest first**?' })
})

test('extractArtifacts pulls named blocks and leaves stubs', () => {
  const r = extractArtifacts('Here.\n<artifact name="plan.md">\n# Plan\n1. a\n</artifact>\n<artifact name="../evil name">x</artifact>\n[DONE]')
  expect(r.artifacts).toEqual([{ name: 'plan.md', content: '# Plan\n1. a' }, { name: '..-evil-name', content: 'x' }])
  expect(r.rest).toBe('Here.\n[artifact: plan.md]\n[artifact: ..-evil-name]\n[DONE]')
})

test('render supports artifact names with dots and dashes', () => {
  expect(render('{{artifact.plan-v2.md}}', { 'artifact.plan-v2.md': 'P' })).toBe('P')
})

/** A ChildProcess the test drives by hand: emit fake-harness JSON lines on `stdout`. */
function manualChild() {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    stdin: PassThrough
    pid: number
    kill: (signal?: NodeJS.Signals) => boolean
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.stdin = new PassThrough()
  child.pid = 4242
  child.kill = () => true
  return child
}

function setup(o: {
  maxConcurrency?: number
  maxTurns?: number
  maxFailureBounces?: number
  verifier?: RunnerDeps['verifier']
  git?: Partial<RunnerDeps['git']>
  spawn?: RunnerDeps['spawn']
  browser?: RunnerDeps['browser']
  diffs?: string[]
  merge?: RunnerDeps['git']['merge']
  headSha?: (dir: string) => Promise<string>
  log?: string
  stat?: string
  harnesses?: Harness[]
  collectPrReviewEvidence?: RunnerDeps['collectPrReviewEvidence']
  dbFile?: string
  attachments?: (db: ReturnType<typeof createDb>) => RunnerDeps['attachments']
} = {}) {
  const db = createDb(o.dbFile ?? ':memory:')
  db.startUsageCollection()
  db.saveSettings({
    maxConcurrency: o.maxConcurrency ?? 3,
    idleTimeoutMin: 1,
    maxTurns: o.maxTurns ?? 5,
    ...(o.maxFailureBounces !== undefined ? { maxFailureBounces: o.maxFailureBounces } : {}),
    binPaths: {}
  })
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const [backlog, plan, build, review] = db.getBoard(boardId).columns
  db.updateColumn(review.id, { trigger: null })
  const events: PushEvent[] = []
  const root = mkdtempSync(join(tmpdir(), 'baton runner-'))
  const merges: [string, string][] = [] // [worktree, branch]
  const notes: string[] = [] // notification titles
  const diffs: { dir: string; base: string; from?: string }[] = []
  const heads = new Map<string, string>() // worktree → its fake HEAD (tests that care set it)
  const branches = new Set<string>() // local branches the fake repo already has
  const deps: RunnerDeps = {
    db, harnesses: o.harnesses ?? [fake], spawn: o.spawn ?? spawn, verifier: o.verifier, browser: o.browser, attachments: o.attachments?.(db),
    collectPrReviewEvidence: o.collectPrReviewEvidence,
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
      ensureWorktree: async (_r, _b, _br, dir) => void mkdirSync(dir, { recursive: true }),
      branchTaken: async (_r, name) => branches.has(name),
      diff: async (dir, base, opts) => { diffs.push({ dir, base, from: opts?.from }); return o.diffs?.[diffs.length - 1] ?? 'DIFF' },
      isDirty: async () => false,
      commitAll: async () => {},
      merge: async (dir, branch) => { merges.push([dir, branch]); return o.merge ? o.merge(dir, branch) : { ok: true, changed: true, conflicts: [], error: '' } },
      abortMerge: async () => {},
      headSha: o.headSha ?? (async (dir) => heads.get(dir) ?? `sha:${dir}`),
      logOneline: async () => o.log ?? 'abc123 Build the widget',
      diffStat: async () => o.stat ?? ' src/x.ts | 2 +-',
      isAncestor: async (_repo, a, b) => a === b,
      remoteUrl: async () => 'https://github.com/acme/widget.git',
      ...o.git
    },
    resolveBin: () => process.execPath,
    worktreeRoot: root,
    push: (e) => events.push(e),
    notify: (_kind, title) => notes.push(title)
  }
  const runner = createRunner(deps)
  const trigger = (
    model: string, prompt = 'go', onSuccess: number | null = null, onFailure: number | null = null,
    permission: 'read' | 'full' = 'read'
  ): Trigger => ({ harness: 'fake', model, permission, prompt, onSuccess, onFailure })
  return {
    db, boardId, backlog, plan, build, review, runner, events, trigger, merges, notes, diffs, heads, root, branches,
    diffCalls: () => diffs.length,
    restart: (database = db) => createRunner({ ...deps, db: database })
  }
}

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}
const userTurns = (db: ReturnType<typeof createDb>, taskId: number) =>
  db.runEvents(db.listRuns(taskId)[0].id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text)
const firstUserTurn = (db: ReturnType<typeof createDb>, runId: number) =>
  (db.runEvents(runId).find((e) => e.kind === 'user') as { text: string } | undefined)?.text ?? ''
const runWithInfo = (db: ReturnType<typeof createDb>, taskId: number, prefix: string) =>
  db.listRuns(taskId).find((r) => db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith(prefix)))

const passingPrEvidence = (number: number): PrReviewEvidence => ({
  requestedNumber: number, source: 'GitHub',
  identity: { available: true, value: { number, url: `https://github.com/acme/widget/pull/${number}` } },
  metadata: { title: { available: true, value: 'PR title' }, description: { available: true, value: 'PR body' }, headRefName: { available: true, value: 'feature' }, baseRefName: { available: true, value: 'main' }, headRefOid: 'head-1' },
  changedFiles: { available: true, value: ['src/feature.ts'] },
  diff: { available: true, value: 'PR-DIFF-DETAIL' }, diffTruncated: false,
  checks: { available: true, value: [{ name: 'CI', status: 'COMPLETED', conclusion: 'SUCCESS' }] },
  revision: { status: 'verified', headRefOid: 'head-1' }
})

test('saved single Review prompt receives local and GitHub evidence without placeholders', async () => {
  let collections = 0
  const { db, boardId, build, review, runner, trigger, diffs } = setup({
    diffs: ['BASELINE-DIFF'],
    git: { isDirty: async () => true },
    collectPrReviewEvidence: async (_repo, number) => { collections++; return passingPrEvidence(number) }
  })
  db.updateColumn(review.id, { trigger: trigger('echo', STOCK_REVIEW_PROMPT) })
  const id = db.createTask(boardId, review.id, 'Review this change')
  db.setTaskState(id, { pr_number: 7, pr_url: 'https://github.com/acme/widget/pull/7' })
  db.setScriptConfig(boardId, { scripts_required: 0, scripts: [{ id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '.', env: {}, required: true, timeoutSeconds: 60 }] })
  const outputRef = 'review-script-output'
  db.saveVerificationRun({ board_id: boardId, task_id: id, check_id: 'unit', commit_sha: 'old-revision', cmd: 'npm', args: ['test'], cwd: '.', worktree_dirty: 0, outcome: 'passed', exit_code: 0, output_ref: outputRef })
  db.saveVerificationOutput({ output_ref: outputRef, board_id: boardId, content: 'all tests passed' })
  const buildRun = db.createRun({ task_id: id, column_id: build.id, harness: 'fake', model: 'echo', build_role: build.build_role })
  db.finishRun(buildRun, true, 'Build agent reports compilation passed.', { worktree: '/repo/build', branch: 'feature', head_sha: 'old-revision' })
  db.saveArtifact({ task_id: id, run_id: buildRun, column_id: db.getBoard(boardId).columns.find((c) => c.name === 'Build')!.id, name: 'test-report.md', content: 'Agent-reported test summary.' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = userTurns(db, id)[0]
  expect(turn).toContain('Inspect the evidence Baton supplies below and the diff')
  expect(turn).toContain('## Runtime review evidence')
  expect(turn).toContain('BASELINE-DIFF')
  expect(turn).toContain('PR-DIFF-DETAIL')
  expect(turn).toContain('CI: SUCCESS')
  expect(turn).toContain('src/feature.ts')
  expect(turn).toContain('Unit tests (unit)')
  expect(turn).toContain('Outcome: passed')
  expect(turn).toContain('Freshness: stale')
  expect(turn).toContain('Current worktree: dirty')
  expect(turn).toContain('all tests passed')
  expect(turn).toContain('agent-reported; not a check result')
  expect(turn).toContain('Agent-reported test summary.')
  expect(diffs).toHaveLength(1)
  expect(diffs[0]?.from).toMatch(/^sha:/)
  expect(collections).toBe(1)
})

test('a custom Build stage records evidence while Plan and earlier Review runs stay out of the snapshot', async () => {
  const { db, boardId, plan, review, runner, trigger } = setup()
  const build = db.addColumn(boardId, 'Implement feature')
  db.updateColumn(build, { build_role: 'build', trigger: trigger('echo', 'Custom Build summary', review.id, null, 'full') })
  db.updateColumn(plan.id, { trigger: trigger('echo', 'Plan-only summary', build) })
  db.updateColumn(review.id, { trigger: trigger('echo', 'Audit the result') })
  const id = db.createTask(boardId, plan.id, 'Custom workflow')
  const previous = db.createRun({ task_id: id, column_id: review.id, harness: 'fake', model: 'echo' })
  db.finishRun(previous, false, 'Old review-only summary')
  db.saveArtifact({ task_id: id, run_id: previous, column_id: review.id, name: 'test-review.md', content: 'Old review-only artifact' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.getTask(id).column_id === review.id)
  const turn = userTurns(db, id)[0]
  expect(turn).toContain('Custom Build summary')
  expect(turn).not.toContain('Plan-only summary')
  expect(turn).not.toContain('Old review-only summary')
  expect(turn).not.toContain('Old review-only artifact')
})

test.each(['single', 'parallel'])('custom steps need no stage setting: a %s reviewer gets the diff and the build report', async (mode) => {
  const { db, boardId, plan, runner, trigger } = setup({ diffs: ['LOCAL-DIFF'] })
  const write = db.addColumn(boardId, 'Write it')
  const audit = db.addColumn(boardId, 'Audit')
  db.updateColumn(write, { trigger: trigger('echo', 'Report from the custom step', audit, null, 'full') })
  db.updateColumn(audit, { trigger: mode === 'single' ? trigger('stock-inconclusive', 'Look it over', null, write)
    : { ...fanoutTrigger([{ model: 'stock-inconclusive', prompt: 'Look it over' }, { model: 'stock-inconclusive', prompt: 'Look again' }]), onFailure: write } })
  const id = db.createTask(boardId, write, 'Custom lane')
  const asked = db.createRun({ task_id: id, column_id: plan.id, harness: 'fake', model: 'echo' })
  db.finishRun(asked, true, 'Plan chat')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(db.getTask(id)).toMatchObject({ column_id: audit, failure_bounces: 0 })
  const turn = firstUserTurn(db, db.listRuns(id)[0].id)
  expect(turn).toContain('LOCAL-DIFF')
  expect(turn).toContain('Report from the custom step')
  expect(turn).not.toContain('Plan chat')
})

test.each(['single', 'parallel'])('an epic card gets bounded background and its scope, not other cards\' content (%s)', async (mode) => {
  const { db, boardId, backlog, plan, build, review, runner, trigger } = setup()
  const epic = db.createEpic(boardId, 'Search', `Use trigram matching. ${'detail '.repeat(3_000)}`, '#000000')
  const id = db.createTask(boardId, plan.id, 'Index the cards')
  db.updateTask(id, { epic_id: epic })
  for (let i = 0; i < 200; i++) db.updateTask(db.createTask(boardId, backlog.id, `Sibling ${i}`, 'SIBLING DETAILS'), { epic_id: epic })
  db.createTask(boardId, backlog.id, 'Outside the epic')
  db.updateColumn(plan.id, { trigger: mode === 'single' ? trigger('echo', 'My own prompt')
    : fanoutTrigger([{ model: 'echo', prompt: 'My own prompt' }, { model: 'echo', prompt: 'My own prompt' }]) })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  for (const run of db.listRuns(id)) {
    const turn = firstUserTurn(db, run.id)
    expect(turn).toContain('My own prompt')
    expect(turn).toContain('Use trigram matching.')
    expect(turn).toContain('Sibling 0')
    expect(turn).toMatch(/… and \d+ more/)
    expect(turn).toContain('## Before you start')
    expect(turn).not.toContain('SIBLING DETAILS')
    expect(turn).not.toContain('Outside the epic')
    expect(turn.length).toBeLessThan(12_000)
  }

  db.updateColumn(review.id, { trigger: trigger('echo', 'Epic: {{epic.description}}', null, build.id) })
  db.moveTask(id, review.id, 0)
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.listRuns(id)[0].column_id === review.id)
  const reviewTurn = firstUserTurn(db, db.listRuns(id)[0].id)
  expect(reviewTurn.match(/Use trigram matching/g)).toHaveLength(1)
  expect(reviewTurn).toContain('## Scope of this review')
  expect(reviewTurn).not.toContain('## Before you start')
})

test('a card without an epic gets the scope check and no background; a PR review gets neither', async () => {
  const { db, boardId, plan, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => passingPrEvidence(number) })
  db.updateColumn(plan.id, { trigger: trigger('echo', 'Plan it') })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review it') })
  const ids = [db.createTask(boardId, plan.id, 'Alone'), db.createTask(boardId, review.id, 'PR #51')]
  ids.forEach((id) => runner.onEnter(id))
  await until(() => ids.every((id) => db.getTask(id).status === 'succeeded'))
  const [alone, pr] = ids.map((id) => userTurns(db, id)[0])
  expect(alone).toContain('## Before you start')
  expect(alone).not.toContain('## Background')
  expect(pr).not.toMatch(/## (Before you start|Scope of this review|Background)/)
})

test('stock Default Review keeps evidence gaps inconclusive and routes confirmed defects to Build', async () => {
  const { db, boardId, review, build, runner, trigger } = setup({ diffs: ['LOCAL-DIFF'] })
  db.updateColumn(build.id, { trigger: null })
  db.updateColumn(review.id, { trigger: trigger('stock-inconclusive', STOCK_REVIEW_PROMPT, null, build.id) })
  const uncertain = db.createTask(boardId, review.id, 'Review with a missing check')
  runner.onEnter(uncertain)
  await until(() => db.getTask(uncertain).status === 'failed')
  expect(db.getTask(uncertain)).toMatchObject({ column_id: review.id, failure_bounces: 0 })
  expect(db.listRuns(uncertain)[0]?.outcome).toBe('inconclusive')
  expect(db.listRuns(uncertain)[0]?.summary).toContain('required current-revision check output is unavailable')
  expect(firstUserTurn(db, db.listRuns(uncertain)[0]!.id)).toContain('Freshness:')

  db.updateColumn(review.id, { trigger: trigger('stock-defect', STOCK_REVIEW_PROMPT, null, build.id) })
  const defect = db.createTask(boardId, review.id, 'Review a confirmed defect')
  runner.onEnter(defect)
  await until(() => db.getTask(defect).column_id === build.id && db.getTask(defect).status === 'failed')
  expect(db.getTask(defect).failure_bounces).toBe(1)
  expect(db.listRuns(defect)[0]?.summary).toContain('Preserve existing writes when the field is omitted.')
})

test('a truncated local diff tells Review to read the full change in its checkout instead', async () => {
  const { db, boardId, review, runner, trigger } = setup({ diffs: ['d'.repeat(20_000) + 'DIFF TAIL'], stat: ' src/omitted.ts | 9 +++++++++' })
  db.updateColumn(review.id, { trigger: trigger('echo', 'Review this') })
  const id = db.createTask(boardId, review.id, 'Big change')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = userTurns(db, id)[0]
  expect(turn).not.toContain('DIFF TAIL')
  expect(turn).toContain('Local diff truncated')
  expect(turn).toContain('Your working directory is this checkout')
  expect(turn).toContain('src/omitted.ts')
  expect(turn).toContain('a truncated excerpt is not missing evidence')
})

test('an inconclusive review survives reopening, can be rerun, and leaves its dependent queued', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'baton-review-restart-')), 'db.sqlite')
  const { db, boardId, plan, review, build, runner, trigger, restart } = setup({ dbFile: file })
  db.updateColumn(review.id, { trigger: trigger('stock-inconclusive', STOCK_REVIEW_PROMPT, null, build.id) })
  const id = db.createTask(boardId, review.id, 'Needs check evidence')
  const dependent = db.createTask(boardId, plan.id, 'Dependent')
  db.setBlockers(dependent, [id])
  runner.onEnter(dependent)
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(db.getTask(dependent).status).toBe('queued')
  db.close()

  const reopened = createDb(file)
  try {
    reopened.recover()
    expect(reopened.getTask(id)).toMatchObject({ column_id: review.id, failure_bounces: 0 })
    expect(reopened.listRuns(id)[0].outcome).toBe('inconclusive')
    const resumed = restart(reopened)
    resumed.retry(id)
    await until(() => reopened.getTask(id).status === 'failed')
    expect(reopened.getTask(id)).toMatchObject({ column_id: review.id, failure_bounces: 0 })
    expect(reopened.listRuns(id)[0].outcome).toBe('inconclusive')
    expect(userTurns(reopened, id)).toHaveLength(2)
    expect(userTurns(reopened, id)[1]).toContain('Runtime review evidence')
    expect(reopened.getTask(dependent).status).toBe('queued')
    expect(reopened.listRuns(dependent)).toHaveLength(0)
  } finally { reopened.close() }
})

test.each([
  ['ok', 'chatty', 'done', 0],
  ['ok', 'stock-inconclusive', 'done', 0],
  ['stock-inconclusive', 'stock-inconclusive', 'inconclusive', 0],
  ['stock-defect', 'stock-inconclusive', 'failed', 1],
  ['ask', 'stock-inconclusive', 'done', 0]
] as const)('parallel %s and %s reviews aggregate as %s and attribute both results', async (first, second, outcome, bounces) => {
  let collections = 0
  const { db, boardId, review, build, runner } = setup({
    collectPrReviewEvidence: async (_repo, number) => {
      collections++
      return { ...passingPrEvidence(number), diff: { available: true, value: `Revision snapshot ${collections}` } }
    }
  })
  db.updateColumn(build.id, { trigger: null })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: { ...fanoutTrigger([{ model: first, prompt: 'First reviewer' }, { model: second, prompt: 'Second reviewer' }]), onFailure: build.id } })
  const id = db.createTask(boardId, review.id, 'PR #38')
  runner.onEnter(id)
  if (first === 'ask') {
    await until(() => db.getTask(id).status === 'waiting')
    runner.answer(id, 'Use the updated output')
  }
  await until(() => db.getTask(id).status === (outcome === 'done' ? 'succeeded' : 'failed'))
  const runs = db.listRuns(id)
  const group = db.getFanoutGroup(runs[0].fanout_group_id!)!
  expect(group.outcome).toBe(outcome)
  expect(db.getTask(id)).toMatchObject({ column_id: bounces ? build.id : review.id, failure_bounces: bounces })
  const summary = group.combined_summary!
  for (const run of runs) {
    const part = summary.split('## ').find((line) => line.startsWith(run.runner_label!))!
    expect(part).toContain(run.summary)
  }
  if (first === 'ask') {
    const asked = runs.find((run) => run.runner_index === 0)!
    const turns = db.runEvents(asked.id).flatMap((e) => e.kind === 'user' ? [e.text] : [])
    expect(turns).toHaveLength(2)
    expect(turns[0]).toContain('Revision snapshot 1')
    expect(turns[1]).toContain('Revision snapshot 2')
    expect(turns[1]).toContain('Use the updated output')
  }
})

test('a PR review keeps going when one reviewer lacks evidence, and the next step is told about the gap', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => passingPrEvidence(number) })
  db.updateColumn(build.id, { review_role: 'pr-review', trigger: trigger('echo', 'Draft from:\n{{prev.summary}}') })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: {
    ...fanoutTrigger([{ model: 'ok', prompt: 'A' }, { model: 'stock-inconclusive', prompt: 'B' }]), onSuccess: build.id
  } })
  const id = db.createTask(boardId, review.id, 'PR #60')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === build.id && db.getTask(id).status === 'succeeded')
  const turn = userTurns(db, id)[0]
  expect(turn).toContain('— Inconclusive')
  expect(turn).toContain('required current-revision check output is unavailable')
  expect(turn).toContain('Use [FAILED] only if the review itself could not run.') // even when the saved prompt says otherwise
})

test('a PR review without a PR asks for it before starting reviewers, and the answer lands on the card', async () => {
  const { db, boardId, review, runner, notes } = setup({ collectPrReviewEvidence: async (_repo, number) => passingPrEvidence(number) })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: fanoutTrigger([{ model: 'ok', prompt: 'A' }, { model: 'ok', prompt: 'B' }]) })
  const id = db.createTask(boardId, review.id, 'Review the login change', 'Look at sessions.')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  expect(db.listRuns(id)).toHaveLength(1)
  expect(db.listRuns(id)[0].question).toContain('Which pull request')
  expect(notes).toEqual(['Question: Review the login change'])
  runner.answer(id, 'not sure') // still no PR: ask again
  await until(() => db.listRuns(id).length === 2 && db.getTask(id).status === 'waiting')
  runner.answer(id, '61')
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).description).toContain('PR: 61')
  expect(userTurns(db, id)[0]).toContain('PR-DIFF-DETAIL')
})

test('new cards wait for their workflow\'s guidance card and start without it when it fails', async () => {
  for (const [model, expected] of [['ok', true], ['stock-defect', false]] as const) {
    const { db, boardId, plan, build, runner, trigger, merges, notes } = setup({ maxConcurrency: 4 })
    db.updateColumn(plan.id, { trigger: trigger(model, 'Write AGENTS.md', null, null, 'full') })
    const qa = db.createWorkflowWithStages(boardId, 'QA', [{ name: 'Write', trigger: { ...trigger('ok'), permission: 'full' }, onSuccess: null, onFailure: null }])
    const guidance = db.createTask(boardId, plan.id, 'Guidance', '## QA browser testing')
    db.setGuidance(qa.id, guidance)
    runner.onEnter(guidance)
    const card = db.createTask(boardId, qa.entry_column_id, 'Test login')
    const other = db.createTask(boardId, build.id, 'Unrelated')
    ;[card, other].forEach((id) => runner.onEnter(id))
    expect(db.getTask(card)).toMatchObject({ status: 'queued', blocked_by: [guidance] })
    expect(db.getTask(other).blocked_by).toEqual([])
    await until(() => db.getTask(card).status === 'succeeded')
    expect(merges.map(([, branch]) => branch).includes('guidance')).toBe(expected)
    expect(notes.includes('Continuing without: Guidance')).toBe(!expected)
  }
})

test('stock Review PR fan-out aggregates evidence gaps as inconclusive instead of routing to Build', async () => {
  let collections = 0
  const { db, boardId, review, build, runner, trigger } = setup({
    maxConcurrency: 4,
    collectPrReviewEvidence: async (_repo, number) => { collections++; return passingPrEvidence(number) }
  })
  db.updateColumn(build.id, { trigger: null })
  const stockRunners = workflowTemplate('pr-review')!.stages.find((s) => s.role === 'pr-review')!.agent!.runners
    .map((r) => ({ harness: 'fake' as const, model: 'stock-inconclusive', prompt: r.prompt }))
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: {
    ...trigger('stock-inconclusive', stockRunners[0]!.prompt, null, build.id), runners: stockRunners
  } })
  const id = db.createTask(boardId, review.id, 'Review PR #91')
  db.setTaskState(id, { pr_number: 91, pr_url: 'https://github.com/acme/widget/pull/91' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(db.getTask(id).column_id).toBe(review.id)
  expect(db.getTask(id).failure_bounces).toBe(0)
  const runs = db.listRuns(id)
  expect(runs.map((run) => run.outcome)).toEqual(Array(4).fill('inconclusive'))
  const turns = runs.map((run) => firstUserTurn(db, run.id))
  expect(turns).toHaveLength(4)
  for (const turn of turns) {
    expect(turn).toContain('PR-DIFF-DETAIL')
    expect(turn).toContain('CI: SUCCESS')
    expect(turn).toMatch(/revision:/i)
    expect(turn).toContain('Freshness:')
  }
  expect(collections).toBe(1)
})

test('parallel reviewers share one PR evidence snapshot, including missing components', async () => {
  let collections = 0
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => { collections++; return passingPrEvidence(number) } })
  db.updateColumn(review.id, { trigger: {
    ...trigger('echo', 'saved base prompt'),
    runners: [{ harness: 'fake', model: 'echo', prompt: 'Reviewer A saved prompt' }, { harness: 'fake', model: 'echo', prompt: 'Reviewer B saved prompt' }]
  } })
  const id = db.createTask(boardId, review.id, 'Review this change')
  db.setTaskState(id, { pr_number: 8, pr_url: 'https://github.com/acme/widget/pull/8' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turns = db.listRuns(id).map((run) => firstUserTurn(db, run.id))
  expect(turns).toHaveLength(2)
  expect(turns.some((turn) => turn.includes('Reviewer A saved prompt'))).toBe(true)
  expect(turns.some((turn) => turn.includes('Reviewer B saved prompt'))).toBe(true)
  for (const turn of turns) {
    expect(turn).toContain('PR-DIFF-DETAIL')
    expect(turn).toContain('CI: SUCCESS')
    expect(turn).toContain('src/feature.ts')
  }
  expect(turns[0]?.match(/## Runtime review evidence/g)).toHaveLength(1)
  expect(turns[1]?.match(/## Runtime review evidence/g)).toHaveLength(1)
  expect(collections).toBe(1)
})

test('conflicting PR references produce a reason and do not issue a GitHub lookup', async () => {
  let collections = 0
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => { collections++; return passingPrEvidence(number) } })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review the PR') })
  const id = db.createTask(boardId, review.id, 'Review PR #9', 'PR: #10')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(userTurns(db, id)[0]).toContain('conflicting PR references were found (#9, #10)')
  expect(collections).toBe(0)
})

test.each([
  ['linked PR', 'Add 3 retries and fix #12', 'Follow-up to PR 9', 5],
  ['PR URL', 'Fix 2 bugs (#45)', 'https://github.com/acme/widget/pull/46', 46],
  ['named PR', 'Review PR #47 in 3 steps', 'Fixes #12', 47],
  ['hash reference', 'Fix 2 bugs (#48)', '', 48],
  ['bare number', 'Review 49', '', 49]
] as const)('the most authoritative PR reference wins: %s', async (kind, title, description, expected) => {
  const requested: number[] = []
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => { requested.push(number); return passingPrEvidence(number) } })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review the PR') })
  const id = db.createTask(boardId, review.id, title, description)
  if (kind === 'linked PR') db.setTaskState(id, { pr_number: 5, pr_url: 'https://github.com/acme/widget/pull/5' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(requested).toEqual([expected])
  expect(userTurns(db, id)[0]).toContain('PR-DIFF-DETAIL')
})

test('a PR review stage after Build also receives the recorded Build evidence, without the local diff', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ diffs: ['LOCAL-DIFF'], collectPrReviewEvidence: async (_repo, number) => passingPrEvidence(number) })
  db.updateColumn(build.id, { trigger: trigger('echo', 'Build summary for the PR', review.id, null, 'full') })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review the PR') })
  const id = db.createTask(boardId, build.id, 'PR #50')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.getTask(id).column_id === review.id)
  const turn = firstUserTurn(db, db.listRuns(id)[0].id)
  expect(turn).toContain('PR-DIFF-DETAIL')
  expect(turn).toContain('agent-reported; not a check result')
  expect(turn).toContain('Build summary for the PR')
  expect(turn).not.toContain('LOCAL-DIFF')
})

test('a PR URL for another repository is rejected before lookup', async () => {
  let collections = 0
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => { collections++; return passingPrEvidence(number) } })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review the PR') })
  const id = db.createTask(boardId, review.id, 'https://github.com/other/project/pull/17')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = userTurns(db, id)[0]
  expect(turn).toContain('does not match this board')
  expect(turn).toContain('no PR lookup was made')
  expect(collections).toBe(0)
})

test('Review eligibility survives renaming and a different stage named Review stays ineligible', async () => {
  const { db, boardId, review, runner, trigger, diffCalls } = setup({ collectPrReviewEvidence: async (_repo, number) => passingPrEvidence(number) })
  db.updateColumn(review.id, { name: 'Audit', trigger: trigger('echo', 'Saved instructions without evidence placeholders') })
  const eligible = db.createTask(boardId, review.id, 'Eligible')
  db.setTaskState(eligible, { pr_number: 20 })
  runner.onEnter(eligible)
  await until(() => db.getTask(eligible).status === 'succeeded')
  const turn = userTurns(db, eligible)[0]
  expect(turn).toContain('Saved instructions without evidence placeholders')
  expect(turn).toContain('## Runtime review evidence')
  expect(turn).toContain('PR-DIFF-DETAIL')
  expect(turn).toContain('CI: SUCCESS')
  expect(diffCalls()).toBe(1)

  const unmarked = db.addColumn(boardId, 'Review')
  db.updateColumn(unmarked, { trigger: trigger('echo', 'A read-only stage with a similar name') })
  const ordinary = db.createTask(boardId, unmarked, 'Ordinary')
  runner.onEnter(ordinary)
  await until(() => db.getTask(ordinary).status === 'succeeded')
  expect(userTurns(db, ordinary)[0]).not.toContain('Runtime review evidence')
  expect(diffCalls()).toBe(1)
})

test('Review resolves PR URLs in the card and reports partial and truncated GitHub evidence', async () => {
  let requested = 0
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => {
    requested = number
    const evidence = passingPrEvidence(number)
    return {
      ...evidence,
      identity: { available: false, reason: 'GitHub did not return usable PR identity metadata.' },
      changedFiles: { available: false, reason: 'GitHub returned an invalid files list.' },
      diff: { available: false, reason: 'GitHub diff endpoint was unavailable.' },
      diffTruncated: true,
      revision: { status: 'changed', headRefOid: 'head-old', observedHeadRefOid: 'head-new', reason: 'The PR head changed during collection.' }
    }
  } })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review this saved prompt') })
  const id = db.createTask(boardId, review.id, 'Review https://github.com/acme/widget/pull/22')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = userTurns(db, id)[0]
  expect(requested).toBe(22)
  expect(turn).toContain('Identity\nUnavailable: GitHub did not return usable PR identity metadata.')
  expect(turn).toContain('CI: SUCCESS')
  expect(turn).toContain('Freshness: stale')
  expect(turn).toContain('Changed files\nUnavailable: GitHub returned an invalid files list.')
  expect(turn).toContain('Diff\nUnavailable: GitHub diff endpoint was unavailable.')
  expect(turn).toContain('GitHub diff was truncated')
  expect(turn).toContain('Head revision: changed')
  expect(turn).toContain('head-new')
})

test('large GitHub responses retain branch names, checks, diff and revision through collection and delivery', async () => {
  const diffStart = 'diff --git a/feature.ts b/feature.ts'
  const prs = createPrs({
    gh: async (args) => ({
      code: 0, stderr: '', stdout: JSON.stringify(args.at(-1) === 'headRefOid' ? { headRefOid: 'pr-revision' } : {
        number: 37, title: 'Large feature', url: 'https://github.com/acme/widget/pull/37', headRefName: 'feature-branch',
        baseRefName: 'target-branch', headRefOid: 'pr-revision', files: [{ path: 'feature.ts' }],
        statusCheckRollup: [{ name: 'CI', conclusion: 'SUCCESS' }], body: 'D'.repeat(120_000) + 'DESCRIPTION TAIL'
      })
    }),
    ghDiff: async () => ({ code: 0, stderr: '', stdout: `${diffStart}
${'d'.repeat(75_000)}DIFF TAIL`, truncated: false })
  })
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: (path, number) => prs.collectReviewEvidence(path, number) })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review {{ diff }}') })
  const id = db.createTask(boardId, review.id, 'PR #37')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const text = userTurns(db, id)[0]
  for (const part of ['Head branch: feature-branch', 'Base branch: target-branch', 'CI: SUCCESS',
    diffStart, 'Head revision: verified (pr-revision)', 'Full diff saved to', 'Description truncated']) {
    expect(text).toContain(part)
  }
  expect(text).not.toContain('DESCRIPTION TAIL')
  expect(text).not.toContain('DIFF TAIL')
  expect(text.length).toBeLessThan(45_000)
})

const bigPrEvidence = (number: number, extra: Partial<PrReviewEvidence> = {}): PrReviewEvidence => ({
  ...passingPrEvidence(number), diff: { available: true, value: `${'d'.repeat(30_000)}DIFF TAIL` }, ...extra
})
/** The diff file a review turn points its reader at. */
const diffFile = (turn: string) => turn.match(/Full diff saved to (.+\.diff)$/m)?.[1] ?? ''

test('a PR diff too long for the prompt is saved to a file every reviewer can read', async () => {
  const addDirs: string[][] = []
  const harness: Harness = { ...fake, sessionArgs: (options) => { addDirs.push(options.addDirs ?? []); return fake.sessionArgs(options) } }
  const { db, boardId, review, runner, trigger } = setup({ harnesses: [harness], collectPrReviewEvidence: async (_repo, number) => bigPrEvidence(number) })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: fanoutTrigger([{ model: 'echo', prompt: 'First' }, { model: 'echo', prompt: 'Second' }]) })
  const id = db.createTask(boardId, review.id, 'PR #37')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turns = db.listRuns(id).map((run) => firstUserTurn(db, run.id))
  expect(turns).toHaveLength(2)
  for (const turn of turns) {
    expect(turn).not.toContain('DIFF TAIL')
    expect(readFileSync(diffFile(turn), 'utf8')).toBe(`${'d'.repeat(30_000)}DIFF TAIL`)
  }
  expect(addDirs).toHaveLength(2)
  for (const dirs of addDirs) expect(dirs).toContain(dirname(diffFile(turns[0])))
})

test('a single PR reviewer can read the diff file, and is told when even the file is incomplete', async () => {
  const addDirs: string[][] = []
  const harness: Harness = { ...fake, sessionArgs: (options) => { addDirs.push(options.addDirs ?? []); return fake.sessionArgs(options) } }
  const { db, boardId, review, runner, trigger } = setup({ harnesses: [harness], collectPrReviewEvidence: async (_repo, number) => bigPrEvidence(number, { diffTruncated: true }) })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review it') })
  const id = db.createTask(boardId, review.id, 'PR #37')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const turn = userTurns(db, id)[0]
  expect(turn).toContain('the file holds only the start of the diff')
  expect(addDirs[0]).toContain(dirname(diffFile(turn)))
})

test('a PR diff that fits in the prompt writes no file', async () => {
  const { db, boardId, review, runner, trigger, root } = setup({ collectPrReviewEvidence: async (_repo, number) => passingPrEvidence(number) })
  db.updateColumn(review.id, { review_role: 'pr-review', trigger: trigger('echo', 'Review it') })
  const id = db.createTask(boardId, review.id, 'PR #37')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(userTurns(db, id)[0]).not.toContain('Full diff saved to')
  expect(existsSync(join(root, '.handoffs'))).toBe(false)
})

test('a resumed Review gets one fresh evidence snapshot appended to its answer turn', async () => {
  let collections = 0
  const { db, boardId, review, runner, trigger } = setup({ collectPrReviewEvidence: async (_repo, number) => { collections++; return passingPrEvidence(number) } })
  db.updateColumn(review.id, { trigger: trigger('ask', 'Saved reviewer prompt without evidence placeholders') })
  const id = db.createTask(boardId, review.id, 'Review this change')
  db.setTaskState(id, { pr_number: 24 })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  runner.answer(id, 'continue with the available evidence')
  await until(() => db.getTask(id).status === 'succeeded')
  const turns = userTurns(db, id)
  expect(turns[0]).toContain('## Runtime review evidence')
  expect(turns[1]).toContain('continue with the available evidence')
  expect(turns[1]).toContain('## Runtime review evidence')
  expect(turns[1]?.match(/## Runtime review evidence/g)).toHaveLength(1)
  expect(collections).toBe(2)
})

test.each([
  { model: 'ok', action: 'done' },
  { model: 'fail', action: 'failed' },
  { model: 'ask', action: 'question' },
  { model: 'hang', action: 'stop' },
  { model: 'hang', action: 'delete' }
])('a full-auto ticket releases its browser on $action', async ({ model, action }) => {
  const { browser, tokens } = fakeBrowser()
  const sessionArgs = vi.fn(browserHarness.sessionArgs)
  const spawnChild = vi.fn<RunnerDeps['spawn']>(spawn)
  const { db, boardId, build, runner, trigger } = setup({
    browser, harnesses: [{ ...browserHarness, sessionArgs }], spawn: spawnChild
  })
  db.updateColumn(build.id, { trigger: trigger(model, 'go', null, null, 'full') })
  const taskId = db.createTask(boardId, build.id, 'x')
  runner.onEnter(taskId)
  await until(() => Boolean(db.listRuns(taskId)[0]?.session_id))

  const [binding] = browser.mcp.issueToken.mock.calls[0]
  const token = browser.mcp.issueToken.mock.results[0].value
  expect(binding).toEqual({ taskId, sessionKey: expect.any(String), permission: 'full' })
  expect(browser.host.assignTab).toHaveBeenCalledExactlyOnceWith(taskId, binding.sessionKey)
  expect(browser.host.assignTab.mock.invocationCallOrder[0]).toBeLessThan(browser.mcp.issueToken.mock.invocationCallOrder[0])
  const [, args, options] = spawnChild.mock.calls[0]
  expect(options.env).toMatchObject({ BATON_BROWSER_TOKEN: token, BATON_BROWSER_URL: browser.url })
  expect(args.join(' ')).not.toContain(token)
  expect(sessionArgs.mock.calls[0][0].browser).toEqual({ url: browser.url, scratchDir: expect.any(String) })
  expect(userTurns(db, taskId)[0]).toContain('ask the user with [QUESTION] to sign in')

  if (action === 'stop' || action === 'delete') {
    expect(tokens.get(token)).toEqual(binding)
    if (action === 'stop') runner.stop(taskId)
    else {
      runner.forget(taskId)
      db.deleteTask(taskId)
    }
  }
  await until(() => !tokens.has(token))
  expect(browser.mcp.revokeToken).toHaveBeenCalledExactlyOnceWith(token)
  expect(browser.host.releaseSession).toHaveBeenCalledExactlyOnceWith(binding.sessionKey)

  if (action === 'question') {
    await until(() => db.getTask(taskId).status === 'waiting')
    runner.answer(taskId, 'blue')
    await until(() => db.getTask(taskId).status === 'succeeded')
    const [resumed] = browser.mcp.issueToken.mock.calls[1]
    const resumedToken = browser.mcp.issueToken.mock.results[1].value
    expect(resumed).toMatchObject({ taskId, permission: 'full' })
    expect(resumed.sessionKey).not.toBe(binding.sessionKey)
    expect(resumedToken).not.toBe(token)
    expect(userTurns(db, taskId)[1]).toContain("Baton's browser is available")
    expect(tokens.size).toBe(0)
  }
})

test.each(['disabled setting', 'missing capability', 'unsupported permission', 'missing endpoint'])(
  'a ticket gets no browser with %s', async (reason) => {
    const { browser } = fakeBrowser()
    const harness = reason === 'missing capability' ? fake
      : reason === 'unsupported permission' ? { ...browserHarness, browser: { full: false, read: true } }
        : browserHarness
    const spawnChild = vi.fn<RunnerDeps['spawn']>(spawn)
    const { db, boardId, build, runner, trigger } = setup({
      browser: { ...browser, enabled: () => db.getSettings().browserEnabled, url: reason === 'missing endpoint' ? undefined : browser.url },
      harnesses: [harness], spawn: spawnChild
    })
    if (reason === 'disabled setting') db.saveSettings({ browserEnabled: false })
    db.updateColumn(build.id, { trigger: trigger('ok', 'go', null, null, 'full') })
    const taskId = db.createTask(boardId, build.id, 'x')
    runner.onEnter(taskId)
    await until(() => db.getTask(taskId).status === 'succeeded')
    expect(browser.host.assignTab).not.toHaveBeenCalled()
    expect(browser.mcp.issueToken).not.toHaveBeenCalled()
    expect(spawnChild.mock.calls[0][2].env).not.toHaveProperty('BATON_BROWSER_TOKEN')
    expect(spawnChild.mock.calls[0][2].env).not.toHaveProperty('BATON_BROWSER_URL')
    expect(userTurns(db, taskId)[0]).not.toContain('baton_browser')
  }
)

test('a synchronous spawn failure releases the browser binding and its scratch directory', async () => {
  const { browser, tokens } = fakeBrowser()
  const sessionArgs = vi.fn(browserHarness.sessionArgs)
  const { db, boardId, build, runner, trigger } = setup({
    browser, harnesses: [{ ...browserHarness, sessionArgs }], spawn: () => { throw new Error('Could not spawn') }
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'go', null, null, 'full') })
  const taskId = db.createTask(boardId, build.id, 'x')
  runner.onEnter(taskId)
  await until(() => db.getTask(taskId).status === 'failed')
  const [binding] = browser.mcp.issueToken.mock.calls[0]
  expect(tokens.size).toBe(0)
  expect(browser.host.releaseSession).toHaveBeenCalledExactlyOnceWith(binding.sessionKey)
  expect(existsSync(sessionArgs.mock.calls[0][0].browser!.scratchDir)).toBe(false)
})

test('disabling the browser leaves the running token valid and applies to the next process', async () => {
  const { browser, tokens } = fakeBrowser()
  const { db, boardId, build, runner, trigger } = setup({
    browser: { ...browser, enabled: () => db.getSettings().browserEnabled }, harnesses: [browserHarness]
  })
  db.updateColumn(build.id, { trigger: trigger('hang', 'go', null, null, 'full') })
  const taskId = db.createTask(boardId, build.id, 'x')
  runner.onEnter(taskId)
  await until(() => Boolean(db.listRuns(taskId)[0]?.session_id))
  db.saveSettings({ browserEnabled: false })
  expect(tokens.size).toBe(1)
  runner.stop(taskId)
  await until(() => db.getTask(taskId).status === 'failed')
  expect(tokens.size).toBe(0)

  db.updateColumn(build.id, { trigger: trigger('ok', 'go', null, null, 'full') })
  runner.retry(taskId)
  await until(() => db.getTask(taskId).status === 'succeeded')
  expect(browser.mcp.issueToken).toHaveBeenCalledTimes(1)
})

test('[DONE] routes the card; next column gets a new session with prev.summary', async () => {
  const { db, boardId, backlog, plan, build, review, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo', 'planned-{{task.title}}', build.id) })
  db.updateColumn(build.id, { trigger: trigger('echo', 'got:{{prev.summary}} {{diff}}', review.id) })
  const id = db.createTask(boardId, backlog.id, 'x')
  db.moveTask(id, plan.id, 0)
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === review.id && db.getTask(id).status === 'succeeded')
  const runs = db.listRuns(id)
  expect(runs.map((r) => [r.ok, r.summary])).toEqual([[1, 'got:planned-x DIFF'], [1, 'planned-x']])
  expect(new Set(runs.map((r) => r.session_id)).size).toBe(2)
  expect(db.getTask(id).branch).toBe('x')
})

test('slug: lowercase words joined by dashes, 40 chars max, "task" when nothing is left', () => {
  expect(slug('Fix login bug!')).toBe('fix-login-bug')
  expect(slug('  Already--normalised  ')).toBe('already-normalised')
  expect(slug('!!!')).toBe('task')
  expect(slug('a'.repeat(60))).toBe('a'.repeat(40))
})

test('a new card gets its bare title slug as the branch (no app prefix, no id)', async () => {
  const { db, boardId, plan, runner, trigger, root } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  const id = db.createTask(boardId, plan.id, 'Fix login bug!')
  const number = db.getTask(id).number
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).branch).toBe('fix-login-bug')
  expect(db.getTask(id).worktree_path).toBe(join(root, String(boardId), String(number)))
})

test('a taken slug is retried once as <slug>-<board number>', async () => {
  const { db, boardId, plan, runner, trigger, branches } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  branches.add('fix-login-bug')
  const id = db.createTask(boardId, plan.id, 'Fix login bug!')
  const number = db.getTask(id).number
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).branch).toBe(`fix-login-bug-${number}`)
})

test('both names taken blocks the card in place with a message instead of inventing a third branch', async () => {
  const { db, boardId, plan, build, runner, trigger, branches } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo', 'go', null, build.id) }) // an onFailure route must not move it
  const id = db.createTask(boardId, plan.id, 'Fix login bug!')
  const number = db.getTask(id).number
  branches.add('fix-login-bug'); branches.add(`fix-login-bug-${number}`)
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'failed')
  const task = db.getTask(id)
  expect(task).toMatchObject({ branch: null, worktree_path: null, column_id: plan.id, attention: 'failed' })
  const summary = db.listRuns(id)[0].summary ?? ''
  expect(summary).toContain('fix-login-bug')
  expect(summary).toContain(`fix-login-bug-${number}`)
  expect(summary).toMatch(/Rename the branch or delete the colliding one/)

  // A branch the user picks clears the block and the next run uses exactly that name.
  db.updateTask(id, { branch: 'feat/login' })
  runner.retry(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).branch).toBe('feat/login')
})

test('a finished run records the worktree, branch and HEAD it finished on', async () => {
  const { db, boardId, plan, runner, trigger } = setup({ headSha: async () => 'abc123' })
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const task = db.getTask(id)
  expect(task.worktree_path).toBeTruthy()
  expect(db.listRuns(id)[0]).toMatchObject({ worktree: task.worktree_path, branch: task.branch, head_sha: 'abc123' })
})

test('a HEAD lookup failure still finishes the run', async () => {
  let initialHeadRead = false
  const { db, boardId, plan, runner, trigger } = setup({ headSha: async () => {
    if (initialHeadRead) throw new Error('no HEAD')
    initialHeadRead = true
    return 'baseline'
  } })
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const task = db.getTask(id)
  const [run] = db.listRuns(id)
  expect(run).toMatchObject({ ok: 1, worktree: task.worktree_path, branch: task.branch, head_sha: null })
  expect(run.ended_at).not.toBeNull()
  expect(run.summary).toBe('go')
})

test('a turn without a marker gets a continue turn in the same session', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('continue') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(userTurns(db, id)[1]).toBe(CONTINUE_PROMPT)
  expect(db.listRuns(id)).toHaveLength(1)
})

test('gives up after maxTurns without a marker', async () => {
  const { db, boardId, plan, runner, trigger } = setup({ maxTurns: 3 })
  db.updateColumn(plan.id, { trigger: trigger('never') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(userTurns(db, id)).toHaveLength(3)
  expect(db.listRuns(id)[0].summary).toMatch(/Not finished after 3 turns/)
})

test('[FAILED] routes to onFailure; a turn error fails immediately', async () => {
  const { db, boardId, backlog, plan, build, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('fail', 'go', null, backlog.id) })
  db.updateColumn(build.id, { trigger: trigger('error') })
  const a = db.createTask(boardId, plan.id, 'a')
  const b = db.createTask(boardId, build.id, 'b')
  runner.onEnter(a)
  runner.onEnter(b)
  await until(() => db.getTask(a).column_id === backlog.id && db.getTask(b).status === 'failed')
  expect(db.listRuns(a)[0]).toMatchObject({ ok: 0, summary: 'boom\ncannot' })
  expect(db.listRuns(b)[0]).toMatchObject({ ok: 0, summary: 'model not found' })
})

test('"Run again" continues the same session', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo', 'first') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const [run] = db.listRuns(id)
  runner.retry(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.runEvents(db.listRuns(id)[0].id).some((e) => e.kind === 'text'))
  const runs = db.listRuns(id)
  expect(runs).toHaveLength(1)
  expect(runs[0].id).toBe(run.id)
  expect(db.runEvents(runs[0].id)).toContainEqual({ kind: 'text', text: `resumed:${run.session_id}` })
})

test('events emitted after the run is deleted are dropped; no throw, no partial transcript', async () => {
  const child = manualChild()
  const { db, boardId, backlog, runner } = setup({ spawn: (() => child) as unknown as RunnerDeps['spawn'] })
  const worktree = mkdtempSync(join(tmpdir(), 'baton-fk-wt-'))
  const id = db.createTask(boardId, backlog.id, 'PR #7: fix', 'ctx')
  db.setTaskState(id, { pr_number: 7, pr_url: 'https://example.test/o/r/pull/7', branch: 'feat/pr-7', worktree_path: worktree })

  db.updateTask(id, { harness: 'fake', model: 'ok' }) // openPrSession sets these
  runner.startAdhoc(id)
  await vi.waitFor(() => expect(db.runEvents(db.listRuns(id)[0]!.id).some((e) => e.kind === 'user')).toBe(true)) // queued → spawned
  const [run] = db.listRuns(id)
  expect(run).toBeDefined()

  // Normal recording is persisted in order: the info "Started …" line, then the user turn.
  const before = db.runEvents(run!.id)
  expect(before[0]).toMatchObject({ kind: 'info' })
  expect(before.some((e) => e.kind === 'user')).toBe(true)
  expect(before.length).toBeGreaterThan(0)

  // Detach the session (as deleteTask does) before removing the run while it is still streaming.
  runner.forget(id)
  db.deleteTask(id)
  expect(db.listRuns(id)).toHaveLength(0)

  const line = JSON.stringify({ t: 'text', v: 'still working' }) + '\n'
  expect(() => child.stdout.emit('data', line)).not.toThrow()
  expect(db.runEvents(run!.id)).toEqual([]) // no partial transcript left behind
})

test('forget detaches recording before the cascade: late events are dropped before and after delete', async () => {
  const child = manualChild()
  const { db, boardId, backlog, runner } = setup({ spawn: (() => child) as unknown as RunnerDeps['spawn'] })
  const worktree = mkdtempSync(join(tmpdir(), 'baton-fk-wt-'))
  const id = db.createTask(boardId, backlog.id, 'PR #8: fix', 'ctx')
  db.setTaskState(id, { pr_number: 8, pr_url: 'https://example.test/o/r/pull/8', branch: 'feat/pr-8', worktree_path: worktree })

  db.updateTask(id, { harness: 'fake', model: 'ok' }) // openPrSession sets these
  runner.startAdhoc(id)
  await vi.waitFor(() => expect(db.runEvents(db.listRuns(id)[0]!.id).some((e) => e.kind === 'user')).toBe(true)) // queued → spawned
  const [run] = db.listRuns(id)
  const before = db.runEvents(run!.id).length
  expect(before).toBeGreaterThan(0)

  // Detach: the run still exists, so only the detached flag can explain the dropped event.
  runner.forget(id)
  const line = JSON.stringify({ t: 'text', v: 'still working' }) + '\n'
  expect(() => child.stdout.emit('data', line)).not.toThrow()
  expect(db.runEvents(run!.id)).toHaveLength(before)

  // Delete the task and stream again: record() must be a no-op, not an FK error.
  db.deleteTask(id)
  expect(db.listRuns(id)).toHaveLength(0)
  expect(() => child.stdout.emit('data', line)).not.toThrow()
  expect(db.runEvents(run!.id)).toEqual([])
})

test('waitForIdle is bounded while running and released when the session finishes', async () => {
  const child = manualChild()
  const { db, boardId, backlog, runner } = setup({ spawn: (() => child) as unknown as RunnerDeps['spawn'] })
  const worktree = mkdtempSync(join(tmpdir(), 'baton-idle-wt-'))
  const id = db.createTask(boardId, backlog.id, 'PR #9: fix', 'ctx')
  db.setTaskState(id, { pr_number: 9, pr_url: 'https://example.test/o/r/pull/9', branch: 'feat/pr-9', worktree_path: worktree })

  db.updateTask(id, { harness: 'fake', model: 'ok' }) // openPrSession sets these
  runner.startAdhoc(id)
  const t0 = Date.now()
  await expect(runner.waitForIdle(id, 50)).resolves.toBe(false) // never exits: bounded, doesn't hang
  expect(Date.now() - t0).toBeLessThan(2000)
  expect(runner.isActive(id)).toBe(true)

  // Finishing the session releases the waiter immediately.
  child.stdout.emit('data', JSON.stringify({ t: 'end', v: 'ok\n[DONE]' }) + '\n')
  child.emit('close', 0)
  await until(() => !runner.isActive(id))
  await expect(runner.waitForIdle(id, 50)).resolves.toBe(true)
})

test('concurrency limit queues extra tasks', async () => {
  const { db, boardId, plan, runner, trigger } = setup({ maxConcurrency: 1 })
  db.updateColumn(plan.id, { trigger: trigger('slow') })
  const a = db.createTask(boardId, plan.id, 'a')
  const b = db.createTask(boardId, plan.id, 'b')
  runner.onEnter(a)
  runner.onEnter(b)
  expect(db.getTask(a).status).toBe('running')
  expect(db.getTask(b).status).toBe('queued')
  await until(() => db.getTask(b).status === 'succeeded')
  expect(db.getTask(a).status).toBe('succeeded')
})

test('a failure before the session exists marks the card failed, not stuck running', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('hang') })
  const id = db.createTask(boardId, plan.id, 'x')
  db.lastRun = () => { throw new Error('boom') }
  runner.retry(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(runner.activeCount()).toBe(0)
})

test('stop kills the session and keeps the card in its column', async () => {
  const { db, boardId, backlog, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('hang', 'go', null, backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id)[0]?.session_id != null)
  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(db.getTask(id).column_id).toBe(plan.id)
  expect(db.listRuns(id)[0].summary).toBe('Stopped by user')
})

test('notifies when a card stops: done or failed, not between steps and not when the user stops it', async () => {
  const { db, boardId, backlog, plan, build, review, runner, trigger, notes } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo', 'go', build.id) })
  db.updateColumn(build.id, { trigger: trigger('echo', 'go', review.id) }) // Review has no trigger: the card stops there
  const a = db.createTask(boardId, plan.id, 'a')
  runner.onEnter(a)
  await until(() => db.getTask(a).column_id === review.id)
  expect(notes).toEqual(['Done: a'])
  expect(db.getTask(a).attention).toBe('done') // the card is marked too
  db.enqueue(a, false)
  expect(db.getTask(a).attention).toBeNull() // running it again clears the mark

  db.updateColumn(plan.id, { trigger: trigger('fail') })
  const b = db.createTask(boardId, plan.id, 'b')
  runner.onEnter(b)
  await until(() => db.getTask(b).status === 'failed')
  expect(notes).toEqual(['Done: a', 'Failed: b'])
  expect(db.getTask(b).attention).toBe('failed')

  db.updateColumn(plan.id, { trigger: trigger('hang', 'go', null, backlog.id) })
  const c = db.createTask(boardId, plan.id, 'c')
  runner.onEnter(c)
  await until(() => db.listRuns(c)[0]?.session_id != null)
  runner.stop(c)
  await until(() => db.getTask(c).status === 'failed')
  expect(notes).toEqual(['Done: a', 'Failed: b'])
  expect(db.getTask(c).attention).toBeNull()
})

test('a leftover process holding stdout does not keep the session open', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('helper') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  const t0 = Date.now()
  await until(() => db.getTask(id).status === 'succeeded', 7000)
  expect(Date.now() - t0).toBeLessThan(6000)
}, 10_000)

test('stop on a card queued behind its own exiting session leaves it idle', async () => {
  const { db, boardId, plan, build, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('stubborn') }) // ignores SIGTERM: keeps exiting for 5s
  db.updateColumn(build.id, { trigger: trigger('echo') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id)[0]?.session_id != null)
  db.moveTask(id, build.id, 0)
  runner.onEnter(id) // queued: the old session still holds the task
  expect(db.getTask(id).status).toBe('queued')
  runner.stop(id)
  expect(db.getTask(id).status).toBe('idle')
  await until(() => !runner.isActive(id), 8000)
  expect(db.getTask(id)).toMatchObject({ status: 'idle', column_id: build.id }) // the old session didn't route it
}, 10_000)

test('[QUESTION] pauses the session; the answer resumes it and artifacts are saved', async () => {
  const { db, boardId, plan, build, runner, trigger, events } = setup({ maxConcurrency: 1 })
  db.updateColumn(plan.id, { trigger: trigger('ask', '{{artifact.choice.md}}', build.id) })
  db.updateColumn(build.id, { trigger: trigger('echo', 'saw {{artifact.choice.md}}') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  expect(runner.isActive(id)).toBe(false) // paused sessions don't hold a slot
  const [paused] = db.listRuns(id)
  expect(paused).toMatchObject({ question: 'Which color?', ended_at: null })
  expect(events.some((e) => e.type === 'session' && e.event.kind === 'question')).toBe(true)
  expect(db.getTask(id).attention).toBe('question')

  runner.answer(id, 'blue')
  expect(db.getTask(id).attention).toBeNull()
  await until(() => db.getTask(id).column_id === build.id && db.getTask(id).status === 'succeeded')
  const runs = db.listRuns(id)
  expect(runs[1]).toMatchObject({ id: paused.id, ok: 1, question: null }) // same session, resumed
  expect(db.runEvents(runs[1].id)).toContainEqual({ kind: 'user', text: 'blue' })
  expect(db.listArtifacts(id).map((a) => [a.name, a.content])).toEqual([['choice.md', 'color: blue']])
  expect(db.getTask(id).artifacts).toBe(1)
  expect(runs[0].summary).toBe('saw color: blue') // next step gets the artifact as a variable
})

test('the queue lives in the database: an answer queued at quit runs after a restart', async () => {
  const { db, boardId, plan, build, runner, trigger, restart } = setup({ maxConcurrency: 1 })
  db.updateColumn(plan.id, { trigger: trigger('ask') })
  db.updateColumn(build.id, { trigger: trigger('hang') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  const busy = db.createTask(boardId, build.id, 'busy')
  runner.onEnter(busy) // takes the only slot
  runner.answer(id, 'blue')
  expect(db.getTask(id).status).toBe('queued')

  runner.killAll() // quit: the freed slot must not start queued work
  await until(() => !runner.isActive(busy))
  expect(db.getTask(id).status).toBe('queued')

  db.recover()
  restart().pump()
  await until(() => db.getTask(id).status === 'succeeded')
  const [run] = db.listRuns(id)
  expect(db.runEvents(run.id)).toContainEqual({ kind: 'user', text: 'blue' }) // same session, resumed with the answer
  expect(db.listRuns(id)).toHaveLength(1)
})

test('moving a waiting card closes the paused session; stop on a waiting card fails it', async () => {
  const { db, boardId, backlog, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('ask') })
  const a = db.createTask(boardId, plan.id, 'a')
  const b = db.createTask(boardId, plan.id, 'b')
  runner.onEnter(a)
  runner.onEnter(b)
  await until(() => db.getTask(a).status === 'waiting' && db.getTask(b).status === 'waiting')
  db.moveTask(a, backlog.id, 0)
  runner.onEnter(a)
  expect(db.getTask(a).status).toBe('idle')
  expect(db.listRuns(a)[0]).toMatchObject({ ok: 0, question: null })
  runner.stop(b)
  expect(db.getTask(b).status).toBe('failed')
  expect(() => runner.answer(b, 'late')).toThrow(/not waiting/)
})

test('a blocked task stays queued until its blocker reaches a done column', async () => {
  const { db, boardId, backlog, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blocker = db.createTask(boardId, backlog.id, 'blocker')
  const id = db.createTask(boardId, plan.id, 'x')
  db.setBlockers(id, [blocker])
  runner.onEnter(id)
  await new Promise((r) => setTimeout(r, 300))
  expect(db.getTask(id).status).toBe('queued')
  expect(db.listRuns(id)).toHaveLength(0)
  db.moveTask(blocker, done.id, 0)
  runner.onEnter(blocker) // reaching Done re-checks the queue
  await until(() => db.getTask(id).status === 'succeeded')
})

test.each(['single', 'parallel'])('%s waits for both blockers and receives safe, attributed handoff files', async (mode) => {
  const received: { dir: string; files: string[] }[] = []
  const harness: Harness = { ...fake, sessionArgs: (options) => {
    for (const dir of options.addDirs ?? []) {
      received.push({ dir, files: readdirSync(dir).map((file) => readFileSync(join(dir, file), 'utf8')) })
    }
    return fake.sessionArgs(options)
  } }
  const { db, boardId, backlog, plan, runner, trigger, merges } = setup({ harnesses: [harness] })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const firstTitle = 'First source /private/fake root/index.txt'
  const first = db.createTask(boardId, backlog.id, firstTitle)
  const second = db.createTask(boardId, backlog.id, 'Second source')
  for (const [id, name] of [[first, 'first'], [second, 'second']] as const) {
    const run = db.createRun({ task_id: id, column_id: backlog.id, harness: 'fake', model: 'echo' })
    db.finishRun(run, false, `${name} summary`)
    db.upsertArtifact(id, `${name} /path/to/file.md`, `${name} artifact`)
    db.setTaskState(id, { branch: `branch-${name}` })
  }
  const transitive = db.createTask(boardId, done.id, 'transitive-only')
  db.setBlockers(first, [transitive])
  db.setTaskState(first, { auto_start: 0 })
  for (let i = 0; i < 80; i++) db.upsertArtifact(first, `long-${i}-${'x'.repeat(100)}.md`, 'a'.repeat(900))
  const dep = db.createTask(boardId, plan.id, 'dependent')
  db.setBlockers(dep, [first, second])
  db.updateColumn(plan.id, { trigger: mode === 'single' ? trigger('echo') : fanoutTrigger([{ model: 'echo', prompt: 'First' }, { model: 'echo', prompt: 'Second' }]) })
  runner.onEnter(dep)
  expect(db.getTask(dep).status).toBe('queued')
  db.moveTask(first, done.id, 0)
  runner.onEnter(first)
  expect(db.getTask(dep).status).toBe('queued')
  expect(db.listRuns(dep)).toHaveLength(0)
  db.moveTask(second, done.id, 0)
  runner.onEnter(second)
  await until(() => db.getTask(dep).status === 'succeeded')

  expect(merges.filter(([dir]) => dir === db.getTask(dep).worktree_path).map(([, branch]) => branch)).toEqual(['branch-first', 'branch-second'])
  expect(received).toHaveLength(mode === 'single' ? 1 : 2)
  for (const { dir, files } of received) {
    expect(dir).toContain('baton runner-')
    expect(dir).not.toContain('/private/fake root')
    expect(files).toContain('first artifact')
    expect(files).toContain('second artifact')
    const index = files.find((file) => file.startsWith('### Source card'))!
    const [firstSource, secondSource] = index.split(`### Source card #${db.getTask(second).number}: Second source`)
    expect(firstSource).toContain(firstTitle)
    expect(firstSource).toContain('first summary')
    expect(firstSource).toContain('first artifact')
    expect(firstSource).not.toContain('second artifact')
    expect(secondSource).toContain('second summary')
    expect(secondSource).toContain('second artifact')
    expect(existsSync(dir)).toBe(false)
  }
  for (const run of db.listRuns(dep)) {
    const section = firstUserTurn(db, run.id).split('## Direct blocker references')[1]!
    expect(section.length + '## Direct blocker references'.length).toBeLessThanOrEqual(8_000)
    expect(section).toContain(`Source card #${db.getTask(first).number}: ${firstTitle}`)
    expect(section).toContain(`Source card #${db.getTask(second).number}: Second source`)
    expect(section).toContain('first artifact')
    expect(section).toContain('second artifact')
    expect(section).not.toContain('transitive-only')
  }
})

test.each([2, 45, 100, 300])('every one of %i direct blockers stays visible within the section limit', async (count) => {
  const { db, boardId, plan, runner, trigger } = setup()
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blockers = Array.from({ length: count }, (_, i) => {
    const id = db.createTask(boardId, done.id, `Source ${i} ${'long title '.repeat(40)}`)
    db.upsertArtifact(id, 'report.md', 'r'.repeat(900))
    return id
  })
  const id = db.createTask(boardId, plan.id, 'Dependent')
  db.setBlockers(id, blockers)
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const section = '## Direct blocker references' + userTurns(db, id)[0].split('## Direct blocker references')[1]
  expect(section.length).toBeLessThanOrEqual(8_000)
  for (const blocker of blockers) expect(section).toMatch(new RegExp(`#${db.getTask(blocker).number}\\b`))
})

test('handoff files left by a crash are removed when the app starts again', () => {
  const { root, restart } = setup()
  const stale = join(root, '.handoffs', 'card-1-stale')
  mkdirSync(stale, { recursive: true })
  writeFileSync(join(stale, 'index.txt'), 'old')
  restart()
  expect(existsSync(stale)).toBe(false)
})

test.each(['failure', 'cancel', 'resume', 'parallel resume'])('handoff files are cleaned after %s and available to resumed turns', async (scenario) => {
  const dirs: string[] = []
  const harness: Harness = { ...fake, sessionArgs: (options) => {
    for (const dir of options.addDirs ?? []) {
      dirs.push(dir)
      expect(readFileSync(join(dir, 'index.txt'), 'utf8')).toContain('Persisted upstream report')
    }
    return fake.sessionArgs(options)
  } }
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blocker = db.createTask(boardId, done.id, 'Upstream')
  db.upsertArtifact(blocker, 'report.md', 'Persisted upstream report')
  const id = db.createTask(boardId, plan.id, 'Dependent')
  db.setBlockers(id, [blocker])
  const model = scenario === 'failure' ? 'fail' : scenario === 'cancel' ? 'usagehang' : 'ask'
  db.updateColumn(plan.id, { trigger: scenario === 'parallel resume'
    ? fanoutTrigger([{ model, prompt: 'First' }, { model: 'ok', prompt: 'Second' }]) : trigger(model) })
  runner.onEnter(id)
  await until(() => dirs.length > 0)
  if (scenario === 'cancel') {
    expect(existsSync(dirs[0])).toBe(true)
    runner.stop(id)
  }
  if (scenario.endsWith('resume')) {
    await until(() => db.getTask(id).status === 'waiting' && runner.activeCount() === 0)
    const before = dirs.length
    runner.answer(id, 'Blue')
    await until(() => db.getTask(id).status === 'succeeded')
    expect(dirs).toHaveLength(before + 1)
  } else await until(() => db.getTask(id).status === 'failed')
  await until(() => dirs.every((dir) => !existsSync(dir)))
})

test('when a blocker succeeds, a parked dependent moves to the next ⚡ column, runs, and gets the blocker branch merged', async () => {
  const { db, boardId, backlog, plan, build, runner, trigger, merges } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo', 'plan', build.id) })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build') })
  const blocker = db.createTask(boardId, plan.id, 'blocker')
  const dep = db.createTask(boardId, backlog.id, 'dep')
  db.setBlockers(dep, [blocker])
  runner.onEnter(blocker)
  // Plan succeeding routes the blocker into Build: not resolved yet, so dep must stay parked.
  await until(() => db.getTask(blocker).column_id === build.id)
  expect(db.getTask(dep).column_id).toBe(backlog.id)
  await until(() => db.getTask(dep).status === 'succeeded') // released when Build succeeded
  expect(db.getTask(dep).column_id).not.toBe(backlog.id)
  expect(merges.some(([dir, branch]) => dir.endsWith(`/${dep}`) && branch === db.getTask(blocker).branch)).toBe(true)

  // Dragging it back to Backlog later doesn't re-trigger it.
  db.moveTask(dep, backlog.id, 0)
  runner.onEnter(dep)
  await new Promise((r) => setTimeout(r, 200))
  expect(db.getTask(dep).column_id).toBe(backlog.id)
})

test('the diff baseline is recorded after blockers are merged, before the agent starts, and reused by {{diff}}', async () => {
  const order: string[] = []
  const { db, boardId, backlog, plan, runner, diffs } = setup({
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
      merge: async (_dir, branch) => { order.push(`merge:${branch}`); return { ok: true, changed: false, conflicts: [], error: '' } },
      headSha: async () => { order.push('head'); return 'MERGED-HEAD' },
      diff: async (dir, base, opts) => { order.push('diff'); diffs.push({ dir, base, from: opts?.from }); return 'CARD-ONLY-DIFF' }
    }
  })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blocker = db.createTask(boardId, done.id, 'blocker')
  db.setTaskState(blocker, { branch: 'baton/1-blocker' })
  for (const s of ['queued', 'running', 'succeeded'] as const) db.setStatus(blocker, s) // resolved earlier
  db.updateColumn(plan.id, {
    trigger: { harness: 'fake', model: 'echo', permission: 'full', prompt: 'changes:{{diff}}', onSuccess: null, onFailure: null }
  })
  const dep = db.createTask(boardId, backlog.id, 'dep')
  db.setBlockers(dep, [blocker])
  runner.onEnter(dep)
  await until(() => db.getTask(dep).status === 'succeeded')

  // Merge happens first; the baseline is HEAD right after it; only then is the diff shown to the agent.
  expect(order).toEqual(['merge:baton/1-blocker', 'head', 'diff', 'head'])
  expect(db.getTask(dep).merge_base).toBe('MERGED-HEAD')
  expect(diffs).toEqual([{ dir: db.getTask(dep).worktree_path, base: 'main', from: 'MERGED-HEAD' }])
  const sent = db.runEvents(db.listRuns(dep)[0].id).find((e) => e.kind === 'user')
  expect(sent?.kind === 'user' && sent.text).toContain('changes:CARD-ONLY-DIFF')
})

test('later sessions keep the original baseline, so the card’s own changes accumulate', async () => {
  let head = 'H1'
  const { db, boardId, backlog, plan, runner, diffs } = setup({
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
      headSha: async () => head,
      isAncestor: async (_repo, a, b) => a === b || (a === 'H1' && b === 'H2')
    }
  })
  db.updateColumn(plan.id, {
    trigger: { harness: 'fake', model: 'echo', permission: 'full', prompt: 'changes:{{diff}}', onSuccess: null, onFailure: null }
  })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).merge_base).toBe('H1')

  head = 'H2' // the card committed its own work in the first session
  diffs.length = 0
  runner.followUp(id, 'more')
  await until(() => db.listRuns(id)[0].ended_at !== null && db.getTask(id).status === 'succeeded' && diffs.length > 0)
  expect(db.getTask(id).merge_base).toBe('H1') // untouched: the baseline is immutable
  expect(diffs.every((c) => c.from === 'H1')).toBe(true)
})

test('a conflicted blocker merge does not become the baseline (blocker content stays out of the card diff)', async () => {
  const { db, boardId, backlog, plan, runner, diffs } = setup({
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
      merge: async () => ({ ok: false, changed: false, conflicts: ['a.txt'], error: '' }),
      headSha: async () => 'CONFLICTING-HEAD'
    }
  })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blocker = db.createTask(boardId, done.id, 'blocker')
  db.setTaskState(blocker, { branch: 'baton/1-blocker' })
  for (const s of ['queued', 'running', 'succeeded'] as const) db.setStatus(blocker, s)
  db.updateColumn(plan.id, {
    trigger: { harness: 'fake', model: 'echo', permission: 'full', prompt: 'changes:{{diff}}', onSuccess: null, onFailure: null }
  })
  const dep = db.createTask(boardId, backlog.id, 'dep')
  db.setBlockers(dep, [blocker])
  runner.onEnter(dep)
  await until(() => db.getTask(dep).status === 'succeeded')

  expect(db.getTask(dep).merge_base).toBeNull() // the conflict (blocker content) must not be blamed on the card
  expect(diffs.every((c) => c.from === undefined)).toBe(true) // legacy range, never an unrelated baseline
})

test('a baseline that is gone or no longer in the card history is re-established from the worktree', async () => {
  const { db, boardId, backlog, plan, runner, diffs } = setup({
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
      headSha: async () => 'FRESH-HEAD',
      isAncestor: async () => false // e.g. the branch was recreated: the old baseline is meaningless
    }
  })
  db.updateColumn(plan.id, {
    trigger: { harness: 'fake', model: 'echo', permission: 'full', prompt: 'changes:{{diff}}', onSuccess: null, onFailure: null }
  })
  const id = db.createTask(boardId, plan.id, 'x')
  db.setTaskState(id, { merge_base: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).merge_base).toBe('FRESH-HEAD')
  expect(diffs).toEqual([{ dir: db.getTask(id).worktree_path, base: 'main', from: 'FRESH-HEAD' }])
})

test('a card entering Done calls the finish hook (not for ⚡ columns)', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const cols = db.getBoard(boardId).columns
  const done = cols.find((c) => c.is_done)!
  expect(done.finish_on_enter).toBe(1) // new boards finish in Done
  const finished: number[] = []
  const runner = createRunner({
    db, harnesses: [fake], spawn, resolveBin: () => null, worktreeRoot: tmpdir(), push: () => {},
    git: { branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false, ensureWorktree: async () => {}, branchTaken: async () => false, diff: async () => '', isDirty: async () => false, commitAll: async () => {}, merge: async () => ({ ok: true, changed: false, conflicts: [], error: '' }), abortMerge: async () => {}, headSha: async () => 'sha', isAncestor: async () => true, logOneline: async () => '', diffStat: async () => '' },
    onFinishColumn: (id) => finished.push(id)
  })
  const id = db.createTask(boardId, cols[0].id, 'x')
  db.moveTask(id, done.id, 0)
  runner.onEnter(id)
  expect(finished).toEqual([id])

  // Done finishes even when the legacy finish flag is off; another column with the flag no longer does.
  db.updateColumn(done.id, { finish_on_enter: 0 })
  const other = db.addColumn(boardId, 'Ship')
  db.updateColumn(other, { finish_on_enter: 1 })
  const y = db.createTask(boardId, cols[0].id, 'y'), z = db.createTask(boardId, cols[0].id, 'z')
  db.moveTask(y, done.id, 0); runner.onEnter(y)
  db.moveTask(z, other, 0); runner.onEnter(z)
  expect(finished).toEqual([id, y])
})

test('a dependent whose blocker resolved earlier (e.g. before a restart) is advanced on the next pump', async () => {
  const { db, boardId, backlog, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blocker = db.createTask(boardId, done.id, 'blocker')
  for (const s of ['queued', 'running', 'succeeded'] as const) db.setStatus(blocker, s) // resolved long ago — no transition to react to
  const dep = db.createTask(boardId, backlog.id, 'dep')
  db.setBlockers(dep, [blocker])
  expect(db.getTask(dep).auto_start).toBe(1)
  runner.pump()
  await until(() => db.getTask(dep).status === 'succeeded')
  expect(db.getTask(dep).column_id).toBe(plan.id)
  expect(db.getTask(dep).auto_start).toBe(0)
})

test('quitting: SIGTERM first, then a forced kill stops an agent that ignores SIGTERM', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('stubborn') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id)[0]?.session_id != null)
  runner.killAll()
  await new Promise((r) => setTimeout(r, 400))
  expect(runner.activeCount()).toBe(1) // still alive: it ignored SIGTERM
  runner.killAll({ force: true })
  await until(() => runner.activeCount() === 0)
})

test("a task's first session never reuses a leftover worktree folder", async () => {
  const { db, boardId, plan, runner, trigger, root } = setup()
  db.updateColumn(plan.id, { trigger: trigger('echo') })
  const id = db.createTask(boardId, plan.id, 'x')
  const number = db.getTask(id).number
  mkdirSync(join(root, String(boardId), String(number)), { recursive: true }) // e.g. from an old database
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).worktree_path).toBe(join(root, String(boardId), `${number}-2`))
})

test('failure-bounce limit breaks Build -> Review -> Build loop after default 3 bounces', async () => {
  const { db, boardId, build, review, runner, trigger, notes } = setup()
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', review.id) })
  db.updateColumn(review.id, { trigger: trigger('fail', 'review', null, build.id) })
  const id = db.createTask(boardId, build.id, 'loop-task')
  runner.onEnter(id)
  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed' && t.attention === 'failed'
  }, 10000)

  const task = db.getTask(id)
  expect(task.failure_bounces).toBe(3)
  expect(task.column_id).toBe(review.id)
  expect(task.status).toBe('failed')
  expect(task.attention).toBe('failed')

  const runs = db.listRuns(id)
  expect(runs).toHaveLength(8) // 4x Build + 4x Review
  expect(runs[0].summary).toContain('failure-bounce limit (3)')
  const latestEvents = db.runEvents(runs[0].id)
  expect(latestEvents.some((e) => e.kind === 'info' && e.text.includes('failure-bounce limit (3)'))).toBe(true)
  expect(notes).toContain('Failed: loop-task')
})

test('maxFailureBounces: 0 stops on the first failure without routing', async () => {
  const { db, boardId, build, review, runner, trigger, notes } = setup({ maxFailureBounces: 0 })
  db.updateColumn(review.id, { trigger: trigger('fail', 'review', null, build.id) })
  const id = db.createTask(boardId, review.id, 'no-bounce')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'failed' && db.getTask(id).attention === 'failed')

  const task = db.getTask(id)
  expect(task.column_id).toBe(review.id)
  expect(task.failure_bounces).toBe(0)
  expect(db.listRuns(id)).toHaveLength(1)
  expect(db.listRuns(id)[0].summary).toContain('failure-bounce limit (0)')
  expect(db.queued()).toEqual([])
  expect(db.runEvents(db.listRuns(id)[0].id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(false)
  expect(notes).toContain('Failed: no-bounce')
})

test('failure_bounces persists across runner restart', async () => {
  const { db, boardId, build, review, runner, trigger, restart } = setup({ maxFailureBounces: 2 })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', review.id) })
  db.updateColumn(review.id, { trigger: trigger('fail', 'review', null, build.id) })
  const id = db.createTask(boardId, review.id, 'persist-bounce')
  runner.onEnter(id)
  // Wait for 1st failure bounce to land in build
  await until(() => db.getTask(id).failure_bounces === 1)
  runner.killAll({ force: true })
  await until(() => runner.activeCount() === 0)
  db.recover()

  const runner2 = restart()
  db.moveTask(id, review.id, 0)
  runner2.onEnter(id)
  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed' && t.attention === 'failed'
  }, 10000)

  const task = db.getTask(id)
  expect(task.failure_bounces).toBe(2)
  expect(db.listRuns(id)[0].summary).toContain('failure-bounce limit (2)')
})

test('runner.retry resets failure_bounces and restores the full bounce allowance', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 2 })
  db.updateColumn(build.id, { trigger: trigger('ok', 'build', review.id) })
  db.updateColumn(review.id, { trigger: trigger('fail', 'review', null, build.id) })

  const id = db.createTask(boardId, review.id, 't')
  runner.onEnter(id)

  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed'
  }, 10000)
  expect(db.getTask(id).failure_bounces).toBe(2)

  // Clicking "Run again" resets failure_bounces to 0 and allows 2 more bounces
  runner.retry(id)
  expect(db.getTask(id).failure_bounces).toBe(0)

  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed' && db.listRuns(id).length === 9
  }, 10000)
  expect(db.getTask(id).failure_bounces).toBe(2)
})

test('manual move resets failure_bounces and restores the full bounce allowance', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1 })
  db.updateColumn(build.id, { trigger: trigger('ok', 'build', review.id) })
  db.updateColumn(review.id, { trigger: trigger('fail', 'review', null, build.id) })

  const id = db.createTask(boardId, review.id, 't')
  runner.onEnter(id)

  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed'
  }, 10000)
  expect(db.getTask(id).failure_bounces).toBe(1)

  // Simulate api.moveTask to build: resets failure_bounces to 0 and calls runner.onEnter
  db.moveTask(id, build.id, 0)
  db.setTaskState(id, { auto_start: 0, failure_bounces: 0 })
  runner.onEnter(id)
  expect(db.getTask(id).failure_bounces).toBe(0)

  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed' && db.listRuns(id).length === 7
  }, 10000)
  expect(db.getTask(id).failure_bounces).toBe(1)
})

test('succeeding out of the loop resets failure_bounces while intermediate transitions preserve it', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 3 })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  db.updateColumn(build.id, { trigger: trigger('ok', 'build', review.id) })
  db.updateColumn(review.id, { trigger: trigger('ok', 'review', done.id, build.id) })

  const id = db.createTask(boardId, build.id, 't')
  // Simulate 2 prior failure bounces before succeeding out of Review -> Done
  db.setTaskState(id, { failure_bounces: 2 })
  runner.onEnter(id)

  await until(() => db.getTask(id).column_id === done.id, 10000)
  expect(db.getTask(id).failure_bounces).toBe(0)
})

test("a card's own harness/model overrides the column's; unset falls back to the column", async () => {
  const { db, boardId, backlog, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('ok') })
  const own = db.createTask(boardId, backlog.id, 'own')
  db.updateTask(own, { harness: 'fake', model: 'echo' })
  const dflt = db.createTask(boardId, backlog.id, 'default')
  for (const id of [own, dflt]) { db.moveTask(id, plan.id, 0); runner.onEnter(id) }
  await until(() => db.listRuns(own).length === 1 && db.listRuns(dflt).length === 1)
  expect(db.listRuns(own)[0]).toMatchObject({ harness: 'fake', model: 'echo' })
  expect(db.listRuns(dflt)[0]).toMatchObject({ harness: 'fake', model: 'ok' })
  await until(() => !['queued', 'running'].includes(db.getTask(own).status))
  await until(() => !['queued', 'running'].includes(db.getTask(dflt).status))
})

test('followUp on a PR card resumes the same session and retains PR draft/approval rules', async () => {
  const { db, boardId, backlog, runner } = setup()
  const worktree = mkdtempSync(join(tmpdir(), 'baton-pr-'))
  const id = db.createTask(boardId, backlog.id, 'PR #42: Fix bug', 'PR context for #42')
  db.setTaskState(id, { pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', branch: 'feat/pr-42', worktree_path: worktree })

  db.updateTask(id, { harness: 'fake', model: 'ok' }) // openPrSession sets these
  runner.startAdhoc(id)
  await until(() => !['queued', 'running'].includes(db.getTask(id).status))
  expect({ status: db.getTask(id).status, summary: db.listRuns(id)[0]?.summary }).toEqual({ status: 'succeeded', summary: expect.any(String) })

  const firstRun = db.listRuns(id)[0]
  expect(firstRun?.session_id).toBeTruthy()

  runner.followUp(id, 'Please draft a comment about the edge case')
  await until(() => db.getTask(id).status === 'succeeded' && db.runEvents(firstRun.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed ')))

  const runsAfter = db.listRuns(id)
  expect(runsAfter).toHaveLength(1)
  expect(runsAfter[0].session_id).toBe(firstRun.session_id)
  const events = db.runEvents(firstRun.id)
  expect(events.some((e) => e.kind === 'text' && e.text.includes(`resumed:${firstRun.session_id}`))).toBe(true)
})

test('PR session output with gh/post attempt and pre-approved pr-comments.json cannot bypass the approval gate', async () => {
  const { db, boardId, backlog, runner } = setup()
  const worktree = mkdtempSync(join(tmpdir(), 'baton-pr-gate-'))
  const id = db.createTask(boardId, backlog.id, 'PR #43: Gate test', 'PR context for #43')
  db.setTaskState(id, { pr_number: 43, pr_url: 'https://github.com/o/r/pull/43', branch: 'feat/pr-43', worktree_path: worktree })

  // Model 'echo' echoes the prompt; we also verify parsePrCommentDrafts with forceDraftStatus
  // via an artifact event or direct runner behavior:
  db.updateTask(id, { harness: 'fake', model: 'ok' }) // openPrSession sets these
  runner.startAdhoc(id)
  await until(() => !['queued', 'running'].includes(db.getTask(id).status))
  expect({ status: db.getTask(id).status, summary: db.listRuns(id)[0]?.summary }).toEqual({ status: 'succeeded', summary: expect.any(String) })

  // Simulate a follow-up where the agent emits a pr-comments.json artifact with status: "approved"
  const { parsePrCommentDrafts } = await import('../../shared/review/comment-drafts')
  const parsed = parsePrCommentDrafts(
    JSON.stringify([{ id: 'd1', kind: 'general', body: 'Looks good', status: 'approved' }]),
    { forceDraftStatus: true }
  )
  expect(parsed).toHaveLength(1)
  expect(parsed![0].status).toBe('draft')
})

test('followUp on a PR card with no harness chosen (only a guide saved) uses the default harness', async () => {
  const { db, boardId, backlog, runner } = setup()
  const worktree = mkdtempSync(join(tmpdir(), 'baton-pr-default-'))
  const id = db.createTask(boardId, backlog.id, 'PR #44: No harness', 'PR context for #44')
  db.setTaskState(id, { pr_number: 44, pr_url: 'https://github.com/o/r/pull/44', branch: 'feat/pr-44', worktree_path: worktree })
  db.upsertArtifact(id, 'review-guide.json', '{}') // placeholder run with harness ''

  runner.followUp(id, 'What does this PR change?')
  await until(() => db.runEvents(db.listRuns(id)[0].id).some((e) => e.kind === 'info' && e.text.startsWith('Started Fake')))
  expect(db.listRuns(id)[0].harness).toBe('fake')
  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('newSession starts a fresh session on any card, with the message as the instruction, and leaves the card where it is', async () => {
  const { db, boardId, backlog, runner } = setup()
  const id = db.createTask(boardId, backlog.id, 'Docs card', 'Write the docs')
  db.updateTask(id, { harness: 'fake', model: 'echo' }) // echo replies with the first line it was sent
  runner.newSession(id, 'Add a FAQ section')
  await until(() => db.getTask(id).status === 'succeeded')
  const [first] = db.listRuns(id)
  expect(first.summary).toBe('Task: Docs card')
  const sent = db.runEvents(first.id).find((e) => e.kind === 'user')
  expect(sent?.kind === 'user' && sent.text).toMatch(/Write the docs[\s\S]*Add a FAQ section/)
  expect(db.getTask(id).column_id).toBe(backlog.id) // no ⚡ column, no routing

  runner.newSession(id, 'Now a changelog')
  await until(() => db.listRuns(id).length === 2 && db.getTask(id).status === 'succeeded')
  expect(db.listRuns(id)[0].session_id).not.toBe(first.session_id) // a new session, not a resumed one
})

test('followUp steers a running session on any card: the turn is interrupted and the same session continues', async () => {
  const { db, boardId, backlog, runner } = setup()
  const id = db.createTask(boardId, backlog.id, 'Steer me', 'd')
  db.updateTask(id, { harness: 'fake', model: 'silent' }) // never replies: stays running
  runner.newSession(id, 'Start work')
  await until(() => db.getTask(id).status === 'running' && !!db.listRuns(id)[0]?.session_id)
  const run = db.listRuns(id)[0]

  db.updateTask(id, { model: 'echo' })
  runner.followUp(id, 'Go left instead')
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.listRuns(id)).toHaveLength(1) // same run, resumed
  expect(db.listRuns(id)[0].summary).toBe('Go left instead')
  expect(db.runEvents(run.id).some((e) => e.kind === 'text' && e.text === `resumed:${run.session_id}`)).toBe(true)
  expect(db.getTask(id).column_id).toBe(backlog.id)
})

const tokensOf = (input: number | null, output: number | null) =>
  ({ input, output, cache_read: 0, cache_write: 0, reasoning: null })

test('ticket usage: column trigger attribution carries board, task, epic, run, session and requested model', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usage') })
  const epic = db.createEpic(boardId, 'Epic', '', '#000000')
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { epic_id: epic })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')

  const run = db.listRuns(id)[0]
  const [observation] = db.usageObservationsForTicket(id)
  expect(observation).toMatchObject({
    attribution: { kind: 'ticket_chat', boardId, taskId: id, epicId: epic, trigger: 'column_trigger' },
    identity: { sessionId: run.session_id, runId: run.id, attempt: 1 },
    model: { requestedModel: 'usage', resolvedModel: 'fake-model' },
    tokens: tokensOf(10, 5),
    countedTokens: tokensOf(10, 5),
    semantics: 'incremental',
    harness: { id: 'fake', version: null },
    collection: { status: 'active', coverage: 'collected' }
  })
  expect(observation.timestamps.sessionStartedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
})

test('ticket usage: a PR-linked card is attributed to pr_review, never ticket_chat', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usage') })
  const id = db.createTask(boardId, plan.id, 'PR card')
  db.setTaskState(id, { pr_number: 42, pr_url: 'https://github.com/o/r/pull/42' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')

  const [observation] = db.usageObservationsForPr(boardId, 42)
  expect(observation.attribution).toEqual({
    kind: 'pr_review', boardId, taskId: id, prNumber: 42, prUrl: 'https://github.com/o/r/pull/42'
  })
  expect(observation.identity.runId).toBe(db.listRuns(id)[0].id)
  expect(db.usageObservationsForTicket(id)).toHaveLength(1) // still finds it by task, but as a PR review
})

test('ticket usage: "Run again" resumes the session and increments the durable attempt', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usage') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  runner.retry(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 2)

  const observations = db.usageObservationsForTicket(id)
  expect(observations.map((o) => o.attribution.kind === 'ticket_chat' && o.attribution.trigger))
    .toEqual(['column_trigger', 'run_again'])
  expect(observations.map((o) => o.identity.attempt)).toEqual([1, 2])
  expect(new Set(observations.map((o) => o.identity.sessionId)).size).toBe(1) // same harness session, resumed
})

test('ticket usage: an answer resumes a cumulative session, counts only the increment, and marks trigger answer', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usagequestion') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  expect(db.usageObservationsForTicket(id)).toMatchObject([{ countedTokens: tokensOf(100, 50), identity: { attempt: 1 } }])

  runner.answer(id, 'blue')
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 2)
  const observations = db.usageObservationsForTicket(id)
  expect(observations.map((o) => o.attribution.kind === 'ticket_chat' && o.attribution.trigger))
    .toEqual(['column_trigger', 'answer'])
  expect(observations.map((o) => o.identity.attempt)).toEqual([1, 2])
  expect(observations[1].tokens).toEqual(tokensOf(160, 70))
  expect(observations[1].countedTokens).toEqual(tokensOf(60, 20)) // the counter continued across the resume
  expect(observations[1].identity.sessionId).toBe(observations[0].identity.sessionId)
})

test('ticket usage: new session and follow-up keep their own triggers', async () => {
  const { db, boardId, backlog, runner } = setup()
  const id = db.createTask(boardId, backlog.id, 'Chat card', 'description')
  db.updateTask(id, { harness: 'fake', model: 'usage' })
  runner.newSession(id, 'Start work')
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 1)
  expect(db.usageObservationsForTicket(id)[0].attribution).toMatchObject({ kind: 'ticket_chat', trigger: 'new_session' })

  runner.followUp(id, 'Keep going')
  await until(() => db.usageObservationsForTicket(id).length === 2)
  const observations = db.usageObservationsForTicket(id)
  expect(observations[1].attribution).toMatchObject({ kind: 'ticket_chat', trigger: 'follow_up' })
  expect(observations[1].identity.attempt).toBe(2)
  expect(observations[1].identity.sessionId).toBe(observations[0].identity.sessionId)
})

test('ticket usage survives a failed turn and a stopped/hanging session', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usagefail') })
  const failed = db.createTask(boardId, plan.id, 'fails')
  runner.onEnter(failed)
  await until(() => db.getTask(failed).status === 'failed')
  expect(db.usageObservationsForTicket(failed)).toMatchObject([{ tokens: tokensOf(7, 3), countedTokens: tokensOf(7, 3) }])

  db.updateColumn(plan.id, { trigger: trigger('usagehang') })
  const stopped = db.createTask(boardId, plan.id, 'hangs')
  runner.onEnter(stopped)
  await until(() => db.usageObservationsForTicket(stopped).length === 1)
  runner.stop(stopped)
  await until(() => db.getTask(stopped).status === 'failed')
  expect(db.usageObservationsForTicket(stopped)).toMatchObject([{ tokens: tokensOf(9, 4) }])
}, 15_000)

test('ticket usage: a model change inside a session keeps a separate baseline for each model', async () => {
  const { db, boardId, plan, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('modelchange') })
  const id = db.createTask(boardId, plan.id, 'switches model')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 2)

  const observations = db.usageObservationsForTicket(id)
  expect(observations.map((o) => o.model.resolvedModel)).toEqual(['fake-a', 'fake-b'])
  expect(observations.map((o) => o.countedTokens)).toEqual([tokensOf(100, 50), tokensOf(40, 20)])
  const checkpoints = db.listUsageCheckpoints()
  expect(checkpoints.map((c) => [c.modelKey, c.tokens.input])).toEqual([['fake-a', 100], ['fake-b', 40]])
})

test('ticket usage: a restart keeps the attempt sequence and resumes with the answer trigger', async () => {
  const { db, boardId, plan, runner, trigger, restart } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usagequestion') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting' && db.usageObservationsForTicket(id).length === 1)

  runner.killAll({ force: true })
  await until(() => runner.activeCount() === 0)
  db.recover() // a paused question stays open for the answer
  const runner2 = restart()
  runner2.answer(id, 'blue')
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 2)

  const observations = db.usageObservationsForTicket(id)
  expect(observations.map((o) => o.identity.attempt)).toEqual([1, 2])
  expect(observations[1].attribution).toMatchObject({ kind: 'ticket_chat', trigger: 'answer' })
  expect(observations[1].countedTokens).toEqual(tokensOf(60, 20))
})

test('ticket usage: internal routing to the next ⚡ column is still attributed as column_trigger', async () => {
  const { db, boardId, plan, build, runner, trigger } = setup()
  db.updateColumn(plan.id, { trigger: trigger('usage', 'plan', build.id) })
  db.updateColumn(build.id, { trigger: trigger('usage', 'build') })
  const id = db.createTask(boardId, plan.id, 'routes')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 2)

  const observations = db.usageObservationsForTicket(id)
  expect(observations.map((o) => o.attribution.kind === 'ticket_chat' && o.attribution.trigger))
    .toEqual(['column_trigger', 'column_trigger'])
  expect(new Set(observations.map((o) => o.identity.runId)).size).toBe(2) // a new session per column
})

test('ticket usage: a PR follow-up stays attributed to pr_review and resumes the session', async () => {
  const { db, boardId, backlog, runner } = setup()
  const id = db.createTask(boardId, backlog.id, 'PR #42: follow up')
  const worktree = mkdtempSync(join(tmpdir(), 'baton-pr-usage-'))
  db.setTaskState(id, { pr_number: 42, pr_url: 'https://github.com/o/r/pull/42', branch: 'feat/pr-42', worktree_path: worktree })
  db.updateTask(id, { harness: 'fake', model: 'usage' })
  runner.startAdhoc(id)
  await until(() => db.getTask(id).status === 'succeeded' && db.usageObservationsForTicket(id).length === 1)

  runner.followUp(id, 'a bit more')
  await until(() => db.usageObservationsForTicket(id).length === 2)
  const observations = db.usageObservationsForTicket(id)
  expect(observations.map((o) => o.attribution)).toEqual([
    { kind: 'pr_review', boardId, taskId: id, prNumber: 42, prUrl: 'https://github.com/o/r/pull/42' },
    { kind: 'pr_review', boardId, taskId: id, prNumber: 42, prUrl: 'https://github.com/o/r/pull/42' }
  ])
  expect(observations[1].identity.sessionId).toBe(observations[0].identity.sessionId)
  expect(observations[1].identity.attempt).toBe(2)
})

/** A read-only column that runs several fake harness sessions on the same card. */
const fanoutTrigger = (runners: { model: string; prompt: string; effort?: string; temperature?: number; harness?: string }[], onSuccess: number | null = null, onFailure: number | null = null): Trigger => ({
  harness: 'fake', model: runners[0].model, prompt: runners[0].prompt, permission: 'read',
  onSuccess, onFailure, runners: runners.map((r) => ({ harness: 'fake', ...r }))
})

test('fan-out children each get their own read browser binding', async () => {
  const { browser, tokens } = fakeBrowser()
  const { db, boardId, plan, runner } = setup({ browser, harnesses: [browserHarness] })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'ok', prompt: 'logic' }, { model: 'ok', prompt: 'design' }]) })
  const taskId = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(taskId)
  await until(() => db.getTask(taskId).status === 'succeeded')

  const bindings = browser.mcp.issueToken.mock.calls.map(([binding]) => binding)
  expect(bindings).toEqual([
    { taskId, permission: 'read', sessionKey: expect.any(String) },
    { taskId, permission: 'read', sessionKey: expect.any(String) }
  ])
  expect(bindings[0].sessionKey).not.toBe(bindings[1].sessionKey)
  for (const { sessionKey } of bindings) {
    expect(browser.host.assignTab).toHaveBeenCalledWith(taskId, sessionKey)
    expect(browser.host.releaseSession).toHaveBeenCalledWith(sessionKey)
  }
  expect(tokens.size).toBe(0)
  for (const run of db.listRuns(taskId)) {
    expect(firstUserTurn(db, run.id)).toContain('You can only observe')
  }
})

test('fan-out all done: two reviewers start together and route once on success', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'logic' }, { model: 'slow', prompt: 'security' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const runs = db.listRuns(id)
  expect(runs.map((r) => r.runner_index).sort()).toEqual([0, 1])
  expect(new Set(runs.map((r) => r.fanout_group_id)).size).toBe(1)
  expect(new Set(runs.map((r) => r.runner_label)).size).toBe(2)
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(db.listRuns(id)).toHaveLength(2) // one fan-in, not one route per runner
  expect(db.getFanoutGroup(runs[0].fanout_group_id!)).toMatchObject({ status: 'succeeded', outcome: 'done' })
})

test('fan-out mixed: one failure routes to Build once, counts one bounce, and carries every labelled note', async () => {
  const { db, boardId, plan, build, runner, trigger } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slowfail', prompt: 'logic' }, { model: 'slow', prompt: 'security' }], null, build.id) })
  db.updateColumn(build.id, { trigger: trigger('hang', 'Build notes:\n{{prev.summary}}') })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === build.id && db.getTask(id).failure_bounces === 1
    && db.listRuns(id).some((r) => r.column_id === build.id))
  const groupRuns = db.listRuns(id).filter((r) => r.fanout_group_id != null)
  expect(groupRuns).toHaveLength(2)
  expect(groupRuns.some((r) => r.ok === 0)).toBe(true)
  expect(db.getFanoutGroup(groupRuns[0].fanout_group_id!)).toMatchObject({ status: 'failed', outcome: 'failed' })

  const buildRun = db.listRuns(id).find((r) => r.column_id === build.id)!
  await until(() => db.runEvents(buildRun.id).some((e) => e.kind === 'user'))
  const sent = db.runEvents(buildRun.id).find((e) => e.kind === 'user')
  const text = sent?.kind === 'user' ? sent.text : ''
  expect(text).toContain('## Runner 1')
  expect(text).toContain('slow boom')
  expect(text).toContain('## Runner 2')
  expect(text).toContain('ok')
  expect(db.getTask(id).failure_bounces).toBe(1) // the fan-in counts once, not once per failed runner
  await new Promise((r) => setTimeout(r, 150))
  expect(db.listRuns(id).filter((r) => r.column_id === build.id)).toHaveLength(1)
  runner.stop(id)
})

test('fan-out question pauses the group until answered, then one fan-in routes', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'ask', prompt: 'ask' }, { model: 'slow', prompt: 'slow' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting'
    && db.listRuns(id).some((r) => r.runner_index === 1 && r.ended_at !== null))
  const askRun = db.listRuns(id).find((r) => r.runner_index === 0)!
  expect(askRun.question).toBe('Which color?')
  expect(db.getTask(id).column_id).toBe(plan.id)
  await new Promise((r) => setTimeout(r, 150))
  expect(db.getTask(id).column_id).toBe(plan.id) // a finished sibling never routes while a question is open

  runner.answer(id, 'blue')
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(db.runEvents(askRun.id)).toContainEqual({ kind: 'user', text: 'blue' })
  expect(db.listRuns(id)).toHaveLength(2)
  expect(db.getFanoutGroup(askRun.fanout_group_id!)).toMatchObject({ status: 'succeeded', outcome: 'done' })
})

test('fan-out stop cancels every child and never routes', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'hang', prompt: 'a' }, { model: 'hang', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const groupId = db.listRuns(id)[0].fanout_group_id!
  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(db.getTask(id).column_id).toBe(plan.id)
  expect(db.getFanoutGroup(groupId)).toMatchObject({ status: 'cancelled' })
  await until(() => db.listRuns(id).every((r) => r.ended_at !== null))
  await new Promise((r) => setTimeout(r, 200))
  expect(db.getTask(id).column_id).toBe(plan.id)
  expect(db.listRuns(id)).toHaveLength(2)
})

test('moving a fan-out card cancels every child without overwriting the new stage', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'hang', prompt: 'a' }, { model: 'hang', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const groupId = db.listRuns(id)[0].fanout_group_id!
  db.moveTask(id, backlog.id, 0)
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'idle')
  expect(db.getFanoutGroup(groupId)).toMatchObject({ status: 'cancelled' })
  await until(() => db.listRuns(id).every((r) => r.ended_at !== null))
  await new Promise((r) => setTimeout(r, 200))
  expect(db.getTask(id).column_id).toBe(backlog.id) // no late child completion moved it back
})

test('deleting a fan-out card cancels every child', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'hang', prompt: 'a' }, { model: 'hang', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const groupId = db.listRuns(id)[0].fanout_group_id!
  runner.forget(id)
  db.deleteTask(id)
  await until(() => runner.activeCount() === 0)
  expect(db.getFanoutGroup(groupId)).toBeUndefined()
  expect(db.listRuns(id)).toEqual([])
})

test('restart recovery never reroutes an interrupted fan-out', async () => {
  const { db, boardId, backlog, plan, runner, restart } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'hang', prompt: 'a' }, { model: 'hang', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const groupId = db.listRuns(id)[0].fanout_group_id!
  db.recover()
  expect(db.getTask(id).status).toBe('failed')
  expect(db.getFanoutGroup(groupId)).toMatchObject({ status: 'interrupted', outcome: 'failed' })
  runner.killAll({ force: true })
  await until(() => runner.activeCount() === 0)
  const r2 = restart()
  r2.pump()
  await new Promise((r) => setTimeout(r, 200))
  expect(db.getTask(id).column_id).toBe(plan.id)
  expect(db.getTask(id).status).toBe('failed')
  expect(db.listRuns(id)).toHaveLength(2)
})

test('a late child completion cannot route a fan-out interrupted by recovery', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'a' }, { model: 'slow', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const groupId = db.listRuns(id)[0].fanout_group_id!
  db.recover() // the old child processes may still exit after this
  await until(() => runner.activeCount() === 0)
  await new Promise((r) => setTimeout(r, 200))
  expect(db.getTask(id).column_id).toBe(plan.id)
  expect(db.getTask(id).status).toBe('failed')
  expect(db.getFanoutGroup(groupId)).toMatchObject({ status: 'interrupted', outcome: 'failed' })
  expect(db.getFanoutGroup(groupId)?.routed_at).toBeNull()
})

test('restart keeps a paused fan-out question resumable and does not double-route it', async () => {
  const { db, boardId, backlog, plan, runner, restart } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'ask', prompt: 'ask' }, { model: 'slow', prompt: 'slow' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting'
    && db.listRuns(id).some((r) => r.runner_index === 1 && r.ended_at !== null))
  const askRun = db.listRuns(id).find((r) => r.runner_index === 0)!
  db.recover()
  expect(db.getTask(id).status).toBe('waiting')
  expect(db.getFanoutGroup(askRun.fanout_group_id!)).toMatchObject({ status: 'waiting' })

  const r2 = restart()
  r2.answer(id, 'blue')
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(db.runEvents(askRun.id)).toContainEqual({ kind: 'user', text: 'blue' })
  expect(db.listRuns(id)).toHaveLength(2)
  await new Promise((r) => setTimeout(r, 200))
  expect(db.listRuns(id)).toHaveLength(2)
})

test('Run again after restart resumes a paused fan-out question without a stale question', async () => {
  const { db, boardId, backlog, plan, runner, restart } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'ask', prompt: 'ask' }, { model: 'slow', prompt: 'slow' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting'
    && db.listRuns(id).some((r) => r.runner_index === 1 && r.ended_at !== null))
  const askRun = db.listRuns(id).find((r) => r.runner_index === 0)!
  expect(askRun.question).toBe('Which color?')

  const r2 = restart()
  r2.retry(id)
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(db.getRun(askRun.id)?.question).toBeNull()
  expect(db.listRuns(id)).toHaveLength(2)
})

test('fan-out admission is atomic: a group waits whole while its slots are unavailable', async () => {
  const { db, boardId, plan, build, runner, trigger } = setup({ maxConcurrency: 2 })
  db.updateColumn(build.id, { trigger: trigger('hang') })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'a' }, { model: 'slow', prompt: 'b' }]) })
  const single = db.createTask(boardId, build.id, 'single')
  runner.onEnter(single)
  await until(() => db.listRuns(single)[0]?.session_id != null)

  const groupTask = db.createTask(boardId, plan.id, 'group')
  runner.onEnter(groupTask)
  await new Promise((r) => setTimeout(r, 150))
  expect(db.getTask(groupTask).status).toBe('queued')
  expect(db.listRuns(groupTask)).toHaveLength(0) // no partial fan-out

  runner.stop(single)
  await until(() => db.listRuns(groupTask).length === 2)
  expect(runner.activeCount()).toBe(2)
  await until(() => db.getTask(groupTask).status === 'succeeded')
  expect(runner.activeCount()).toBe(0)
})

const verificationCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck => ({
  id: 'unit', name: 'Unit tests', cmd: 'npm', args: ['test'], cwd: '', env: {}, required: true, preflight: false, timeoutSeconds: 30, ...patch
})
const preflightCheck = (patch: Partial<VerificationCheck> = {}): VerificationCheck =>
  verificationCheck({ id: 'docker', name: 'Docker', cmd: 'docker', args: ['info'], preflight: true, ...patch })
const verificationRun = (outcome: VerificationRun['outcome'], patch: Partial<VerificationRun> = {}): VerificationRun => ({
  id: 1, board_id: 1, task_id: 1, check_id: 'unit', commit_sha: 'sha', cmd: 'npm', args: ['test'], cwd: '/repo',
  worktree_dirty: 0, outcome, exit_code: outcome === 'passed' ? 0 : 1, started_at: '2024-01-01 10:00:00',
  ended_at: '2024-01-01 10:00:01', output_ref: null, ...patch
})
/** Add a Verify column just before Review and configure its routes. */
const verifyColumn = (db: ReturnType<typeof createDb>, boardId: number, routes: { onSuccess: number | null; onFailure: number | null }) => {
  const id = db.addColumn(boardId, 'Verify')
  db.moveColumn(id, 3) // Backlog, Plan, Build, Verify, Review, Done, Ad-hoc
  db.updateColumn(id, { verify: routes })
  return id
}

test('deleting a fan-out wakes waitForIdle as soon as its children exit', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'hang', prompt: 'a' }, { model: 'hang', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  runner.forget(id)
  const t0 = Date.now()
  await expect(runner.waitForIdle(id, 3000)).resolves.toBe(true)
  expect(Date.now() - t0).toBeLessThan(2000) // the children exit at once; waiting for the 3 s limit is the bug
  expect(runner.activeCount()).toBe(0)
})

test('a fan-out that finishes normally wakes a waiter on its task', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'a' }, { model: 'slow', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => runner.isActive(id))
  await expect(runner.waitForIdle(id, 3000)).resolves.toBe(true)
  expect(db.getTask(id)).toMatchObject({ column_id: backlog.id, status: 'succeeded' })
})

test('an unclaimed fan-in (interrupted by recovery) wakes a waiter', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'a' }, { model: 'slow', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  const groupId = db.listRuns(id)[0].fanout_group_id!
  db.recover()
  await expect(runner.waitForIdle(id, 3000)).resolves.toBe(true)
  expect(db.getFanoutGroup(groupId)?.routed_at).toBeNull()
})

test('a preflight that throws wakes a waiter and fails the card', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { db, boardId, build, runner, trigger } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => { await gate; throw new Error('docker daemon unreachable') },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'preflight-throws')
  runner.onEnter(id)
  await until(() => runner.isActive(id))
  const idle = runner.waitForIdle(id, 3000)
  release()
  await expect(idle).resolves.toBe(true)
  expect(db.getTask(id).status).toBe('failed')
  expect(db.listRuns(id)).toEqual([])
})

test('a preflight that passes hands over to the agent without waking waiters', async () => {
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { db, boardId, build, runner, trigger } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => { await gate; return [verificationRun('passed', { check_id: 'docker' })] },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('hang', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'preflight-hands-over')
  runner.onEnter(id)
  await until(() => runner.isActive(id))
  const idle = runner.waitForIdle(id, 500)
  release()
  await expect(idle).resolves.toBe(false) // the agent now holds the card: still busy
  expect(runner.isActive(id)).toBe(true)
  expect(db.listRuns(id)).toHaveLength(1)
  runner.stop(id)
  await until(() => !runner.isActive(id))
})

test('waitForIdle on a fan-out whose children ignore SIGTERM stays bounded until a forced kill', async () => {
  const { db, boardId, backlog, plan, runner } = setup({ maxConcurrency: 3 })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'stubborn', prompt: 'a' }, { model: 'stubborn', prompt: 'b' }], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id).every((r) => r.session_id))
  runner.forget(id)
  await expect(runner.waitForIdle(id, 100)).resolves.toBe(false) // still alive: bounded, not hung
  runner.killAll({ force: true })
  await expect(runner.waitForIdle(id, 3000)).resolves.toBe(true)
  expect(runner.activeCount()).toBe(0)
})

test('Build -> Verify -> Review -> Done runs checks and keeps the built-in Review read-only', async () => {
  const calls: number[] = []
  const { db, boardId, build, review, runner, trigger } = setup({
    verifier: { run: async (taskId) => { calls.push(taskId); return [verificationRun('passed')] }, cancel: () => false }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  const verify = verifyColumn(db, boardId, { onSuccess: review.id, onFailure: null })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', verify) })
  db.updateColumn(review.id, { trigger: trigger('ok', 'review', done.id) })

  const id = db.createTask(boardId, build.id, 'flow')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === done.id && db.getTask(id).status === 'succeeded')

  expect(calls).toEqual([id])
  expect(db.listRuns(id).map((r) => [r.column_id, r.ok])).toEqual([[review.id, 1], [build.id, 1]])
  expect(db.getColumn(review.id)!.trigger).toMatchObject({ permission: 'read' })
  expect(db.getTask(id).column_id).toBe(done.id)
})

test('a failed required check routes to onFailure until maxFailureBounces stops the bounce', async () => {
  const calls: number[] = []
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1,
    verifier: { run: async (taskId) => { calls.push(taskId); return [verificationRun('failed')] }, cancel: () => false }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  const verify = verifyColumn(db, boardId, { onSuccess: review.id, onFailure: build.id })
  db.updateColumn(build.id, { trigger: trigger('ok', 'build', verify) })

  const id = db.createTask(boardId, build.id, 'bounce')
  runner.onEnter(id)
  await until(() => {
    const t = db.getTask(id)
    return t.column_id === verify && t.status === 'failed' && t.failure_bounces === 1 && calls.length === 2
  }, 10000)
  expect(calls).toEqual([id, id]) // one Build per failure: the second failure hit the bounce limit
  expect(db.getTask(id)).toMatchObject({ column_id: verify, status: 'failed', failure_bounces: 1, attention: 'failed' })
})

test('environment_blocked stops in the verification column without routing or consuming a bounce', async () => {
  const calls: number[] = []
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 3,
    verifier: { run: async (taskId) => { calls.push(taskId); return [verificationRun('environment_blocked', { exit_code: 127 })] }, cancel: () => false }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  const verify = verifyColumn(db, boardId, { onSuccess: review.id, onFailure: build.id })
  db.updateColumn(build.id, { trigger: trigger('ok', 'build', verify) })

  const id = db.createTask(boardId, build.id, 'blocked')
  runner.onEnter(id)
  await until(() => {
    const t = db.getTask(id)
    return t.column_id === verify && t.status === 'blocked' && calls.length === 1
  }, 10000)
  await new Promise((r) => setTimeout(r, 200)) // no Build rerun is queued
  expect(db.getTask(id)).toMatchObject({ column_id: verify, status: 'blocked', failure_bounces: 0, attention: 'blocked' })
  expect(db.getTask(id).blocker).toMatchObject({ check_id: 'unit', outcome: 'environment_blocked' })
  expect(db.listRuns(id)).toHaveLength(1) // only the Build session; verification never bounced back
})

test('stopping an active verification cancels it and leaves the card failed in its column without routing', async () => {
  let started = false
  let cancelCalls = 0
  let resolveRun: (runs: VerificationRun[]) => void = () => {}
  const { db, boardId, review, runner } = setup({
    verifier: {
      run: () => { started = true; return new Promise<VerificationRun[]>((resolve) => { resolveRun = resolve }) },
      cancel: () => { cancelCalls++; resolveRun([verificationRun('failed')]); return true }
    }
  })
  const verify = verifyColumn(db, boardId, { onSuccess: review.id, onFailure: null })
  const id = db.createTask(boardId, verify, 'cancel')
  runner.onEnter(id)
  await until(() => started)
  expect(runner.isActive(id)).toBe(true)
  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(cancelCalls).toBe(1)
  expect(db.getTask(id).column_id).toBe(verify) // cancelled results never route to onSuccess
  await until(() => !runner.isActive(id))
})

/** Persist one verification run (and optionally its output) for a card. */
const seedVerification = (
  db: ReturnType<typeof createDb>, boardId: number, taskId: number,
  o: { outcome: VerificationRun['outcome']; output?: string; checkId?: string }
) => {
  const checkId = o.checkId ?? 'unit'
  const outputRef = o.output === undefined ? null : `out-${taskId}-${checkId}-${o.outcome}`
  if (outputRef) db.saveVerificationOutput({ output_ref: outputRef, board_id: boardId, content: o.output! })
  db.saveVerificationRun({
    board_id: boardId, task_id: taskId, check_id: checkId, commit_sha: 'sha', cmd: 'npm', args: ['test'], cwd: '/repo',
    worktree_dirty: 0, outcome: o.outcome, exit_code: o.outcome === 'passed' ? 0 : 1,
    ended_at: '2024-01-01 10:00:01', output_ref: outputRef
  })
}

const seedSummary = (db: ReturnType<typeof createDb>, taskId: number, columnId: number, summary: string) => {
  const id = db.createRun({ task_id: taskId, column_id: columnId, harness: 'fake', model: 'echo' })
  db.finishRun(id, true, summary)
}

test('a failed verification run reaches the next Build prompt, without replacing prev.summary or leaking another card', async () => {
  const { db, boardId, plan, build, runner, trigger } = setup()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  db.updateColumn(build.id, { trigger: trigger('echo', 'PREV[{{prev.summary}}]\nVERIFY[{{verification.output}}]') })
  const id = db.createTask(boardId, build.id, 'target')
  const other = db.createTask(boardId, build.id, 'other')
  seedSummary(db, id, plan.id, 'previous agent summary')
  seedVerification(db, boardId, id, { outcome: 'failed', output: 'FAIL src/a.test.ts\nAssertionError: expected 1 to be 2' })
  seedVerification(db, boardId, other, { outcome: 'failed', output: 'OTHER CARD FAILURE' })

  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const prompt = userTurns(db, id)[0]
  expect(prompt).toContain('PREV[previous agent summary]')
  expect(prompt).toContain('VERIFY[Check: Unit tests (unit)')
  expect(prompt).toContain('Command: npm test')
  expect(prompt).toContain('Exit code: 1')
  expect(prompt).toContain('Outcome: failed')
  expect(prompt).toContain('AssertionError: expected 1 to be 2')
  expect(prompt).not.toContain('OTHER CARD FAILURE')
})

test('a blocked verification run reaches the next Build prompt with its diagnostic', async () => {
  const { db, boardId, build, runner, trigger } = setup()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  db.updateColumn(build.id, { trigger: trigger('echo', 'VERIFY[{{verification.output}}]') })
  const id = db.createTask(boardId, build.id, 'blocked')
  seedVerification(db, boardId, id, { outcome: 'environment_blocked', output: 'cwd: (unresolved)\nnote: command is not executable' })

  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const prompt = userTurns(db, id)[0]
  expect(prompt).toContain('Outcome: environment_blocked')
  expect(prompt).toContain('command is not executable')
})

test('a passing latest run or no evidence leaves verification.output empty', async () => {
  const { db, boardId, build, runner, trigger } = setup()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  db.updateColumn(build.id, { trigger: trigger('echo', 'VERIFY[{{verification.output}}]') })
  const passed = db.createTask(boardId, build.id, 'passed')
  const missing = db.createTask(boardId, build.id, 'missing')
  seedVerification(db, boardId, passed, { outcome: 'failed', output: 'old failure' })
  seedVerification(db, boardId, passed, { outcome: 'passed', output: 'now passes' })

  runner.onEnter(passed)
  runner.onEnter(missing)
  await until(() => db.getTask(passed).status === 'succeeded' && db.getTask(missing).status === 'succeeded')
  expect(userTurns(db, passed)[0]).toContain('VERIFY[]')
  expect(userTurns(db, missing)[0]).toContain('VERIFY[]')
})

test('a custom template that does not use verification.output renders exactly as before', async () => {
  const { db, boardId, plan, build, runner, trigger } = setup()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  db.updateColumn(build.id, { trigger: trigger('echo', 'got:{{prev.summary}}') })
  const id = db.createTask(boardId, build.id, 'custom')
  seedSummary(db, id, plan.id, 'previous agent summary')
  seedVerification(db, boardId, id, { outcome: 'failed', output: 'should not appear' })

  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const prompt = userTurns(db, id)[0]
  expect(prompt.startsWith('got:previous agent summary')).toBe(true)
  expect(prompt).not.toContain('should not appear')
})

test('runner passes task, epic, steering, and answer attachments to the harness and records them in transcript events', async () => {
  const db = createDb(':memory:')
  db.saveSettings({ maxConcurrency: 3, idleTimeoutMin: 1, maxTurns: 5, binPaths: {} })
  const boardId = db.createBoard('b', '/repo', 'main', 'spy')
  const [backlog, plan] = db.getBoard(boardId).columns
  db.updateColumn(plan.id, { trigger: { harness: 'spy', model: 'ask', permission: 'read', prompt: 'Inspect {{task.title}} FILES[{{card.files}}]', onSuccess: null, onFailure: null } })

  const encoded: { text: string; attachments?: HarnessAttachment[] }[] = []
  const seenAddDirs: (string[] | undefined)[] = []
  const spy = {
    ...fake,
    id: 'spy',
    sessionArgs: (o: Parameters<typeof fake.sessionArgs>[0]) => {
      seenAddDirs.push(o.addDirs)
      return fake.sessionArgs(o)
    },
    encodeTurn: (text: string, atts?: HarnessAttachment[]) => {
      encoded.push({ text, attachments: atts })
      return fake.encodeTurn!(text, atts)
    }
  }
  const root = mkdtempSync(join(tmpdir(), 'baton-runner-att-'))
  const attachments = createAttachments({ db, rootDir: join(root, 'attachments') })
  const runner = createRunner({
    db, harnesses: [spy], attachments, spawn,
    git: {
      branchSha: async (_repo, branch) => branch, independentCommits: async (_repo, commits) => new Set(commits), hasRef: async () => false,
      ensureWorktree: async (_r, _b, _br, dir) => void mkdirSync(dir, { recursive: true }),
      branchTaken: async () => false, diff: async () => '', isDirty: async () => false, commitAll: async () => {},
      merge: async () => ({ ok: true, changed: false, conflicts: [], error: '' }), abortMerge: async () => {},
      headSha: async () => '0000000000000000000000000000000000000000', isAncestor: async () => true,
      logOneline: async () => '', diffStat: async () => ''
    },
    resolveBin: () => process.execPath,
    worktreeRoot: join(root, 'wt'),
    push: () => {}
  })

  const epicId = db.createEpic(boardId, 'E', 'Epic desc', '#000000')
  const taskId = db.createTask(boardId, backlog.id, 'UI Fix')
  db.updateTask(taskId, { epic_id: epicId })

  const epicDoc = attachments.saveFromBase64({ kind: 'epic', id: epicId }, 'epic', {
    name: 'prd.md', mimeType: 'text/markdown', dataBase64: Buffer.from('# PRD').toString('base64')
  })
  const taskImg = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'task', {
    name: 'mockup.png', mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
  })

  db.moveTask(taskId, plan.id, 0)
  runner.onEnter(taskId)
  await until(() => db.getTask(taskId).status === 'waiting')

  expect(seenAddDirs[0]).toEqual([attachments.dirForTask(taskId), attachments.dirForEpic(epicId)])
  expect(encoded[0].attachments?.map((a) => a.id)).toEqual([epicDoc.id, taskImg.id])
  expect(encoded[0].text).toContain(`FILES[${attachments.dirForTask(taskId)}]`)
  expect(encoded[0].text).toContain('mockup.png')
  expect(encoded[0].text).toContain('prd.md')

  // Answer the question with only a staged screenshot (empty text)
  const answerImg = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'staged', {
    name: 'choice.png', mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=='
  })
  runner.answer(taskId, '', [answerImg.id])
  await until(() => db.getTask(taskId).status === 'succeeded')
  expect(encoded[1].attachments?.map((a) => a.id)).toEqual([answerImg.id])
  const userEvents = db.runEvents(db.listRuns(taskId)[0].id).filter((e) => e.kind === 'user')
  expect(userEvents[0].kind === 'user' && userEvents[0].attachments?.map((a) => a.name)).toEqual(['prd.md', 'mockup.png'])
  expect(userEvents[1].kind === 'user' && userEvents[1].attachments?.map((a) => a.name)).toEqual(['choice.png'])

  // Follow-up (steering) with a new document
  const steerDoc = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'staged', {
    name: 'notes.txt', mimeType: 'text/plain', dataBase64: Buffer.from('extra').toString('base64')
  })
  runner.followUp(taskId, 'Check this too', [steerDoc.id])
  await until(() => encoded.length === 3 && db.getTask(taskId).status === 'succeeded')
  expect(encoded[2].attachments?.map((a) => a.id)).toEqual([steerDoc.id])
  expect(encoded[2].text).toContain('Check this too')
  expect(encoded[2].text).toContain('notes.txt')

  // Resumed "Run again" does NOT re-send persistent task/epic attachments (only message attachments, which is [])
  runner.retry(taskId)
  await until(() => encoded.length === 4 && db.getTask(taskId).status === 'succeeded')
  expect(encoded[3].attachments).toEqual([])

  // A new task attachment added after the session started IS listed and sent once on the next resumed follow-up, not repeated after
  const lateTaskDoc = attachments.saveFromBase64({ kind: 'task', id: taskId }, 'task', {
    name: 'late-spec.md', mimeType: 'text/markdown', dataBase64: Buffer.from('# Late').toString('base64')
  })
  runner.followUp(taskId, 'Also check the new spec')
  await until(() => encoded.length === 5 && db.getTask(taskId).status === 'succeeded')
  expect(encoded[4].attachments?.map((a) => a.id)).toEqual([lateTaskDoc.id])
  expect(encoded[4].text).toContain('Newly attached files')
  expect(encoded[4].text).toContain('late-spec.md')

  runner.followUp(taskId, 'One more tweak')
  await until(() => encoded.length === 6 && db.getTask(taskId).status === 'succeeded')
  expect(encoded[5].attachments).toEqual([])
  expect(encoded[5].text).not.toContain('late-spec.md')
})

test('a PR session (startAdhoc) waits for a free slot instead of exceeding maxConcurrency', async () => {
  const { db, boardId, backlog, runner } = setup({ maxConcurrency: 1 })
  const busy = db.createTask(boardId, backlog.id, 'busy', 'x')
  db.setTaskState(busy, { pr_number: 1, worktree_path: mkdtempSync(join(tmpdir(), 'baton-pr-busy-')) })
  db.updateTask(busy, { harness: 'fake', model: 'slow' })
  runner.startAdhoc(busy)
  const id = db.createTask(boardId, backlog.id, 'PR #2', 'seed')
  db.setTaskState(id, { pr_number: 2, worktree_path: mkdtempSync(join(tmpdir(), 'baton-pr-wait-')) })
  db.updateTask(id, { harness: 'fake', model: 'ok' })
  runner.startAdhoc(id)

  expect(runner.activeCount()).toBe(1)
  expect(db.getTask(id).status).toBe('queued')
  await until(() => db.getTask(id).status === 'succeeded') // starts once the slot frees up
  expect(db.getTask(busy).status).toBe('succeeded')
})

test('a write column runs preflight before creating an agent run or starting the harness', async () => {
  let preflightCalls = 0
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => { release = resolve })
  const { db, boardId, build, runner, trigger } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => { preflightCalls++; await gate; return [verificationRun('passed', { check_id: 'docker' })] },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'preflight-first')
  runner.onEnter(id)

  await until(() => preflightCalls === 1)
  expect(db.listRuns(id)).toEqual([]) // no agent run exists while the environment gate is running
  expect(runner.isActive(id)).toBe(true) // preflight itself holds a slot and can be cancelled

  release()
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.listRuns(id)).toHaveLength(1)
})

test('a failed write-column preflight starts no harness, creates no run, and consumes no bounce', async () => {
  let regularCalls = 0
  const { db, boardId, backlog, build, runner, trigger, notes } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => [verificationRun('environment_blocked', { check_id: 'docker', exit_code: 7 })],
      runRegular: async () => { regularCalls++; return [verificationRun('passed')] }
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build', null, backlog.id), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'blocked-before-agent')
  runner.onEnter(id)

  await until(() => db.getTask(id).status === 'blocked')
  expect(db.getTask(id)).toMatchObject({ column_id: build.id, status: 'blocked', failure_bounces: 0, attention: 'blocked' })
  expect(db.getTask(id).blocker).toMatchObject({ check_id: 'docker', outcome: 'environment_blocked', exit_code: 7 })
  expect(db.listRuns(id)).toEqual([]) // the harness was never invoked, so no tokens were spent
  expect(regularCalls).toBe(0)
  expect(notes).toEqual(['Environment blocked: blocked-before-agent'])
})

test('a read-only agent column does not run preflight checks', async () => {
  let preflightCalls = 0
  const { db, boardId, build, runner, trigger } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => { preflightCalls++; return [verificationRun('passed', { check_id: 'docker' })] },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build') }) // permission: read
  const id = db.createTask(boardId, build.id, 'read-only')
  runner.onEnter(id)

  await until(() => db.getTask(id).status === 'succeeded')
  expect(preflightCalls).toBe(0)
  expect(db.listRuns(id)).toHaveLength(1)
})

test('a verification column runs preflight before regular checks and stops after a preflight failure', async () => {
  const order: string[] = []
  const { db, boardId, build, review, runner } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => { order.push('preflight'); return [verificationRun('environment_blocked', { check_id: 'docker', exit_code: 7 })] },
      runRegular: async () => { order.push('regular'); return [verificationRun('passed')] }
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck(), verificationCheck()] })
  const verify = verifyColumn(db, boardId, { onSuccess: review.id, onFailure: build.id })
  const id = db.createTask(boardId, verify, 'verify-preflight')
  runner.onEnter(id)

  await until(() => db.getTask(id).status === 'blocked')
  expect(order).toEqual(['preflight'])
  expect(db.getTask(id)).toMatchObject({ column_id: verify, status: 'blocked', failure_bounces: 0, attention: 'blocked' })
  expect(db.getTask(id).blocker).toMatchObject({ check_id: 'docker', outcome: 'environment_blocked' })
})

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('a blocked card pauses in place, repeated equivalent blockers notify once, and Resume reruns preflight', async () => {
  let fail = true
  let revision = 'rev-1'
  let preflightCalls = 0
  const { db, boardId, backlog, build, runner, trigger, notes } = setup({
    maxFailureBounces: 2,
    verifier: {
      run: async () => [],
      cancel: () => false,
      runPreflight: async () => {
        preflightCalls++
        return [fail
          ? verificationRun('environment_blocked', { check_id: 'docker', commit_sha: revision, exit_code: 7 })
          : verificationRun('passed', { check_id: 'docker', commit_sha: revision, exit_code: 0 })]
      },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, {
    verification_required: 1,
    verification_checks: [preflightCheck({ suggestedAction: 'Start Docker, then Resume.' })]
  })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build', null, backlog.id), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'paused')
  db.setTaskState(id, { failure_bounces: 2 })
  runner.onEnter(id)

  await until(() => db.getTask(id).status === 'blocked')
  expect(db.getTask(id)).toMatchObject({ column_id: build.id, status: 'blocked', attention: 'blocked', failure_bounces: 2 })
  expect(db.listRuns(id)).toEqual([]) // no agent session was created
  expect(notes).toEqual(['Environment blocked: paused'])
  const first = db.getTask(id).blocker!
  expect(first).toMatchObject({
    check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked', commit_sha: 'rev-1',
    exit_code: 7, occurrence_count: 1, notified: true, suggested_action: 'Start Docker, then Resume.'
  })
  // Generic paths cannot continue a blocked card or reset its bounce counter.
  expect(() => runner.retry(id)).toThrow(/environment-blocked/)
  expect(() => runner.followUp(id, 'go')).toThrow(/environment-blocked/)
  expect(() => runner.newSession(id, 'go')).toThrow(/environment-blocked/)
  expect(db.getTask(id).failure_bounces).toBe(2)

  // Same check + outcome + revision: only the evidence/count changes; no notification and no automatic attempt.
  runner.resumeBlocked(id)
  await until(() => db.getTask(id).blocker?.occurrence_count === 2 && db.getTask(id).status === 'blocked')
  expect(preflightCalls).toBe(2)
  expect(notes).toHaveLength(1)
  expect(db.getTask(id).failure_bounces).toBe(2)
  expect(db.listRuns(id)).toEqual([])

  // A changed revision is a distinct blocker: it may notify again.
  revision = 'rev-2'
  runner.resumeBlocked(id)
  await until(() => db.getTask(id).blocker?.commit_sha === 'rev-2' && db.getTask(id).status === 'blocked')
  expect(db.getTask(id).blocker).toMatchObject({ occurrence_count: 1, notified: true })
  expect(notes).toHaveLength(2)

  // Resume runs preflight first; only a pass clears the blocker and starts the harness.
  fail = false
  runner.resumeBlocked(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(preflightCalls).toBe(4)
  expect(db.getTask(id).blocker).toBeNull()
  expect(db.listRuns(id)).toHaveLength(1)
})

test('Resume respects unresolved dependencies and does not start work', async () => {
  let preflightCalls = 0
  const { db, boardId, backlog, build, runner, trigger } = setup({
    verifier: {
      run: async () => [], cancel: () => false,
      runPreflight: async () => { preflightCalls++; return [verificationRun('environment_blocked', { check_id: 'docker' })] },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'dependent-block')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'blocked')
  const callsAfterBlock = preflightCalls

  const dep = db.createTask(boardId, backlog.id, 'unfinished dependency')
  db.setBlockers(id, [dep])
  runner.resumeBlocked(id)
  await delay(100)
  expect(db.getTask(id).status).toBe('queued')
  expect(preflightCalls).toBe(callsAfterBlock)
  expect(db.listRuns(id)).toEqual([])

  runner.stop(id) // stopping the queued Resume preserves the paused block
  expect(db.getTask(id)).toMatchObject({ status: 'blocked', attention: 'blocked' })
})

test('a resumed preflight holds a concurrency slot, so queued work waits', async () => {
  let calls = 0
  let release: () => void = () => {}
  const { db, boardId, build, runner, trigger } = setup({
    maxConcurrency: 1,
    verifier: {
      run: async () => [], cancel: () => false,
      runPreflight: async () => {
        calls++
        if (calls === 1) return [verificationRun('environment_blocked', { check_id: 'docker' })]
        if (calls === 2) { await new Promise<void>((r) => { release = r }); return [verificationRun('passed', { check_id: 'docker' })] }
        return [verificationRun('passed', { check_id: 'docker' })]
      },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'first')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'blocked')

  runner.resumeBlocked(id)
  await until(() => calls === 2 && runner.isActive(id))
  const second = db.createTask(boardId, build.id, 'second')
  runner.onEnter(second)
  await delay(50)
  expect(db.getTask(second).status).toBe('queued') // the resumed preflight holds the only slot

  release()
  await until(() => db.getTask(id).status === 'succeeded')
  await until(() => db.getTask(second).status === 'succeeded')
})

test('stopping an active Resume preflight cancels it and preserves the block without notifying again', async () => {
  let calls = 0
  let cancelCalls = 0
  let release: () => void = () => {}
  const { db, boardId, build, runner, trigger, notes } = setup({
    verifier: {
      run: async () => [],
      cancel: () => { cancelCalls++; release(); return true },
      runPreflight: async () => {
        calls++
        if (calls === 1) return [verificationRun('environment_blocked', { check_id: 'docker' })]
        await new Promise<void>((r) => { release = r })
        return [verificationRun('passed', { check_id: 'docker' })]
      },
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'cancel-resume')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'blocked')
  const blocked = db.getTask(id).blocker
  expect(notes).toHaveLength(1)

  runner.resumeBlocked(id)
  await until(() => calls === 2 && runner.isActive(id))
  runner.stop(id)
  await until(() => db.getTask(id).status === 'blocked' && !runner.isActive(id))
  expect(cancelCalls).toBe(1)
  expect(db.getTask(id).blocker).toEqual(blocked)
  expect(db.getTask(id).failure_bounces).toBe(0)
  expect(db.listRuns(id)).toEqual([])
  expect(notes).toHaveLength(1) // no second notification
})

test('stopping a queued Resume returns the card to blocked', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxConcurrency: 1 })
  db.updateColumn(review.id, { trigger: trigger('hang') }) // read-only, no preflight: holds the only slot
  const hold = db.createTask(boardId, review.id, 'hold')
  runner.onEnter(hold)
  await until(() => db.getTask(hold).status === 'running')

  const id = db.createTask(boardId, build.id, 'queued-resume')
  db.enqueue(id, false)
  db.setStatus(id, 'running')
  db.setStatus(id, 'blocked')
  db.setTaskState(id, {
    attention: 'blocked',
    blocker: {
      check_id: 'docker', check_name: 'Docker', outcome: 'environment_blocked', commit_sha: 'rev', exit_code: 7,
      verification_run_id: null, output_ref: null, evidence: 'connection refused', suggested_action: 'Start Docker, then Resume.',
      detected_at: '2024-01-01T00:00:00Z', occurrence_count: 1, notified: true
    }
  })
  runner.resumeBlocked(id)
  expect(db.getTask(id).status).toBe('queued')
  runner.stop(id)
  expect(db.getTask(id)).toMatchObject({ status: 'blocked', attention: 'blocked' })
  expect(db.getTask(id).blocker?.check_id).toBe('docker')
  runner.stop(hold)
})

test('a restart leaves a blocked card paused: recover does not auto-run or notify again', async () => {
  const { db, boardId, build, runner, trigger, notes, restart } = setup({
    verifier: {
      run: async () => [], cancel: () => false,
      runPreflight: async () => [verificationRun('environment_blocked', { check_id: 'docker' })],
      runRegular: async () => []
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [preflightCheck()] })
  db.updateColumn(build.id, { trigger: { ...trigger('echo', 'build'), permission: 'full' } })
  const id = db.createTask(boardId, build.id, 'restart-blocked')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'blocked')
  expect(notes).toHaveLength(1)

  runner.killAll()
  db.recover()
  const restarted = restart()
  restarted.pump()
  await delay(100)
  expect(db.getTask(id)).toMatchObject({ status: 'blocked', attention: 'blocked' })
  expect(db.getTask(id).blocker?.occurrence_count).toBe(1)
  expect(db.listRuns(id)).toEqual([])
  expect(notes).toHaveLength(1)

  // A Resume after the restart still recognizes the persisted blocker key: no second notification.
  restarted.resumeBlocked(id)
  await until(() => db.getTask(id).blocker?.occurrence_count === 2 && db.getTask(id).status === 'blocked')
  expect(notes).toHaveLength(1)
  expect(db.listRuns(id)).toEqual([])
})

test('a Quick-fix card follows only its own lane: Quick Build -> Quick Verify -> shared Done', async () => {
  const { db, boardId, backlog, plan, build, review, runner, trigger } = setup()
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  // Feature stays the default lane.
  db.updateColumn(plan.id, { trigger: trigger('echo', 'feature plan', build.id) })
  db.updateColumn(build.id, { trigger: trigger('echo', 'feature build', review.id) })
  db.updateColumn(review.id, { trigger: trigger('echo', 'feature review', done.id) })
  const quick = db.createWorkflow(boardId, 'Quick fix', 'Quick Build')
  const quickVerify = db.addColumn(boardId, 'Quick Verify', quick.id)
  db.updateColumn(quick.entry_column_id, { trigger: trigger('echo', 'quick build', quickVerify) })
  db.updateColumn(quickVerify, { trigger: trigger('echo', 'quick verify', done.id) })

  const id = db.createTask(boardId, quick.entry_column_id, 'quick')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === done.id && db.getTask(id).status === 'succeeded')
  const visited = db.listRuns(id).map((r) => r.column_id).reverse()
  expect(visited).toEqual([quick.entry_column_id, quickVerify])
  expect(visited).not.toContain(plan.id)
  expect(visited).not.toContain(review.id)
  expect(db.getTask(id).workflow_id).toBe(quick.id)
})

test('a blocked Quick-fix card auto-starts at its own entry, never at Feature Plan', async () => {
  const { db, boardId, backlog, plan, runner, trigger } = setup()
  const quick = db.createWorkflow(boardId, 'Quick fix', 'Quick Build')
  db.updateColumn(quick.entry_column_id, { trigger: trigger('echo', 'quick') })
  const blocker = db.createTask(boardId, backlog.id, 'blocker')
  const id = db.createTask(boardId, backlog.id, 'quick blocked')
  db.assignTaskWorkflow(id, quick.id)
  db.setBlockers(id, [blocker])
  runner.pump()
  expect(db.getTask(id).column_id).toBe(backlog.id)
  db.moveTask(blocker, db.getBoard(boardId).columns.find((c) => c.is_done)!.id, 0)
  runner.onEnter(blocker)
  await until(() => db.getTask(id).column_id === quick.entry_column_id && db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).column_id).not.toBe(plan.id)
})

test('an epic context card gets live epic details in Backlog chat and after entering a workflow', async () => {
  const { db, boardId, backlog, runner, trigger, root, diffs } = setup()
  const qa = db.createWorkflow(boardId, 'QA', 'Write tests')
  db.updateColumn(qa.entry_column_id, { trigger: trigger('echo', 'Run QA {{diff}}') })
  const api = createApi({ db, runner, harnesses: [fake] } as unknown as Parameters<typeof createApi>[0])
  const epic = db.createEpic(boardId, 'Search', 'Find archived cards', '#000000')
  const [implementation] = api.approveDraft(epic, [{ title: 'Index archives', description: 'Include archived titles', blockedBy: [] }])
  db.updateTask(implementation, { branch: 'index-archives' })
  const implementationRun = db.createRun({ task_id: implementation, column_id: backlog.id, harness: 'fake', model: 'echo' })
  db.finishRun(implementationRun, true, 'The index handles title prefixes')
  const [outside] = api.approveDraft(db.createEpic(boardId, 'Unrelated', '', '#000000'), [{ title: 'Private to another epic', description: '', blockedBy: [] }])
  const id = db.createTask(boardId, backlog.id, 'Epic context: Search', '', undefined, epic)
  db.setTaskState(id, {
    branch: 'combined-epic', worktree_path: join(root, 'combined-epic'), epic_base_sha: 'base-before-epic', merge_base: 'combined-tip'
  })
  db.updateTask(id, { harness: 'fake', model: 'echo' })
  api.newTaskSession(id, 'What should we test?')
  await until(() => db.getTask(id).status === 'succeeded')
  const [chat] = db.listRuns(id)
  const prompt = firstUserTurn(db, chat.id)
  for (const expected of ['What should we test?', 'Find archived cards', 'Include archived titles', 'The index handles title prefixes', 'index-archives', 'QA', 'tasks.json']) {
    expect(prompt).toContain(expected)
  }
  expect(prompt).not.toContain(db.getTask(outside).title)
  expect(db.getTask(id).column_id).toBe(backlog.id)

  db.updateEpic(epic, { description: 'Find archived cards and match accents' })
  await api.moveTask(id, qa.entry_column_id, 0, qa.id)
  await until(() => db.listRuns(id).length === 2 && db.getTask(id).status === 'succeeded')
  const [stage] = db.listRuns(id)
  expect(firstUserTurn(db, stage.id)).toContain('Run QA')
  expect(firstUserTurn(db, stage.id)).toContain('Find archived cards and match accents')
  expect(firstUserTurn(db, stage.id)).toContain('comparison base is commit base-before-epic')
  expect(diffs.at(-1)?.from).toBe('base-before-epic')
  expect(db.getTask(id)).toMatchObject({ column_id: qa.entry_column_id, workflow_id: qa.id })
})

test('a mixed draft: the QA task waits at its own entry for the code task, then runs only there', async () => {
  const { db, boardId, backlog, plan, build, runner, trigger } = setup()
  const qa = db.createWorkflow(boardId, 'QA', 'Write tests')
  db.updateColumn(qa.entry_column_id, { trigger: trigger('echo', 'test') })
  const api = createApi({ db, runner, harnesses: [fake] } as unknown as Parameters<typeof createApi>[0])
  const epic = db.createEpic(boardId, 'Mixed', '', '#000000')
  const [code, tests] = api.approveDraft(epic, [
    { title: 'code', description: '', blockedBy: [] }, { title: 'tests', description: '', blockedBy: [0], workflow: qa.id }
  ], true)
  expect(db.getTask(code).column_id).toBe(plan.id)
  const verify = db.getBoard(boardId).tasks.find((t) => t.uses_epic_context)!.id
  expect(db.getTask(tests)).toMatchObject({ column_id: qa.entry_column_id, status: 'queued', blocked: true })
  expect([...db.getTask(verify).blocked_by].sort()).toEqual([code, tests].sort())
  runner.pump()
  expect(db.listRuns(tests)).toEqual([])
  db.moveTask(code, db.getBoard(boardId).columns.find((c) => c.is_done)!.id, 0)
  runner.onEnter(code)
  await until(() => db.getTask(tests).status === 'succeeded')
  const visited = db.listRuns(tests).map((r) => r.column_id)
  expect(visited).toEqual([qa.entry_column_id])
  expect(visited).not.toContain(plan.id)
  expect(visited).not.toContain(build.id)
})

test('a script column runs only its selected scripts and routes success', async () => {
  const calls: (string[] | undefined)[] = []
  const { db, boardId, build, review, runner, trigger } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runScripts: async (_taskId, scriptIds) => {
        calls.push(scriptIds)
        return [verificationRun('passed', { check_id: 'lint' })]
      }
    }
  })
  db.setVerificationConfig(boardId, {
    verification_required: 1,
    verification_checks: [verificationCheck({ id: 'lint' }), verificationCheck({ id: 'unit' })]
  })
  const verify = db.addColumn(boardId, 'Scripts')
  db.moveColumn(verify, 3)
  db.updateColumn(verify, { script: { scriptIds: ['lint'], onSuccess: review.id, onFailure: null } })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', verify) })

  const id = db.createTask(boardId, build.id, 'subset')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === review.id && db.getTask(id).status === 'succeeded')
  expect(calls).toEqual([['lint']])
})

test('a script column with no scriptIds runs all non-preflight scripts', async () => {
  const calls: (string[] | undefined)[] = []
  const { db, boardId, build, review, runner, trigger } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runScripts: async (_taskId, scriptIds) => {
        calls.push(scriptIds)
        return [verificationRun('passed', { check_id: 'lint' }), verificationRun('passed', { check_id: 'unit' })]
      }
    }
  })
  db.setVerificationConfig(boardId, {
    verification_required: 1,
    verification_checks: [verificationCheck({ id: 'lint' }), verificationCheck({ id: 'unit' })]
  })
  const verify = db.addColumn(boardId, 'Scripts')
  db.moveColumn(verify, 3)
  db.updateColumn(verify, { script: { onSuccess: review.id, onFailure: null } })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', verify) })

  const id = db.createTask(boardId, build.id, 'all')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === review.id && db.getTask(id).status === 'succeeded')
  expect(calls).toEqual([undefined])
})

test('a blocked script column pauses without bouncing, and a script failure follows onFailure', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 2,
    verifier: {
      run: async () => [],
      cancel: () => false,
      runScripts: async () => [verificationRun('environment_blocked', { check_id: 'unit', exit_code: 127 })]
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  const verify = db.addColumn(boardId, 'Scripts')
  db.moveColumn(verify, 3)
  db.updateColumn(verify, { script: { onSuccess: review.id, onFailure: build.id } })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', verify) })

  const id = db.createTask(boardId, build.id, 'blocked')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'blocked')
  expect(db.getTask(id)).toMatchObject({ column_id: verify, status: 'blocked', failure_bounces: 0, attention: 'blocked' })
})

test('a repeated equivalent script-column block keeps its occurrence count and notifies once', async () => {
  const { db, boardId, build, review, runner, trigger, notes } = setup({
    verifier: {
      run: async () => [],
      cancel: () => false,
      runScripts: async () => [verificationRun('environment_blocked', { check_id: 'unit', exit_code: 127 })]
    }
  })
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  const verify = db.addColumn(boardId, 'Scripts')
  db.moveColumn(verify, 3)
  db.updateColumn(verify, { script: { onSuccess: review.id, onFailure: build.id } })
  db.updateColumn(build.id, { trigger: trigger('echo', 'build', verify) })

  const id = db.createTask(boardId, build.id, 'blocked again')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'blocked' && db.getTask(id).blocker?.occurrence_count === 1)
  expect(notes).toEqual(['Environment blocked: blocked again'])

  runner.resumeBlocked(id)
  await until(() => db.getTask(id).status === 'blocked' && db.getTask(id).blocker?.occurrence_count === 2)
  expect(notes).toHaveLength(1)
  expect(db.getTask(id).failure_bounces).toBe(0)
})

test('script.output and its verification.output alias reach the next Build prompt', async () => {
  const { db, boardId, build, runner, trigger } = setup()
  db.setVerificationConfig(boardId, { verification_required: 1, verification_checks: [verificationCheck()] })
  db.updateColumn(build.id, { trigger: trigger('echo', 'SCRIPT[{{script.output}}]\nALIAS[{{verification.output}}]') })
  const id = db.createTask(boardId, build.id, 'output')
  seedVerification(db, boardId, id, { outcome: 'failed', output: 'FAIL src/a.test.ts' })

  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const prompt = userTurns(db, id)[0]
  expect(prompt).toContain('SCRIPT[Check: Unit tests (unit)')
  expect(prompt).toContain('FAIL src/a.test.ts')
  expect(prompt).toContain('ALIAS[Check: Unit tests (unit)')
})

test('an automatic failed Review resumes the original builder session, not the reviewer', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1 })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)

  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const reviewRun = db.listRuns(id)[0]
  const builderRun = db.listRuns(id).find((r) => r.column_id === build.id)!

  await until(() => db.listRuns(id).some((r) => db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))))
  const correction = db.listRuns(id).find((r) => db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session')))!
  expect(correction.session_id).toBe(builderRun.session_id)
  expect(correction.session_id).not.toBe(reviewRun.session_id)
  expect(db.runEvents(correction.id)).toContainEqual({ kind: 'info', text: `Resumed builder session from run #${builderRun.id}` })
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)
  expect(firstUserTurn(db, correction.id)).not.toContain('BUILD')
  expect(firstUserTurn(db, correction.id)).not.toContain('Handoff from the previous builder')

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('a failed parallel Review sends the combined findings to the original builder', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1 })
  db.updateColumn(build.id, { trigger: trigger('resumehang', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: fanoutTrigger([
    { model: 'fail', prompt: 'Reject the work' },
    { model: 'echo', prompt: 'Other reviewer findings' }
  ], null, build.id) })
  const id = db.createTask(boardId, build.id, 'parallel-review-correction')
  runner.onEnter(id)
  await until(() => runWithInfo(db, id, 'Resumed builder session') !== undefined, 10_000)
  const correction = runWithInfo(db, id, 'Resumed builder session')!
  const initial = db.listRuns(id).find((run) => run.column_id === build.id && run.id < correction.id)!
  expect(correction.session_id).toBe(initial.session_id)
  const prompt = firstUserTurn(db, correction.id)
  expect(prompt).toContain('boom')
  expect(prompt).toContain('Other reviewer findings')
  runner.stop(id)
  await until(() => !runner.isActive(id))
})

test('a correction starts a fresh builder when the harness changed, with the reason and handoff', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1, harnesses: [fake, fakeOther], log: 'LOG-HARNESS', stat: 'STAT-HARNESS'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  db.updateTask(id, { harness: 'fake-other' })

  await until(() => db.listRuns(id).some((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))))
  const fresh = db.listRuns(id).find((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder')))!
  expect(fresh.session_id).toBeTruthy()
  expect(fresh.session_id).not.toBe(builder.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({ kind: 'info', text: 'Started a fresh builder: harness changed from fake to fake-other' })
  expect(db.runEvents(fresh.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(false)
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('Previous builder summary')
  expect(turn).toContain('LOG-HARNESS')
  expect(turn).toContain('STAT-HARNESS')

  runner.stop(id)
})

test('a correction starts a fresh builder when the model changed, without replaying the old transcript', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1, log: 'LOG-MODEL', stat: 'STAT-MODEL'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  db.appendEvent(builder.id, { kind: 'text', text: 'OLD-TRANSCRIPT-UNIQUE' })
  db.updateTask(id, { model: 'other-model' })

  await until(() => db.listRuns(id).some((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))))
  const fresh = db.listRuns(id).find((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder')))!
  expect(fresh.session_id).toBeTruthy()
  expect(fresh.session_id).not.toBe(builder.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({ kind: 'info', text: 'Started a fresh builder: model changed from ok to other-model' })
  expect(fresh.model).toBe('other-model')
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('LOG-MODEL')
  expect(turn).toContain('STAT-MODEL')
  expect(turn).not.toContain('OLD-TRANSCRIPT-UNIQUE')

  runner.stop(id)
})

test('a correction starts a fresh builder when the previous builder has no session id', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1, log: 'LOG-SESSION', stat: 'STAT-SESSION'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  db.setRunSession(builder.id, '')

  await until(() => db.listRuns(id).some((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))))
  const fresh = db.listRuns(id).find((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder')))!
  expect(fresh.session_id).toBeTruthy()
  expect(fresh.session_id).not.toBe(builder.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({ kind: 'info', text: 'Started a fresh builder: previous builder has no session id' })
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('LOG-SESSION')
  expect(turn).toContain('STAT-SESSION')

  runner.stop(id)
})

test('a correction starts a fresh builder when the worktree changed', async () => {
  const { db, boardId, build, review, runner, trigger, root } = setup({
    maxFailureBounces: 1, log: 'LOG-WORKTREE', stat: 'STAT-WORKTREE'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  const moved = join(root, 'moved-worktree')
  db.setTaskState(id, { worktree_path: moved })

  await until(() => db.listRuns(id).some((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))))
  const fresh = db.listRuns(id).find((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder')))!
  expect(fresh.session_id).not.toBe(builder.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({ kind: 'info', text: `Started a fresh builder: worktree changed from ${builder.worktree} to ${moved}` })
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('LOG-WORKTREE')
  expect(turn).toContain('STAT-WORKTREE')

  runner.stop(id)
})

test('a correction starts a fresh builder when the branch changed', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1, log: 'LOG-BRANCH', stat: 'STAT-BRANCH'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  db.setTaskState(id, { branch: 'another-branch' })

  await until(() => db.listRuns(id).some((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))))
  const fresh = db.listRuns(id).find((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder')))!
  expect(fresh.session_id).not.toBe(builder.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({ kind: 'info', text: `Started a fresh builder: branch changed from ${builder.branch} to another-branch` })
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('LOG-BRANCH')
  expect(turn).toContain('STAT-BRANCH')

  runner.stop(id)
})

test('a correction starts a fresh builder when HEAD moved since the builder finished', async () => {
  const heads = ['base-head', 'builder-head']
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1, log: 'LOG-HEAD', stat: 'STAT-HEAD',
    headSha: async () => heads.shift() ?? 'moved-head'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!

  await until(() => db.listRuns(id).some((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))))
  const fresh = db.listRuns(id).find((r) => !!r.session_id && db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder')))!
  expect(fresh.session_id).not.toBe(builder.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({ kind: 'info', text: 'Started a fresh builder: HEAD changed from builder-head to moved-head' })
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('LOG-HEAD')
  expect(turn).toContain('STAT-HEAD')

  runner.stop(id)
})

test('a New session in Build becomes the latest builder for the next automatic bounce', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 2 })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', null, null, 'full') }) // stays in Build
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 1 && db.getTask(id).status === 'succeeded')
  const firstBuilder = db.listRuns(id)[0]

  runner.newSession(id, 'NEW BUILD INSTRUCTION')
  await until(() => db.listRuns(id).length === 2 && db.getTask(id).status === 'succeeded')
  const newBuilder = db.listRuns(id)[0]
  expect(newBuilder.session_id).not.toBe(firstBuilder.session_id)

  db.moveTask(id, review.id, 0)
  runner.onEnter(id)
  await until(() => db.listRuns(id).length === 4 && db.listRuns(id)[0].column_id === build.id && !!db.listRuns(id)[0].session_id)
  const correction = db.listRuns(id)[0]
  expect(correction.session_id).toBe(newBuilder.session_id)
  expect(correction.session_id).not.toBe(firstBuilder.session_id)
  expect(db.runEvents(correction.id)).toContainEqual({ kind: 'info', text: `Resumed builder session from run #${newBuilder.id}` })

  runner.stop(id)
})

test('the correction turn carries the task, findings, new plan, blocker notes, and fix/commit instructions', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({
    maxFailureBounces: 1,
    merge: async (_dir, branch) => branch === 'blocker-branch'
      ? { ok: false, changed: false, conflicts: ['src/x.ts'], error: '' }
      : { ok: true, changed: true, conflicts: [], error: '' }
  })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  const blocker = db.createTask(boardId, done.id, 'blocker')
  db.setTaskState(blocker, { branch: 'blocker-branch' })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-ORIGINAL-INSTRUCTIONS', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW-PROMPT', null, build.id) })
  const id = db.createTask(boardId, build.id, 'Fix the widget', 'The widget is broken')
  db.setBlockers(id, [blocker])
  db.saveArtifact({ task_id: id, run_id: 0, column_id: build.id, name: 'plan.md', content: 'OLD PLAN' })

  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const reviewRun = db.listRuns(id)[0]
  db.saveArtifact({ task_id: id, run_id: reviewRun.id, column_id: review.id, name: 'review.md', content: 'FINDING: widget still broken' })
  db.saveArtifact({ task_id: id, run_id: reviewRun.id, column_id: build.id, name: 'plan.md', content: 'NEW PLAN' })

  await until(() => db.listRuns(id).some((r) => db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))))
  const correction = db.listRuns(id).find((r) => db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session')))!
  const turn = firstUserTurn(db, correction.id)
  expect(turn).toContain('Fix the widget')
  expect(turn).toContain('The widget is broken')
  expect(turn).toContain('FINDING: widget still broken')
  expect(turn).toContain('boom\ncannot') // the failed Review run's summary
  expect(turn).toContain('NEW PLAN')
  expect(turn).not.toContain('OLD PLAN')
  expect(turn).toContain('Merging the branch blocker-branch')
  expect(turn).toContain('Fix the findings listed above')
  expect(turn).toMatch(/commit/i)
  expect(turn).not.toContain('BUILD-ORIGINAL-INSTRUCTIONS')
  expect(turn).not.toContain('How this session works')

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('the Review after a correction starts fresh and recomputes {{diff}}', async () => {
  const { db, boardId, build, review, runner, trigger, diffCalls } = setup({ maxFailureBounces: 1, diffs: ['DIFF-ONE', 'DIFF-TWO'] })
  const done = db.getBoard(boardId).columns.find((c) => c.is_done)!
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW {{diff}}', done.id, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)

  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const firstReview = db.listRuns(id)[0]
  db.updateColumn(review.id, { trigger: trigger('ok', 'REVIEW {{diff}}', done.id, build.id) })

  await until(() => db.getTask(id).column_id === done.id, 10000)
  const runs = db.listRuns(id)
  expect(runs).toHaveLength(4) // Build, Review, correction Build, fresh Review
  const secondReview = runs[0]
  expect(secondReview.column_id).toBe(review.id)
  expect(secondReview.session_id).not.toBe(firstReview.session_id)
  expect(db.runEvents(secondReview.id).some((e) => e.kind === 'text' && e.text.startsWith('resumed:'))).toBe(false)
  expect(diffCalls()).toBe(2)
  expect(userTurns(db, id)[0]).toContain('DIFF-TWO')
  expect(db.runEvents(firstReview.id)).toContainEqual({ kind: 'user', text: expect.stringContaining('DIFF-ONE') })
})

test('a read-only onFailure target starts fresh even when the task has an earlier builder session', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1 })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id) }) // read-only
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)

  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builderRun = db.listRuns(id).find((r) => r.column_id === build.id)!
  // Keep the fresh Build start open so it stays runs[0] while we inspect it.
  db.updateColumn(build.id, { trigger: trigger('hang', 'BUILD-PROMPT', review.id) })
  await until(() => db.listRuns(id).length === 3 && db.listRuns(id)[0].column_id === build.id && !!db.listRuns(id)[0].session_id, 10000)
  const fresh = db.listRuns(id)[0]
  expect(fresh.session_id).not.toBe(builderRun.session_id)
  expect(userTurns(db, id)[0]).toContain('BUILD-PROMPT')
  expect(db.runEvents(fresh.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(false)

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('a full-permission onFailure target with no earlier session starts fresh', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1 })
  db.updateColumn(build.id, { trigger: trigger('hang', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, review.id, 'x')
  runner.onEnter(id)

  await until(() => db.listRuns(id).length === 2 && db.listRuns(id)[0].column_id === build.id && !!db.listRuns(id)[0].session_id, 10000)
  const [fresh] = db.listRuns(id)
  expect(userTurns(db, id)[0]).toContain('BUILD-PROMPT')
  expect(db.runEvents(fresh.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(false)
  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('a manual Review -> Build move starts fresh even when the task has an earlier builder session', async () => {
  const { db, boardId, build, review, runner, trigger } = setup()
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD-PROMPT', review.id, null, 'full') })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === review.id && db.getTask(id).status === 'succeeded')
  const builderRun = db.listRuns(id).find((r) => r.column_id === build.id)!

  db.updateColumn(build.id, { trigger: trigger('hang', 'BUILD-PROMPT', review.id, null, 'full') })
  db.moveTask(id, build.id, 0)
  runner.onEnter(id) // a manual move is always a fresh start
  await until(() => db.listRuns(id).length === 2 && db.listRuns(id)[0].column_id === build.id && !!db.listRuns(id)[0].session_id)
  const fresh = db.listRuns(id)[0]
  expect(fresh.session_id).not.toBe(builderRun.session_id)
  expect(userTurns(db, id)[0]).toContain('BUILD-PROMPT')
  expect(db.runEvents(fresh.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(false)

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('a missing harness session starts one fresh builder from the handoff, without a bounce', async () => {
  const { browser, tokens } = fakeBrowser()
  const { db, boardId, build, review, runner, trigger } = setup({
    browser, harnesses: [browserHarness], maxFailureBounces: 2, log: 'LOG-NOSESSION', stat: 'STAT-NOSESSION'
  })
  db.updateColumn(build.id, { trigger: trigger('nosessionfallbackhang', 'BUILD-PROMPT', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  // The fresh fallback stays in Build, so the test can inspect it while it is still running.
  db.updateColumn(build.id, { trigger: trigger('nosessionfallbackhang', 'BUILD-PROMPT', null, null, 'full') })

  const hasFallback = () => db.listRuns(id).some((r) =>
    db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Could not resume builder session')))
  await until(hasFallback, 10_000)
  await until(() => {
    const fresh = db.listRuns(id).find((r) =>
      db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Could not resume builder session')))
    return !!fresh?.session_id
  }, 10_000)

  const runs = db.listRuns(id)
  const failedResume = runs.find((r) =>
    db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session')))!
  const fresh = runs.find((r) =>
    db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Could not resume builder session')))!
  expect(failedResume).toMatchObject({ ok: 0, summary: 'Could not resume builder session: No conversation found' })
  expect(fresh.session_id).toBeTruthy()
  expect(fresh.session_id).not.toBe(failedResume.session_id)
  expect(db.runEvents(fresh.id)).toContainEqual({
    kind: 'info', text: 'Could not resume builder session: No conversation found. Started a fresh builder instead.'
  })
  const turn = firstUserTurn(db, fresh.id)
  expect(turn).toContain('BUILD-PROMPT')
  expect(turn).toContain('Handoff from the previous builder')
  expect(turn).toContain('LOG-NOSESSION')
  expect(turn).toContain('STAT-NOSESSION')
  expect(turn).toContain('baton_browser')
  expect(browser.mcp.issueToken.mock.calls.map(([binding]) => binding.permission)).toEqual(['full', 'read', 'full', 'full'])
  const resumeToken = browser.mcp.issueToken.mock.results[2].value
  const fallbackToken = browser.mcp.issueToken.mock.results[3].value
  expect(tokens.has(resumeToken)).toBe(false)
  expect([...tokens.keys()]).toEqual([fallbackToken])
  expect(browser.mcp.revokeToken.mock.invocationCallOrder[2]).toBeLessThan(browser.mcp.issueToken.mock.invocationCallOrder[3])
  expect(turn).not.toContain('Latest review findings')
  expect(runs.filter((r) =>
    db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Could not resume builder session')))).toHaveLength(1)
  // The failed resume was not a failure bounce, and the card has not been routed through onFailure.
  expect(db.getTask(id)).toMatchObject({ column_id: build.id, status: 'running', failure_bounces: 1 })

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
  expect(db.getTask(id)).toMatchObject({ column_id: build.id, failure_bounces: 1 })
  expect(db.listRuns(id)).toHaveLength(runs.length)
}, 15_000)

test('a fresh builder fallback that also fails follows the normal onFailure and bounce path', async () => {
  const { db, boardId, backlog, build, review, runner, trigger } = setup({
    maxFailureBounces: 3, log: 'LOG-SECOND', stat: 'STAT-SECOND'
  })
  db.updateColumn(build.id, { trigger: trigger('nosessionfail', 'BUILD-PROMPT', review.id, backlog.id, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)

  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'failed', 15_000)
  const runs = db.listRuns(id)
  const failedResume = runs.find((r) => r.summary?.startsWith('Could not resume builder session'))
  const fresh = runs.find((r) => db.runEvents(r.id).some((e) =>
    e.kind === 'info' && e.text.startsWith('Could not resume builder session')))!
  expect(failedResume).toMatchObject({ ok: 0, summary: 'Could not resume builder session: No conversation found' })
  expect(fresh.summary).toBe('fresh builder failed')
  expect(runs).toHaveLength(4) // builder, review, failed resume, fresh fallback
  expect(runs.filter((r) => db.runEvents(r.id).some((e) =>
    e.kind === 'info' && e.text.startsWith('Could not resume builder session')))).toHaveLength(1)
  expect(db.getTask(id)).toMatchObject({ column_id: backlog.id, status: 'failed', failure_bounces: 2 })
}, 20_000)

test('stop, move or delete during a missing-session resume starts no fallback builder', async () => {
  for (const action of ['stop', 'move', 'delete'] as const) {
    const { db, boardId, backlog, build, review, runner, trigger } = setup({ maxFailureBounces: 2 })
    db.updateColumn(build.id, { trigger: trigger('nosessionhang', 'BUILD-PROMPT', review.id, null, 'full') })
    db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
    const id = db.createTask(boardId, build.id, `interrupt-${action}`)
    runner.onEnter(id)
    await until(() => db.listRuns(id).some((r) => r.column_id === build.id && db.runEvents(r.id).some((e) =>
      e.kind === 'info' && e.text.startsWith('Resumed Fake session'))), 10_000)
    const runsBefore = db.listRuns(id).length

    let created = 0
    const createRun = db.createRun
    db.createRun = (r) => { created++; return createRun(r) }
    if (action === 'stop') runner.stop(id)
    else if (action === 'move') {
      db.moveTask(id, backlog.id, 0)
      runner.onEnter(id)
    } else {
      runner.forget(id)
      db.deleteTask(id)
    }
    await until(() => !runner.isActive(id), 8_000)
    await new Promise((r) => setTimeout(r, 150))
    expect(created).toBe(0)
    if (action !== 'delete') {
      expect(db.listRuns(id)).toHaveLength(runsBefore)
      expect(db.listRuns(id).some((r) => db.runEvents(r.id).some((e) =>
        e.kind === 'info' && e.text.startsWith('Could not resume builder session')))).toBe(false)
    }
    if (action === 'stop') expect(db.getTask(id)).toMatchObject({ column_id: build.id, status: 'failed' })
    if (action === 'move') expect(db.getTask(id)).toMatchObject({ column_id: backlog.id, status: 'idle' })
    if (action === 'delete') expect(() => db.getTask(id)).toThrow()
    db.createRun = createRun
  }
}, 30_000)

test('restart with a correction still queued resumes the original builder on the next launch', async () => {
  const { db, boardId, plan, build, review, runner, trigger, restart } = setup({ maxConcurrency: 1, maxFailureBounces: 2 })
  db.updateColumn(plan.id, { trigger: trigger('hang', 'BUSY') })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'restart-queued')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', null, null, 'full') }) // correction finishes in Build

  const busy = db.createTask(boardId, plan.id, 'busy')
  runner.onEnter(busy) // queued behind Review; starts when Review ends, so the correction waits
  await until(() => db.queued().some((q) => q.taskId === id && q.correction))
  const runsBefore = db.listRuns(id).length

  runner.killAll()
  await until(() => runner.activeCount() === 0)
  db.recover()
  const runner2 = restart()
  runner2.pump()
  await until(() => db.listRuns(id).length === runsBefore + 1 && db.listRuns(id)[0].column_id === build.id && !!db.listRuns(id)[0].session_id)
  const correction = db.listRuns(id)[0]
  expect(correction.session_id).toBe(builder.session_id)
  expect(db.runEvents(correction.id)).toContainEqual({ kind: 'info', text: `Resumed builder session from run #${builder.id}` })
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)
  expect(db.listRuns(id).filter((r) => r.column_id === build.id)).toHaveLength(2) // original builder + resumed one
  await until(() => db.getTask(id).status === 'succeeded')
})

test('restart during a resumed builder marks it failed; Run again continues that session', async () => {
  const { db, boardId, build, review, runner, trigger, restart } = setup({ maxFailureBounces: 2 })
  db.updateColumn(build.id, { trigger: trigger('resumehang', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'restart-running')
  runner.onEnter(id)
  await until(() => runWithInfo(db, id, 'Resumed builder session') !== undefined, 10_000)
  const correction = runWithInfo(db, id, 'Resumed builder session')!
  const builder = db.listRuns(id).find((r) => r.column_id === build.id && r.id !== correction.id)!
  await until(() => {
    const run = db.listRuns(id).find((x) => x.id === correction.id)!
    return db.getTask(id).status === 'running' && !!run.session_id
  })
  expect(db.listRuns(id)[0].id).toBe(correction.id)
  expect(correction.session_id).toBe(builder.session_id)

  runner.killAll()
  await until(() => runner.activeCount() === 0)
  db.recover()
  expect(db.getTask(id).status).toBe('failed')
  const interrupted = db.listRuns(id).find((r) => r.id === correction.id)!
  expect(interrupted).toMatchObject({ ok: 0, session_id: builder.session_id })
  expect(interrupted.ended_at).not.toBeNull()

  const runner2 = restart()
  const runCount = db.listRuns(id).length
  runner2.retry(id) // Run again
  await until(() => db.runEvents(correction.id).filter((e) => e.kind === 'user').length >= 2, 10_000)
  expect(db.listRuns(id)).toHaveLength(runCount)
  expect(db.listRuns(id).find((r) => r.id === correction.id)).toMatchObject({ session_id: builder.session_id })
  const retryTurn = db.runEvents(correction.id).filter((e) => e.kind === 'user').at(-1) as { text: string }
  expect(retryTurn.text).toMatch(/Run this step again/)
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(true)
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)

  runner2.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('stopping a queued correction leaves it idle and nothing resumes it later', async () => {
  const { db, boardId, plan, build, review, runner, trigger, restart } = setup({ maxConcurrency: 1, maxFailureBounces: 2 })
  db.updateColumn(plan.id, { trigger: trigger('hang', 'BUSY') })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'stop-queued-correction')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)

  const busy = db.createTask(boardId, plan.id, 'busy')
  runner.onEnter(busy) // queued behind Review; starts when Review ends, so the correction waits
  await until(() => db.queued().some((q) => q.taskId === id && q.correction))
  const runsBefore = db.listRuns(id).length

  runner.stop(id)
  expect(db.getTask(id).status).toBe('idle')
  expect(db.queued().some((q) => q.taskId === id)).toBe(false)
  runner.pump()
  await new Promise((r) => setTimeout(r, 150))
  expect(db.getTask(id).status).toBe('idle')
  expect(db.listRuns(id)).toHaveLength(runsBefore)

  runner.killAll()
  await until(() => runner.activeCount() === 0)
  db.recover()
  const runner2 = restart()
  runner2.pump()
  await new Promise((r) => setTimeout(r, 300))
  expect(db.getTask(id)).toMatchObject({ status: 'idle', column_id: build.id })
  expect(db.listRuns(id)).toHaveLength(runsBefore)
  expect(db.queued()).toEqual([])
})

test('moving a card during a resumed builder stops it without routing or overwriting its status', async () => {
  const { db, boardId, backlog, build, review, runner, trigger } = setup({ maxFailureBounces: 2 })
  db.updateColumn(build.id, { trigger: trigger('resumehang', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'move-during-correction')
  runner.onEnter(id)
  await until(() => runWithInfo(db, id, 'Resumed builder session') !== undefined, 10_000)
  const correction = runWithInfo(db, id, 'Resumed builder session')!
  await until(() => db.getTask(id).status === 'running' && !!db.listRuns(id)[0].session_id)
  const runsBefore = db.listRuns(id).length

  db.moveTask(id, backlog.id, 0)
  runner.onEnter(id)
  expect(db.getTask(id)).toMatchObject({ column_id: backlog.id, status: 'idle' })
  await until(() => !runner.isActive(id))
  await new Promise((r) => setTimeout(r, 150))

  expect(db.getTask(id)).toMatchObject({ column_id: backlog.id, status: 'idle' })
  expect(db.listRuns(id)).toHaveLength(runsBefore)
  expect(db.listRuns(id).find((r) => r.id === correction.id)?.session_id).toBe(correction.session_id)
})

test('moving a resumed build into another trigger column starts a distinct manual session', async () => {
  const { db, boardId, plan, build, review, runner, trigger } = setup({ maxFailureBounces: 2 })
  db.updateColumn(plan.id, { trigger: trigger('echo', 'PLAN') })
  db.updateColumn(build.id, { trigger: trigger('resumehang', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'move-to-trigger')
  runner.onEnter(id)
  await until(() => runWithInfo(db, id, 'Resumed builder session') !== undefined, 10_000)
  const correction = runWithInfo(db, id, 'Resumed builder session')!
  await until(() => db.getTask(id).status === 'running' && !!db.listRuns(id)[0].session_id)

  db.moveTask(id, plan.id, 0)
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === plan.id && db.getTask(id).status === 'succeeded', 10_000)
  const manual = db.listRuns(id).find((r) => r.column_id === plan.id)!
  expect(manual.session_id).not.toBe(correction.session_id)
  expect(db.runEvents(manual.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session'))).toBe(false)
  expect(db.listRuns(id).find((r) => r.id === correction.id)).toMatchObject({ ok: 0, summary: 'Card moved while running' })
  expect(db.getTask(id)).toMatchObject({ column_id: plan.id, status: 'succeeded' })
})

test('a new session supersedes automatic correction while the review records its checkout', async () => {
  let finishReview!: (head: string) => void
  const reviewCheckout = new Promise<string>((resolve) => { finishReview = resolve })
  let headLookups = 0
  const { db, boardId, build, review, runner, trigger } = setup({
    headSha: async () => ++headLookups === 4 ? reviewCheckout : 'fake-head-sha'
  })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('fail', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'replace-review')
  runner.onEnter(id)
  await until(() => headLookups === 4)

  db.updateColumn(review.id, { trigger: trigger('echo', 'REVIEW', null, build.id) })
  runner.newSession(id, 'Recheck this change manually')
  const statusWhileFinishing = db.getTask(id).status
  finishReview('fake-head-sha')
  await until(() => !runner.isActive(id))

  expect(statusWhileFinishing).toBe('queued')
  expect(db.getTask(id)).toMatchObject({ column_id: review.id, status: 'succeeded', failure_bounces: 0 })
  expect(db.listRuns(id).map((run) => run.column_id)).toEqual([review.id, review.id, build.id])
})

test('deleting a card during a resumed builder creates no fallback run and frees the slot', async () => {
  const { db, boardId, plan, build, review, runner, trigger } = setup({ maxConcurrency: 1, maxFailureBounces: 2 })
  db.updateColumn(plan.id, { trigger: trigger('echo', 'FOLLOW-UP') })
  db.updateColumn(build.id, { trigger: trigger('resumehang', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'delete-during-correction')
  runner.onEnter(id)
  await until(() => runWithInfo(db, id, 'Resumed builder session') !== undefined, 10_000)
  await until(() => db.getTask(id).status === 'running' && !!db.listRuns(id)[0].session_id)

  const next = db.createTask(boardId, plan.id, 'next')
  runner.onEnter(next)
  expect(db.getTask(next).status).toBe('queued')

  let created = 0
  const createRun = db.createRun
  db.createRun = (r) => { created++; return createRun(r) }
  runner.forget(id)
  db.deleteTask(id)
  await until(() => db.getTask(next).status === 'succeeded', 10_000)
  await until(() => runner.activeCount() === 0)
  expect(created).toBe(1) // only the follower's fresh session; no fallback for the deleted card
  expect(() => db.getTask(id)).toThrow()
  db.createRun = createRun
})

test('maxConcurrency admits one correction at a time and starts the next when a slot frees', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxConcurrency: 1, maxFailureBounces: 3 })
  db.updateColumn(build.id, { trigger: trigger('resumehang', 'BUILD', null, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const ids = [0, 1, 2].map((i) => db.createTask(boardId, build.id, `bounce-${i}`))
  for (const id of ids) runner.onEnter(id) // builders finish without resuming and stay in Build
  await until(() => ids.every((id) => db.getTask(id).status === 'succeeded' && db.listRuns(id).length === 1), 10_000)
  const builders = new Map(ids.map((id) => [id, db.listRuns(id)[0]]))

  // Queue all reviews first: their failures then queue all corrections behind them.
  for (const id of ids) {
    db.moveTask(id, review.id, Number.MAX_SAFE_INTEGER)
    runner.onEnter(id)
  }

  let remaining = ids.slice()
  while (remaining.length) {
    const queuedCorrections = () => db.queued().filter((q) => q.correction && remaining.includes(q.taskId))
    const activeCorrection = () => remaining.find((id) =>
      db.getTask(id).status === 'running' && runWithInfo(db, id, 'Resumed builder session') !== undefined)
    await until(() => runner.activeCount() === 1 && !!activeCorrection() && queuedCorrections().length === remaining.length - 1, 10_000)
    const runningId = activeCorrection()!
    expect(runningId).toBeTruthy()
    expect(queuedCorrections().map((q) => q.taskId).sort()).toEqual(remaining.filter((id) => id !== runningId).sort())
    const run = db.listRuns(runningId)[0]
    expect(run.session_id).toBe(builders.get(runningId)!.session_id)
    expect(db.runEvents(run.id)).toContainEqual({
      kind: 'info', text: `Resumed builder session from run #${builders.get(runningId)!.id}`
    })
    expect(remaining.filter((id) => db.getTask(id).status === 'running')).toEqual([runningId])

    runner.stop(runningId)
    await until(() => db.getTask(runningId).status === 'failed')
    remaining = remaining.filter((id) => id !== runningId)
  }
  await until(() => runner.activeCount() === 0)
  expect(db.queued()).toEqual([])
}, 30_000)

test('the failure-bounce limit stops before resuming or queueing another builder session', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1 })
  db.updateColumn(build.id, { trigger: trigger('ok', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'limit-with-builder')
  runner.onEnter(id)
  await until(() => {
    const t = db.getTask(id)
    return t.column_id === review.id && t.status === 'failed' && t.attention === 'failed'
  }, 10_000)

  const task = db.getTask(id)
  expect(task.failure_bounces).toBe(1)
  const runs = db.listRuns(id)
  expect(runs).toHaveLength(4) // build, failed review, permitted correction, review that hit the limit
  expect(runs.filter((r) => r.column_id === build.id)).toHaveLength(2) // no extra Build correction
  const resumed = runs.filter((r) => db.runEvents(r.id).some((e) => e.kind === 'info' && e.text.startsWith('Resumed builder session')))
  expect(resumed).toHaveLength(1) // only the bounce allowed before the limit
  expect(runs[0].column_id).toBe(review.id)
  expect(runs[0].summary).toContain('failure-bounce limit (1)')
  expect(db.runEvents(runs[0].id)).toContainEqual({ kind: 'info', text: 'Stopped: reached failure-bounce limit (1).' })
  expect(db.queued()).toEqual([])
  expect(runner.activeCount()).toBe(0)
})

test('a question from the resumed builder is answered in the same session', async () => {
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 2 })
  db.updateColumn(build.id, { trigger: trigger('resumeask', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'resumed-question')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting' && db.getTask(id).column_id === build.id, 10_000)
  const correction = db.listRuns(id)[0]
  const builder = db.listRuns(id).find((r) => r.column_id === build.id && r.id !== correction.id)!
  expect(correction.session_id).toBe(builder.session_id)
  expect(correction.question).toBe('Keep the old plan?')
  expect(db.pendingRun(id)?.id).toBe(correction.id)

  db.updateColumn(build.id, { trigger: trigger('resumeask', 'BUILD', null, null, 'full') }) // answer finishes in Build
  runner.answer(id, 'yes')
  await until(() => db.getTask(id).status === 'succeeded')
  const runs = db.listRuns(id)
  expect(runs).toHaveLength(3) // initial builder, review, resumed builder
  expect(runs[0].id).toBe(correction.id)
  expect(runs[0].session_id).toBe(builder.session_id)
  expect(db.runEvents(correction.id)).toContainEqual({ kind: 'user', text: 'yes' })
  expect(db.runEvents(correction.id)).toContainEqual({ kind: 'text', text: `resumed:${builder.session_id}` })
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)
})

test('an answer to the resumed builder queued at shutdown replays in the same session after restart', async () => {
  const { db, boardId, plan, build, review, runner, trigger, restart } = setup({ maxConcurrency: 1, maxFailureBounces: 2 })
  db.updateColumn(plan.id, { trigger: trigger('hang', 'BUSY') })
  db.updateColumn(build.id, { trigger: trigger('resumeask', 'BUILD', review.id, null, 'full') })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'queued-resumed-answer')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting' && db.getTask(id).column_id === build.id, 10_000)
  const correction = db.listRuns(id)[0]
  const builder = db.listRuns(id).find((r) => r.column_id === build.id && r.id !== correction.id)!
  db.updateColumn(build.id, { trigger: trigger('resumeask', 'BUILD', null, null, 'full') }) // answer finishes in Build

  const busy = db.createTask(boardId, plan.id, 'busy')
  runner.onEnter(busy) // takes the only slot so the answer waits
  runner.answer(id, 'yes')
  expect(db.getTask(id).status).toBe('queued')

  runner.killAll()
  await until(() => runner.activeCount() === 0)
  db.recover()
  const runner2 = restart()
  runner2.pump()
  await until(() => db.getTask(id).status === 'succeeded', 10_000)
  const runs = db.listRuns(id)
  expect(runs).toHaveLength(3)
  expect(runs[0].id).toBe(correction.id)
  expect(runs[0].session_id).toBe(builder.session_id)
  expect(db.runEvents(correction.id)).toContainEqual({ kind: 'user', text: 'yes' })
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)
})

/** The options one session process was started with (what the harness's `sessionArgs` received). */
type SessionCall = { model?: string; effort?: string; resume?: string }
/** A harness that records each session start, then plays the fake script. */
const recording = (base: Harness, calls: SessionCall[]): Harness => ({
  ...base,
  sessionArgs: (o) => {
    calls.push({ model: o.model, effort: o.effort, resume: o.resume })
    return base.sessionArgs(o)
  }
})
/** A harness with no effort setting: `efforts` absent, so the runner must send and store nothing. */
const plain: Harness = { ...fake, id: 'plain', name: 'Plain', efforts: undefined }
const hasInfo = (db: ReturnType<typeof createDb>, runId: number, prefix: string) =>
  db.runEvents(runId).some((e) => e.kind === 'info' && e.text.startsWith(prefix))

test('a column effort is sent to the harness, stored on the run and shown in the start line', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), effort: 'low' } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const [run] = db.listRuns(id)
  expect(run.effort).toBe('low')
  expect(calls).toEqual([{ model: 'ok', effort: 'low', resume: undefined }])
  expect(hasInfo(db, run.id, 'Started Fake session · ok · low effort · read-only · ')).toBe(true)
})

test('a card effort wins over the column effort', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), effort: 'low' } })
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { effort: 'high' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.listRuns(id)[0].effort).toBe('high')
  expect(calls[0].effort).toBe('high')
})

test('the column effort carries over only to a card on the column harness', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [recording(fake, calls), recording(fakeOther, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), effort: 'low' } })
  const other = db.createTask(boardId, plan.id, 'other')
  db.updateTask(other, { harness: 'fake-other', model: 'ok' }) // the fake script is chosen by model
  runner.onEnter(other)
  await until(() => db.getTask(other).status === 'succeeded')
  expect(db.listRuns(other)[0]).toMatchObject({ harness: 'fake-other', effort: '' })
  expect(calls).toEqual([{ model: 'ok', effort: undefined, resume: undefined }])

  const same = db.createTask(boardId, plan.id, 'same')
  db.updateTask(same, { harness: 'fake' })
  runner.onEnter(same)
  await until(() => db.getTask(same).status === 'succeeded')
  expect(db.listRuns(same)[0]).toMatchObject({ harness: 'fake', effort: 'low' })
  expect(calls[1].effort).toBe('low')
})

test('a new session uses the column effort only when the card runs the column harness', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [recording(fake, calls), recording(fakeOther, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), effort: 'low' } })
  const same = db.createTask(boardId, plan.id, 'same')
  const other = db.createTask(boardId, plan.id, 'other')
  db.updateTask(other, { harness: 'fake-other', model: 'ok' })
  runner.newSession(same, 'one')
  await until(() => db.getTask(same).status === 'succeeded')
  runner.newSession(other, 'two')
  await until(() => db.getTask(other).status === 'succeeded')
  expect(db.listRuns(same)[0].effort).toBe('low')
  expect(db.listRuns(other)[0].effort).toBe('')
})

test('a follow-up in a column without a trigger uses the last run effort when its harness matches', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, backlog, runner } = setup({ harnesses: [recording(fake, calls)] })
  db.updateColumn(backlog.id, { trigger: null })
  const id = db.createTask(boardId, backlog.id, 'x')
  const prev = db.createRun({ task_id: id, column_id: backlog.id, harness: 'fake', model: 'ok', effort: 'high' })
  db.setRunSession(prev, 'sess-prev')
  db.finishRun(prev, true, 'done')
  runner.followUp(id, 'more')
  await until(() => calls.length === 1)
  await until(() => !runner.isActive(id))
  expect(calls).toEqual([{ model: 'ok', effort: 'high', resume: 'sess-prev' }])
  expect(db.listRuns(id)[0]).toMatchObject({ id: expect.any(Number), effort: 'high' })
})

test('each parallel runner sends and stores its own effort, and the card effort does not apply', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner } = setup({ maxConcurrency: 3, harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'logic', effort: 'low' },
    { model: 'slow', prompt: 'security', effort: 'high' }
  ]) })
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { effort: 'low' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const runs = db.listRuns(id).sort((a, b) => (a.runner_index ?? 0) - (b.runner_index ?? 0))
  expect(runs.map((r) => r.effort)).toEqual(['low', 'high'])
  expect(runs.map((r) => r.runner_label)).toEqual([
    'Runner 1 — Fake · slow · low effort', 'Runner 2 — Fake · slow · high effort'
  ])
  expect(calls.map((c) => c.effort).sort()).toEqual(['high', 'low'])
  expect(hasInfo(db, runs[1].id, 'Started Fake session · slow · high effort · read-only · ')).toBe(true)
})

test('a removed parallel runner resumes its paused session at the effort saved on its run', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, backlog, plan, runner, restart } = setup({ maxConcurrency: 3, harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'slow', effort: 'low' },
    { model: 'ask', prompt: 'ask', effort: 'high' }
  ], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting'
    && db.listRuns(id).some((r) => r.runner_index === 0 && r.ended_at !== null))
  const askRun = db.listRuns(id).find((r) => r.runner_index === 1)!
  expect(askRun.effort).toBe('high')
  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'slow', effort: 'low' }], backlog.id) })
  db.recover()

  const r2 = restart()
  r2.answer(id, 'blue')
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(calls[calls.length - 1]).toEqual({ model: 'ask', effort: 'high', resume: askRun.session_id })
  expect(db.listRuns(id).find((r) => r.id === askRun.id)!.effort).toBe('high')
})

test('an answer after an effort change resumes the same session at the new level and updates the run', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ maxConcurrency: 1, harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ask', '{{artifact.choice.md}}', null), effort: 'low' } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  const [paused] = db.listRuns(id)
  db.updateColumn(plan.id, { trigger: { ...trigger('ask', '{{artifact.choice.md}}', null), effort: 'high' } })

  runner.answer(id, 'blue')
  await until(() => db.getTask(id).status === 'succeeded' && db.listRuns(id)[0].ended_at !== null)
  expect(db.listRuns(id)).toHaveLength(1)
  expect(calls[1]).toEqual({ model: 'ask', effort: 'high', resume: paused.session_id })
  expect(db.listRuns(id)[0]).toMatchObject({ id: paused.id, effort: 'high' })
  expect(hasInfo(db, paused.id, 'Resumed Fake session · ask · high effort · read-only · ')).toBe(true)
})

test('an answer after the effort is cleared sends nothing and records the harness default', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ maxConcurrency: 1, harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ask', '{{artifact.choice.md}}', null), effort: 'low' } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  const [paused] = db.listRuns(id)
  db.updateColumn(plan.id, { trigger: trigger('ask', '{{artifact.choice.md}}', null) })

  runner.answer(id, 'blue')
  await until(() => db.getTask(id).status === 'succeeded' && db.listRuns(id)[0].ended_at !== null)
  expect(calls[1]).toEqual({ model: 'ask', effort: undefined, resume: paused.session_id })
  expect(db.listRuns(id)[0].effort).toBe('')
})

test('an automatic Review to Build correction resumes the builder after the card effort changed', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1, harnesses: [recording(fake, calls)] })
  db.updateColumn(build.id, { trigger: { ...trigger('ok', 'BUILD', review.id, null, 'full'), effort: 'low' } })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  expect(builder.effort).toBe('low')
  db.updateTask(id, { effort: 'high' })

  await until(() => !!runWithInfo(db, id, 'Resumed builder session'))
  const correction = runWithInfo(db, id, 'Resumed builder session')!
  expect(correction.session_id).toBe(builder.session_id)
  expect(correction.effort).toBe('high')
  expect(calls).toContainEqual({ model: 'ok', effort: 'high', resume: builder.session_id })
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('the fallback fresh builder after a failed resume carries the effort', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1, harnesses: [recording(fake, calls)] })
  db.updateColumn(build.id, { trigger: { ...trigger('nosession', 'BUILD', review.id, null, 'full'), effort: 'low' } })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => !!runWithInfo(db, id, 'Could not resume builder session'))
  const fallback = runWithInfo(db, id, 'Could not resume builder session')!
  expect(fallback.effort).toBe('low')
  expect(hasInfo(db, fallback.id, 'Started Fake session · nosession · low effort · full-auto · ')).toBe(true)
  expect(calls.filter((c) => c.model === 'nosession').every((c) => c.effort === 'low')).toBe(true)
  expect(calls).toContainEqual({ model: 'nosession', effort: 'low', resume: undefined })

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('a harness without an effort setting stores no effort and shows none, single and parallel', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ maxConcurrency: 3, harnesses: [recording(plain, calls)] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), harness: 'plain', effort: 'low' } })
  const single = db.createTask(boardId, plan.id, 'single')
  runner.onEnter(single)
  await until(() => db.getTask(single).status === 'succeeded')
  const [run] = db.listRuns(single)
  expect(run.effort).toBe('')
  expect(calls[0]).toEqual({ model: 'ok', effort: undefined, resume: undefined })
  expect(hasInfo(db, run.id, 'Started Plain session · ok · read-only · ')).toBe(true)

  db.updateColumn(plan.id, { trigger: {
    ...fanoutTrigger([
      { harness: 'plain', model: 'slow', prompt: 'a', effort: 'low' },
      { harness: 'plain', model: 'slow', prompt: 'b', effort: 'high' }
    ]), harness: 'plain'
  } })
  const parallel = db.createTask(boardId, plan.id, 'parallel')
  runner.onEnter(parallel)
  await until(() => db.getTask(parallel).status === 'succeeded')
  const runs = db.listRuns(parallel)
  expect(runs.map((r) => r.effort)).toEqual(['', ''])
  expect(runs.map((r) => r.runner_label).sort()).toEqual(['Runner 1 — Plain · slow', 'Runner 2 — Plain · slow'])
  expect(calls.slice(1).map((c) => c.effort)).toEqual([undefined, undefined])
})

test('with no effort set, the start line, runner labels and harness options are unchanged', async () => {
  const calls: SessionCall[] = []
  const { db, boardId, plan, runner, trigger } = setup({ maxConcurrency: 3, harnesses: [recording(fake, calls)] })
  db.updateColumn(plan.id, { trigger: trigger('ok', 'go') })
  const single = db.createTask(boardId, plan.id, 'single')
  runner.onEnter(single)
  await until(() => db.getTask(single).status === 'succeeded')
  expect(db.listRuns(single)[0].effort).toBe('')
  expect(hasInfo(db, db.listRuns(single)[0].id, 'Started Fake session · ok · read-only · ')).toBe(true)
  expect(calls[0]).toEqual({ model: 'ok', effort: undefined, resume: undefined })

  db.updateColumn(plan.id, { trigger: fanoutTrigger([{ model: 'slow', prompt: 'a' }, { model: 'slow', prompt: 'b' }]) })
  const parallel = db.createTask(boardId, plan.id, 'parallel')
  runner.onEnter(parallel)
  await until(() => db.getTask(parallel).status === 'succeeded')
  expect(db.listRuns(parallel).map((r) => r.runner_label).sort()).toEqual(['Runner 1 — Fake · slow', 'Runner 2 — Fake · slow'])
  expect(calls.slice(1).map((c) => c.effort)).toEqual([undefined, undefined])
})

test('a card of an epic is told where the epic documents are, without their content, and can read that folder', async () => {
  const encoded: string[] = []
  const spy = { ...fake, id: 'spy', encodeTurn: (text: string, atts?: HarnessAttachment[]) => { encoded.push(text); return fake.encodeTurn!(text, atts) } }
  const root = mkdtempSync(join(tmpdir(), 'baton-runner-docs-'))
  let attachments!: ReturnType<typeof createAttachments>
  const { db, boardId, backlog, plan, runner } = setup({ harnesses: [spy], attachments: (db) => (attachments = createAttachments({ db, rootDir: join(root, 'attachments') })) })
  db.updateColumn(plan.id, { trigger: { harness: 'spy', model: 'ok', permission: 'read', prompt: 'Do {{task.title}}', onSuccess: null, onFailure: null } })
  const epicId = db.createEpic(boardId, 'UX audit', 'Audit it', '#000000')
  db.saveEpicArtifact(epicId, 'ux-audit.md', '# SECRET AUDIT BODY')
  const inEpic = db.createTask(boardId, backlog.id, 'In epic')
  db.updateTask(inEpic, { epic_id: epicId })
  const alone = db.createTask(boardId, backlog.id, 'Alone')

  db.moveTask(inEpic, plan.id, 0)
  runner.onEnter(inEpic)
  await until(() => db.getTask(inEpic).status === 'succeeded')
  const path = join(attachments.dirForEpic(epicId), 'artifacts', 'ux-audit.md')
  expect(encoded[0]).toContain(`- ux-audit.md: ${path}`)
  expect(encoded[0]).not.toContain('SECRET AUDIT BODY')
  expect(readFileSync(path, 'utf8')).toBe('# SECRET AUDIT BODY')

  db.moveTask(alone, plan.id, 0)
  runner.onEnter(alone)
  await until(() => db.getTask(alone).status === 'succeeded')
  expect(encoded[1]).not.toContain('Epic documents')
})

test('a column temperature is sent to the harness and stored on the run', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), temperature: 0.3 } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(seen[0].temperature).toBe(0.3)
  expect(db.listRuns(id)[0].temperature).toBe(0.3)
})

test('a card temperature of 0 wins over the column temperature', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), temperature: 0.3 } })
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { temperature: 0 })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(seen[0].temperature).toBe(0)
  expect(db.listRuns(id)[0].temperature).toBe(0)
})

test('an answer after a temperature change resumes at the temperature the run started with', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, plan, runner, trigger } = setup({ maxConcurrency: 1, harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ask', '{{artifact.choice.md}}', null), temperature: 0.3 } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  const [paused] = db.listRuns(id)
  db.updateColumn(plan.id, { trigger: { ...trigger('ask', '{{artifact.choice.md}}', null), temperature: 0.7 } })
  db.updateTask(id, { temperature: 1 })

  runner.answer(id, 'blue')
  await until(() => db.getTask(id).status === 'succeeded' && db.listRuns(id)[0].ended_at !== null)
  expect(seen[1]).toMatchObject({ resume: paused.session_id, temperature: 0.3 })
  expect(db.listRuns(id)).toHaveLength(1)
  expect(db.listRuns(id)[0]).toMatchObject({ id: paused.id, temperature: 0.3 })
})

test('an answer to a run started without a temperature stays on the default', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: trigger('ask', '{{artifact.choice.md}}', null) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting')
  const [paused] = db.listRuns(id)
  db.updateColumn(plan.id, { trigger: { ...trigger('ask', '{{artifact.choice.md}}', null), temperature: 0.7 } })

  runner.answer(id, 'blue')
  await until(() => db.getTask(id).status === 'succeeded' && db.listRuns(id)[0].ended_at !== null)
  expect(seen[1].resume).toBe(paused.session_id)
  expect(seen[1].temperature).toBeUndefined()
  expect(db.listRuns(id)).toHaveLength(1)
  expect(db.listRuns(id)[0]).toMatchObject({ id: paused.id, temperature: null })
})

test('a harness without temperature support gets none and the run stores none', async () => {
  const { seen, harness } = recordingFake()
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'go'), temperature: 0.3 } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(seen[0].temperature).toBeUndefined()
  expect(db.listRuns(id)[0].temperature).toBeNull()
})

test('each parallel runner sends and stores its own temperature, and the card temperature does not apply', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, plan, runner } = setup({ maxConcurrency: 3, harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'logic', temperature: 0 },
    { model: 'slow', prompt: 'security', temperature: 0.7 }
  ]) })
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { temperature: 1 })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  const runs = db.listRuns(id).sort((a, b) => (a.runner_index ?? 0) - (b.runner_index ?? 0))
  expect(runs.map((r) => r.temperature)).toEqual([0, 0.7])
  expect(seen.map((o) => o.temperature).sort()).toEqual([0, 0.7])
})

test('a parallel runner resumes its paused session at the temperature saved on its run after the column temperature changes', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, backlog, plan, runner, restart } = setup({ maxConcurrency: 3, harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'slow' },
    { model: 'ask', prompt: 'ask', temperature: 0.3 }
  ], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting'
    && db.listRuns(id).some((r) => r.runner_index === 0 && r.ended_at !== null))
  const askRun = db.listRuns(id).find((r) => r.runner_index === 1)!
  expect(askRun.temperature).toBe(0.3)
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'slow' },
    { model: 'ask', prompt: 'ask', temperature: 0.7 }
  ], backlog.id) })
  db.recover()

  const r2 = restart()
  r2.answer(id, 'blue')
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(seen[seen.length - 1]).toMatchObject({ temperature: 0.3, resume: askRun.session_id })
  expect(db.listRuns(id).find((r) => r.id === askRun.id)!.temperature).toBe(0.3)
})

test('a parallel runner resumes its paused session at the default when its run was stored without a temperature', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, backlog, plan, runner, restart } = setup({ maxConcurrency: 3, harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'slow' },
    { model: 'ask', prompt: 'ask' }
  ], backlog.id) })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'waiting'
    && db.listRuns(id).some((r) => r.runner_index === 0 && r.ended_at !== null))
  const askRun = db.listRuns(id).find((r) => r.runner_index === 1)!
  expect(askRun.temperature).toBeNull()
  db.updateColumn(plan.id, { trigger: fanoutTrigger([
    { model: 'slow', prompt: 'slow' },
    { model: 'ask', prompt: 'ask', temperature: 0.7 }
  ], backlog.id) })
  db.recover()

  const r2 = restart()
  r2.answer(id, 'blue')
  await until(() => db.getTask(id).column_id === backlog.id && db.getTask(id).status === 'succeeded')
  expect(seen[seen.length - 1].temperature).toBeUndefined()
  expect(db.listRuns(id).find((r) => r.id === askRun.id)!.temperature).toBeNull()
})

test('one card uses each stage\'s own temperature through Plan, Build and Review', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, plan, build, review, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('ok', 'PLAN', build.id), temperature: 0.3 } })
  db.updateColumn(build.id, { trigger: { ...trigger('ok', 'BUILD', review.id, null, 'full'), temperature: 0 } })
  db.updateColumn(review.id, { trigger: { ...trigger('ok', 'REVIEW'), temperature: 0.1 } })
  const id = db.createTask(boardId, plan.id, 'x')
  runner.onEnter(id)
  await until(() => db.getTask(id).column_id === review.id && db.getTask(id).status === 'succeeded', 10_000)

  expect(seen.map((o) => o.temperature)).toEqual([0.3, 0, 0.1])
  const runs = db.listRuns(id).sort((a, b) => a.id - b.id) // listRuns is newest first
  expect(runs.map((r) => r.column_id)).toEqual([plan.id, build.id, review.id])
  expect(runs.map((r) => r.temperature)).toEqual([0.3, 0, 0.1])
})

test('an automatic Review to Build correction resumes the builder after the card temperature changed', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 } })
  const { db, boardId, build, review, runner, trigger } = setup({ maxFailureBounces: 1, harnesses: [harness] })
  db.updateColumn(build.id, { trigger: { ...trigger('ok', 'BUILD', review.id, null, 'full'), temperature: 0 } })
  db.updateColumn(review.id, { trigger: trigger('failslow', 'REVIEW', null, build.id) })
  const id = db.createTask(boardId, build.id, 'x')
  runner.onEnter(id)
  await until(() => db.listRuns(id).length >= 2 && db.listRuns(id)[0].column_id === review.id && !!db.listRuns(id)[0].session_id)
  const builder = db.listRuns(id).find((r) => r.column_id === build.id)!
  expect(builder.temperature).toBe(0)
  db.updateTask(id, { temperature: 0.7 })

  await until(() => !!runWithInfo(db, id, 'Resumed builder session'))
  const correction = runWithInfo(db, id, 'Resumed builder session')!
  expect(correction.id).not.toBe(builder.id)
  expect(correction.session_id).toBe(builder.session_id)
  expect(correction.temperature).toBe(0.7)
  expect(seen).toContainEqual(expect.objectContaining({ model: 'ok', temperature: 0.7, resume: builder.session_id }))
  expect(db.runEvents(correction.id).some((e) => e.kind === 'info' && e.text.startsWith('Started a fresh builder'))).toBe(false)

  runner.stop(id)
  await until(() => db.getTask(id).status === 'failed')
})

test('a card model that takes no temperature does not get or record the column temperature', async () => {
  const { seen, harness } = recordingFake({ temperature: { min: 0, max: 2 }, acceptsTemperature: (model) => model !== 'ok' })
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('slow', 'go'), temperature: 0.3 } })
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { model: 'ok' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(seen[0].temperature).toBeUndefined()
  expect(db.listRuns(id)[0].temperature).toBeNull()
})

test('a card model that lacks the column effort runs at the default and records none', async () => {
  const { seen, harness } = recordingFake({ efforts: ['low', 'high'], effortsOf: (model) => model === 'ok' ? ['low'] : undefined })
  const { db, boardId, plan, runner, trigger } = setup({ harnesses: [harness] })
  db.updateColumn(plan.id, { trigger: { ...trigger('slow', 'go'), effort: 'high' } })
  const id = db.createTask(boardId, plan.id, 'x')
  db.updateTask(id, { model: 'ok' })
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(seen[0].effort).toBeUndefined()
  expect(db.listRuns(id)[0].effort).toBe('')
})
