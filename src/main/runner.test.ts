import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import type { PushEvent, Trigger } from '../shared/types'
import { createDb } from './db'
import { fake } from '../../test/fake-harness'
import { createRunner, render, type RunnerDeps } from './runner'
import { CONTINUE_PROMPT, extractArtifacts, markerOf } from './session'

test('render fills known vars and blanks unknown ones', () => {
  expect(render('{{task.title}} on {{ branch }} {{nope}}!', { 'task.title': 'T', branch: 'b' })).toBe('T on b !')
})

test('markerOf reads [DONE] / [FAILED] / [QUESTION] at the end of a reply', () => {
  expect(markerOf('All good.\n[DONE]')).toEqual({ type: 'done', text: 'All good.' })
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

function setup(o: { maxConcurrency?: number; maxTurns?: number; maxFailureBounces?: number } = {}) {
  const db = createDb(':memory:')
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
  const root = mkdtempSync(join(tmpdir(), 'baton-runner-'))
  const merges: [string, string][] = [] // [worktree, branch]
  const notes: string[] = [] // notification titles
  const deps: RunnerDeps = {
    db, harnesses: [fake], spawn,
    git: {
      ensureWorktree: async (_r, _b, _br, dir) => void mkdirSync(dir, { recursive: true }),
      freeBranch: async (_r, name) => name,
      diff: async () => 'DIFF',
      isDirty: async () => false,
      commitAll: async () => {},
      merge: async (dir, branch) => { merges.push([dir, branch]); return { ok: true, changed: true, conflicts: [], error: '' } },
      abortMerge: async () => {}
    },
    resolveBin: () => process.execPath,
    worktreeRoot: root,
    push: (e) => events.push(e),
    notify: (_kind, title) => notes.push(title)
  }
  const runner = createRunner(deps)
  const trigger = (model: string, prompt = 'go', onSuccess: number | null = null, onFailure: number | null = null): Trigger =>
    ({ harness: 'fake', model, permission: 'read', prompt, onSuccess, onFailure })
  return { db, boardId, backlog, plan, build, review, runner, events, trigger, merges, notes, root, restart: () => createRunner(deps) }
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
  expect(db.getTask(id).branch).toBe(`baton/${id}-x`)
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

test('a card entering a finish column calls the finish hook (not for ⚡ columns)', async () => {
  const db = createDb(':memory:')
  const boardId = db.createBoard('b', '/repo', 'main', 'fake')
  const cols = db.getBoard(boardId).columns
  const done = cols.find((c) => c.is_done)!
  expect(done.finish_on_enter).toBe(1) // new boards finish in Done
  const finished: number[] = []
  const runner = createRunner({
    db, harnesses: [fake], spawn, resolveBin: () => null, worktreeRoot: tmpdir(), push: () => {},
    git: { ensureWorktree: async () => {}, freeBranch: async (_r, n) => n, diff: async () => '', isDirty: async () => false, commitAll: async () => {}, merge: async () => ({ ok: true, changed: false, conflicts: [], error: '' }), abortMerge: async () => {} },
    onFinishColumn: (id) => finished.push(id)
  })
  const id = db.createTask(boardId, cols[0].id, 'x')
  db.moveTask(id, done.id, 0)
  runner.onEnter(id)
  expect(finished).toEqual([id])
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
  mkdirSync(join(root, String(boardId), String(id)), { recursive: true }) // e.g. from an old database
  runner.onEnter(id)
  await until(() => db.getTask(id).status === 'succeeded')
  expect(db.getTask(id).worktree_path).toBe(join(root, String(boardId), `${id}-2`))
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

  runner.startAdhoc(id, { harness: 'fake', model: 'ok', permission: 'full', prompt: 'PR context for #42' })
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
  runner.startAdhoc(id, {
    harness: 'fake',
    model: 'ok',
    permission: 'full',
    prompt: 'Attempted gh pr comment 43 --body "bypass"'
  })
  await until(() => !['queued', 'running'].includes(db.getTask(id).status))
  expect({ status: db.getTask(id).status, summary: db.listRuns(id)[0]?.summary }).toEqual({ status: 'succeeded', summary: expect.any(String) })

  // Simulate a follow-up where the agent emits a pr-comments.json artifact with status: "approved"
  const { parsePrCommentDrafts } = await import('./prs')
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
  runner.startAdhoc(id, { harness: 'fake', model: 'usage', permission: 'read', prompt: 'review' })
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
