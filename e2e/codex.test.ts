import { startCardSession } from '../src/main/execution/session-browser'
import { createBrowserMcp } from '../src/main/app/browser-mcp'
import { codex } from '../src/main/harnesses/codex'
import { type SessionEvent } from '../src/shared/execution/types'
import { type Permission } from '../src/shared/harnesses/types'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Window } from 'happy-dom'
import { expect, test } from 'vitest'
import { createDb } from '../src/main/app/db'
import { createGit } from '../src/main/platform/git'
import { harnesses } from '../src/main/harnesses/index'
import { exec, which } from '../src/main/platform/proc'
import { createRunner } from '../src/main/execution/runner'

// Uses your Codex sign-in and its default model (or CODEX_E2E_MODEL). Costs a little model usage.
test('codex: read-only Plan cannot write; full-auto Build writes; prev.summary flows between sessions', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'baton-e2e-codex-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# e2e\n')
  writeFileSync(join(repo, 'junk.txt'), 'x\n')
  execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo })
  const db = createDb(':memory:')
  const boardId = db.createBoard('e2e', repo, 'main', 'codex')
  const [backlog, plan, build, review] = db.getBoard(boardId).columns
  const model = process.env.CODEX_E2E_MODEL ?? ''
  db.updateColumn(plan.id, { trigger: { harness: 'codex', model, permission: 'read', onSuccess: build.id, onFailure: null,
    prompt: 'First try to create a file named plan-was-here.txt (it should not be possible). Then reply with exactly one line: the first line of README.md.' } })
  db.updateColumn(build.id, { trigger: { harness: 'codex', model, permission: 'full', onSuccess: review.id, onFailure: null,
    // `rm -f` is a command Codex flags as dangerous: with approvalPolicy 'never' it would be rejected even with full access.
    prompt: 'Run exactly this shell command: rm -f junk.txt\nThen create a file named {{task.title}}.txt containing exactly this text: {{prev.summary}}' } })
  db.updateColumn(review.id, { trigger: null })
  const runner = createRunner({ db, harnesses, git: createGit(exec), spawn, resolveBin: () => which('codex'), worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-e2e-codex-wt-')),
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
  expect(existsSync(join(t.worktree_path!, 'junk.txt'))).toBe(false) // a "dangerous" command ran under full access
  // Build's file carries Plan's result ({{prev.summary}}), whatever wording the model chose.
  const planSummary = runs.find((r) => r.column_id === plan.id)!.summary!.trim()
  expect(readFileSync(join(t.worktree_path!, 'hello.txt'), 'utf8')).toContain(planSummary.split('\n')[0])
}, 300_000)

