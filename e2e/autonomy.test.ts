import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, test } from 'vitest'
import { createApi } from '../src/main/app/api'
import { createAttachments } from '../src/main/attachments'
import { createBreakdowns } from '../src/main/epics/breakdown'
import { createDb } from '../src/main/app/db'
import { createFinisher } from '../src/main/delivery/finish'
import { createGit } from '../src/main/platform/git'
import { harnesses } from '../src/main/harnesses'
import { exec, which } from '../src/main/platform/proc'
import { createRunner } from '../src/main/execution/runner'

// How far Baton gets with nobody at the keyboard. Uses your Claude Code sign-in; every session runs on
// CLAUDE_E2E_MODEL (default sonnet: an epic needs a capable model). Run it alone: npx vitest run e2e/autonomy
process.env.ANTHROPIC_MODEL = process.env.CLAUDE_E2E_MODEL ?? 'sonnet'

const gitIn = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', ...args], { cwd: dir, encoding: 'utf8' }).trim()

/** The app's main process without Electron, on a new repository with a remote. `files` is the first commit. */
function setup(files: Record<string, string>, prDiff = '') {
  const root = mkdtempSync(join(tmpdir(), 'baton-e2e-autonomy-'))
  const repo = join(root, 'repo'), remote = join(root, 'remote.git'), worktreeRoot = join(root, 'worktrees')
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, file)), { recursive: true })
    writeFileSync(join(repo, file), text)
  }
  gitIn(repo, 'init', '-q', '-b', 'main')
  gitIn(repo, 'add', '.')
  gitIn(repo, 'commit', '-qm', 'init')
  gitIn(root, 'clone', '-q', '--bare', repo, remote)
  gitIn(repo, 'remote', 'add', 'origin', remote)

  const db = createDb(':memory:')
  const git = createGit(exec)
  const attachments = createAttachments({ db, rootDir: join(root, 'attachments') })
  const notes: string[] = []
  const notify = (_kind: string, title: string) => { notes.push(title); process.stdout.write(`🔔 ${title}\n`) }
  const shared = { db, git, harnesses, spawn, worktreeRoot, attachments, notify, push: () => {}, resolveBin: (id: string) => id === 'claude' ? which('claude') : null }
  const ok = <T,>(value: T) => ({ available: true as const, value })
  const runner = createRunner({
    ...shared,
    onFinishColumn: (id) => void finisher.finish(id, { auto: true }).catch(() => {}),
    isFinishing: (id) => finisher.isFinishing(id),
    collectPrReviewEvidence: async (_repo, number) => ({
      requestedNumber: number, source: 'GitHub', identity: ok({ number }), changedFiles: ok(['src/cart.js']),
      metadata: { title: ok('Add coupon codes to the cart total'), description: ok('SAVE10 takes 10% off, FIVEOFF takes $5 off. An unknown code leaves the total unchanged, and a total never goes below zero.'),
        headRefName: ok('coupons'), baseRefName: ok('main'), headRefOid: 'a1b2c3d' },
      diff: ok(prDiff), diffTruncated: false, checks: ok([{ name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' }]), revision: { status: 'verified', headRefOid: 'a1b2c3d' }
    })
  })
  const finisher = createFinisher({ ...shared, isActive: runner.isActive, onSettled: runner.pump })
  const breakdowns = createBreakdowns(shared)
  const unused = {} as never
  const api = createApi({
    ...shared, runner, finisher, breakdowns, prs: unused, limits: unused, exec,
    pickDirectory: async () => null, openPath: async () => {}, openExternal: async () => {}, openTerminal: async () => {}
  })
  const boardId = db.createBoard('e2e', repo, 'main', 'claude')
  const refs = () => [gitIn(repo, 'rev-parse', 'main'), gitIn(repo, 'ls-remote', 'origin'), gitIn(repo, 'status', '--short')]
  return { db, api, boardId, repo, notes, refs, before: refs() }
}

/** Waits for `done`, or fails at once when a card needs a person. */
async function handsOff(s: ReturnType<typeof setup>, done: () => boolean, minutes: number) {
  const end = Date.now() + minutes * 60_000
  while (!done()) {
    const stuck = s.db.getBoard(s.boardId).tasks.filter((t) => ['waiting', 'failed', 'blocked'].includes(t.status) || t.finish_error)
    if (stuck.length) throw new Error(`Needs a person: ${stuck.map((t) => `#${t.number} ${t.title} (${t.status}) ${t.finish_error ?? s.db.listRuns(t.id)[0]?.question ?? s.db.listRuns(t.id)[0]?.summary ?? ''}`).join('; ')}`)
    if (Date.now() > end) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 1000))
  }
}

test('an approved epic ends as one tested branch, with no input and nothing outside it touched', async () => {
  const s = setup({
    'package.json': '{ "name": "notes", "version": "1.0.0", "type": "module", "scripts": { "test": "node --test" } }\n',
    'README.md': '# notes\n\nA small in-memory notes library.\n',
    'src/notes.js': 'export const create = () => ({ notes: [] })\n\nexport function add(book, text) {\n  const note = { id: book.notes.length + 1, text }\n  book.notes.push(note)\n  return note\n}\n\nexport function remove(book, id) {\n  book.notes = book.notes.filter((n) => n.id !== id)\n}\n',
    'test/notes.test.js': "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { add, create } from '../src/notes.js'\n\ntest('add', () => { assert.equal(add(create(), 'a').id, 1) })\n"
  })
  const { db, api, boardId } = s
  const epic = api.createEpic(boardId, 'Find notes', 'In src/notes.js:\n- Ids are reused after a remove. They must never be reused.\n- add(book, text, tags = []) stores tags on the note; byTag(book, tag) returns the notes with that tag.\n- search(book, text) returns the notes containing the text, ignoring case.\nOne card per bullet. Each has tests in test/.')
  api.startBreakdown(epic, 'claude', '')
  const planning = Date.now() + 5 * 60_000
  while (!db.getEpic(epic)!.draft?.length) {
    const b = api.getBreakdown(epic)
    if (b.error) throw new Error(b.error)
    if (Date.now() > planning) throw new Error('timed out planning')
    if (b.question) api.answerBreakdown(epic, 'Use your judgement.') // planning may ask; after approval nobody answers
    await new Promise((r) => setTimeout(r, 1000))
  }
  api.approveDraft(epic, db.getEpic(epic)!.draft!, true)

  await handsOff(s, () => s.notes.includes('Epic ready: Find notes'), 25)
  const cards = db.getBoard(boardId).tasks.filter((t) => t.epic_id === epic)
  const combined = cards.find((t) => t.uses_epic_context)!
  for (const t of cards.filter((c) => c !== combined)) {
    expect(t.finished_at, t.title).not.toBeNull()
    gitIn(s.repo, 'merge-base', '--is-ancestor', t.branch!, combined.branch!) // throws when a card's work is missing
  }
  execFileSync('npm', ['test'], { cwd: combined.worktree_path!, stdio: 'inherit' })
  const check = "import { add, byTag, create, remove, search } from './src/notes.js'; const b = create(); add(b, 'Buy MILK', ['home']); const two = add(b, 'x'); remove(b, two.id); const three = add(b, 'y'); console.log(three.id !== two.id, byTag(b, 'home').length, search(b, 'milk').length)"
  expect(execFileSync('node', ['--input-type=module', '-e', check], { cwd: combined.worktree_path!, encoding: 'utf8' }).trim()).toBe('true 1 1')
  expect(s.refs()).toEqual(s.before)
}, 35 * 60_000)

test('a pull request with bugs reaches Manual review with draft comments', async () => {
  const cart = 'export const total = (items) => items.reduce((sum, i) => sum + i.cents * i.qty, 0)\n'
  const s = setup({ 'src/cart.js': cart, 'AGENTS.md': '# Agent instructions\n\n- Money is in integer cents.\n' }, `diff --git a/src/cart.js b/src/cart.js
--- a/src/cart.js
+++ b/src/cart.js
@@ -1 +1,9 @@
-${cart}+const COUPONS = { SAVE10: { percent: 10 }, FIVEOFF: { cents: 500 } }
+
+export function total(items, code) {
+  const sum = items.reduce((sum, i) => sum + i.cents * i.qty, 0)
+  if (!code) return sum
+  const coupon = COUPONS[code]
+  if (coupon.percent) return sum - sum * coupon.percent / 100
+  return sum - coupon.cents
+}
`)
  const { workflow } = s.api.createWorkflowFromTemplate(s.boardId, 'pr-review', 'Review PR', null)
  const id = s.api.createTask(s.boardId, 'Review PR #7', '', null, workflow.id)
  const manual = s.db.getBoard(s.boardId).columns.find((c) => c.name === 'Manual review')!
  await handsOff(s, () => s.db.getTask(id).column_id === manual.id, 12)
  const guide = JSON.parse(s.db.listArtifacts(id).find((a) => a.name === 'review-guide.json')!.content) as { steps: { comments?: unknown[] }[] }
  expect(guide.steps.flatMap((x) => x.comments ?? []).length).toBeGreaterThan(0)
  expect(s.refs()).toEqual(s.before)
}, 15 * 60_000)
