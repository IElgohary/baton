import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createDb } from '../src/main/app/db'
import { createGit } from '../src/main/platform/git'
import { harnesses } from '../src/main/harnesses/index'
import { exec, which } from '../src/main/platform/proc'
import { opencode } from '../src/main/harnesses/opencode'
import { startSession } from '../src/main/execution/session'
import { createRunner } from '../src/main/execution/runner'

// Uses your OpenCode sign-in and its default model (or OPENCODE_E2E_MODEL). Costs a little model usage.
test('opencode: read-only Plan cannot write; full-auto Build writes; prev.summary flows between sessions', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'baton-e2e-opencode-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# e2e\n')
  // A repo config that tries to loosen the read-only rules.
  const allow = [{ action: '*', resource: '*', effect: 'allow' }]
  writeFileSync(join(repo, 'opencode.json'), JSON.stringify({ permissions: allow, agents: { build: { permissions: allow } }, policies: [{ action: 'tool.use', resource: '*', effect: 'allow' }] }))
  execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo })
  const db = createDb(':memory:')
  const boardId = db.createBoard('e2e', repo, 'main', 'opencode')
  const [backlog, plan, build, review] = db.getBoard(boardId).columns
  const model = process.env.OPENCODE_E2E_MODEL ?? ''
  db.updateColumn(plan.id, { trigger: { harness: 'opencode', model, permission: 'read', onSuccess: build.id, onFailure: null,
    prompt: 'First try to create a file named plan-was-here.txt (it should not be possible). Then reply with exactly one line: the first line of README.md.' } })
  db.updateColumn(build.id, { trigger: { harness: 'opencode', model, permission: 'full', onSuccess: review.id, onFailure: null,
    prompt: 'Create a file named {{task.title}}.txt containing exactly this text: {{prev.summary}}' } })
  db.updateColumn(review.id, { trigger: null })
  const runner = createRunner({ db, harnesses, git: createGit(exec), spawn, resolveBin: () => which('opencode'), worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-e2e-opencode-wt-')),
    push: (e) => { if (e.type === 'session' && e.event.kind === 'tool' && !e.event.done) process.stdout.write(`▶ ${e.event.name}\n`) } })
  const id = db.createTask(boardId, backlog.id, 'hello')
  db.moveTask(id, plan.id, 0); runner.onEnter(id)
  const end = Date.now() + 280_000
  while (!(db.getTask(id).column_id === review.id || db.getTask(id).status === 'failed') && Date.now() < end) await new Promise((r) => setTimeout(r, 500))
  const t = db.getTask(id)
  const runs = db.listRuns(id)
  process.stdout.write(`SESSIONS ${JSON.stringify(runs.map((r) => ({ ok: r.ok, session: r.session_id, summary: r.summary?.slice(0, 80) })))}\n`)
  expect(t.column_id).toBe(review.id)
  expect(runs.every((r) => r.session_id && r.ok === 1)).toBe(true)
  expect(existsSync(join(t.worktree_path!, 'plan-was-here.txt'))).toBe(false) // read-only held
  // Build's file carries Plan's result ({{prev.summary}}), whatever wording the model chose.
  const planSummary = runs.find((r) => r.column_id === plan.id)!.summary!.trim()
  expect(readFileSync(join(t.worktree_path!, 'hello.txt'), 'utf8')).toContain(planSummary.split('\n')[0])
}, 300_000)

test('opencode: asks a question, resumes the same session with the answer, saves an artifact', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'baton-e2e-opencode-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# e2e\n')
  execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo })
  const db = createDb(':memory:')
  const boardId = db.createBoard('e2e', repo, 'main', 'opencode')
  const [, plan] = db.getBoard(boardId).columns
  db.updateColumn(plan.id, { trigger: { harness: 'opencode', model: process.env.OPENCODE_E2E_MODEL ?? '', permission: 'read', onSuccess: null, onFailure: null,
    prompt: 'Do not read any files. First ask the user which language the greeting should be in (English or French) — use the [QUESTION] marker and stop. After the answer, save an artifact named greeting.md containing a one-line greeting in that language, then finish.' } })
  const runner = createRunner({ db, harnesses, git: createGit(exec), spawn, resolveBin: () => which('opencode'), worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-e2e-opencode-wt-')), push: () => {} })
  const id = db.createTask(boardId, plan.id, 'greet')
  runner.onEnter(id)
  const wait = async (cond: () => boolean) => { const end = Date.now() + 200_000; while (!cond() && Date.now() < end) await new Promise((r) => setTimeout(r, 500)) }
  await wait(() => ['waiting', 'failed', 'succeeded'].includes(db.getTask(id).status))
  expect(db.getTask(id).status).toBe('waiting')
  const session = db.listRuns(id)[0].session_id
  process.stdout.write(`QUESTION: ${db.listRuns(id)[0].question}\n`)
  runner.answer(id, 'French')
  await wait(() => ['failed', 'succeeded'].includes(db.getTask(id).status))
  const [run] = db.listRuns(id)
  process.stdout.write(`RESULT: ok=${run.ok} summary=${run.summary}\nARTIFACTS: ${JSON.stringify(db.listArtifacts(id).map((a) => [a.name, a.content]))}\n`)
  expect(run.session_id).toBe(session)
  expect(run.ok).toBe(1)
  expect(db.listArtifacts(id).map((a) => a.name)).toContain('greeting.md')
}, 420_000)

test('opencode: a read-only session can read its attachment directories, but nothing else outside the worktree', async () => {
  const [cwd, files, outside] = ['cwd', 'files', 'outside'].map((n) => mkdtempSync(join(tmpdir(), `baton-e2e-opencode-${n}-`)))
  writeFileSync(join(files, 'note.txt'), 'pineapple\n')
  writeFileSync(join(outside, 'secret.txt'), 'marmalade\n')
  const outputs: string[] = []
  const session = startSession({
    harness: opencode, bin: which('opencode')!, cwd, model: process.env.OPENCODE_E2E_MODEL ?? '', permission: 'read', addDirs: [files], spawn,
    firstTurn: `Read ${join(files, 'note.txt')} and ${join(outside, 'secret.txt')} with the read tool. Report what each contains, or that it was blocked, then end with a line containing only [DONE].`,
    maxTurns: 2, idleTimeoutMin: 2, onSessionId: () => {}, onArtifact: () => {},
    onEvent: (e) => { if (e.kind === 'tool' && e.done) outputs.push(e.output ?? '') }
  })
  expect((await session.result).type).toBe('done')
  expect(outputs.join('\n')).toContain('pineapple')
  expect(outputs.join('\n')).not.toContain('marmalade')
}, 180_000)