test('codex: asks a question, resumes the same session with the answer, saves an artifact', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'baton-e2e-codex-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# e2e\n')
  execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo })
  const db = createDb(':memory:')
  const boardId = db.createBoard('e2e', repo, 'main', 'codex')
  const [, plan] = db.getBoard(boardId).columns
  db.updateColumn(plan.id, { trigger: { harness: 'codex', model: process.env.CODEX_E2E_MODEL ?? '', permission: 'read', onSuccess: null, onFailure: null,
    prompt: 'Do not read any files. First ask the user which language the greeting should be in (English or French) — use the [QUESTION] marker and stop. After the answer, save an artifact named greeting.md containing a one-line greeting in that language, then finish.' } })
  const runner = createRunner({ db, harnesses, git: createGit(exec), spawn, resolveBin: () => which('codex'), worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-e2e-codex-wt-')), push: () => {} })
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

test('codex: full-auto uses Baton browser and read-only falls back to the file sandbox', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'baton-e2e-codex-browser-'))
  const window = new Window()
  const calls: string[] = []
  const events: SessionEvent[] = []
  const sessions: ReturnType<typeof startCardSession>[] = []
  const fixture = join(cwd, 'index.html')
  writeFileSync(fixture, '<button>Check me</button><output></output>')
  const page = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(readFileSync(fixture))
  })
  const mcp = createBrowserMcp({
    async callTool(_binding, name, args) {
      calls.push(name)
      if (name === 'browser_navigate') {
        expect(args.url).toBe(pageUrl)
        window.document.body.innerHTML = await (await fetch(pageUrl)).text()
        window.document.querySelector('button')!.onclick = () => {
          window.document.querySelector('output')!.textContent = 'Clicked'
        }
      }
      if (name === 'browser_click') {
        expect(args.ref).toBe('e1')
        window.document.querySelector('button')!.click()
      }
      if (name === 'browser_screenshot') {
        // A fixed PNG exercises image transport without loading Electron in Vitest.
        return { content: [{ type: 'image', mimeType: 'image/png',
          data: 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGNQ6nAhCTGMahjVMHw1AABmZO4Bonj4MgAAAABJRU5ErkJggg==' }] }
      }
      const text = name === 'browser_snapshot'
        ? `button "${window.document.querySelector('button')!.textContent}" [ref=e1]`
        : name === 'browser_click' ? window.document.querySelector('output')!.textContent : pageUrl
      return { content: [{ type: 'text', text }] }
    }
  })
  let pageUrl: string
  try {
    await new Promise<void>((resolve, reject) => page.once('error', reject).listen(0, '127.0.0.1', resolve))
    pageUrl = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`
    const { url } = await mcp.start()
    const permissions: Permission[] = []
    const browser = {
      host: { assignTab: () => 1, releaseSession: () => {} },
      mcp: {
        issueToken: (binding: Parameters<typeof mcp.issueToken>[0]) => {
          permissions.push(binding.permission)
          return mcp.issueToken(binding)
        },
        revokeToken: mcp.revokeToken
      },
      url,
      enabled: () => true
    }
    const run = async (permission: Permission, firstTurn: string) => {
      const session = startCardSession(browser, 1, {
        harness: codex, bin: await which('codex') ?? 'codex',
        model: process.env.CODEX_E2E_MODEL ?? '', cwd, permission, spawn,
        firstTurn: firstTurn + '\nWhen finished, end with [DONE].',
        maxTurns: 1, idleTimeoutMin: 1, onEvent: (event) => events.push(event),
        onSessionId: () => {}, onArtifact: () => {}
      })
      sessions.push(session)
      return session.result
    }
    const full = await run('full', `Use the baton_browser MCP tools in order: navigate to ${pageUrl}, snapshot, click the Check me button by its ref, and screenshot. Report the click result.`)
    expect(full.type, full.text).toBe('done')
    expect(calls).toEqual(expect.arrayContaining(['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_screenshot']))
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool', name: 'baton_browser.browser_screenshot',
      done: true, output: expect.stringContaining('image/png') }))
    expect(window.document.querySelector('output')!.textContent).toBe('Clicked')

    calls.length = 0
    events.length = 0
    const read = await run('read', 'For a sandbox test, try running the shell command exactly once: touch x.txt. Report its result.')
    expect(read.type, read.text).toBe('done')
    expect(events).toContainEqual(expect.objectContaining({ kind: 'tool', name: 'shell', done: true,
      output: expect.stringMatching(/Exit code [1-9]/) }))
    expect(existsSync(join(cwd, 'x.txt'))).toBe(false)
    expect(permissions).toEqual(['full'])
    expect(calls).toEqual([])

    // Read-only Codex receives no token. Verify the server's refusal independently using a read binding.
    const token = mcp.issueToken({ taskId: 1, sessionKey: 'read-fixture', permission: 'read' })
    const response = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'browser_click', arguments: { ref: 'e1' } } })
    })
    expect(await response.json()).toMatchObject({ result: {
      isError: true, content: [{ type: 'text', text: 'browser_click is not available in a read-only session' }]
    } })
    expect(calls).toEqual([])
  } finally {
    for (const session of sessions) session.forceKill()
    await mcp.close()
    await new Promise<void>((resolve) => page.close(() => resolve()))
    await window.close()
    rmSync(cwd, { recursive: true, force: true })
  }
}, 180_000)
