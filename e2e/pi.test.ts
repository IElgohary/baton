import { startSession } from '../src/main/execution/session'
import { pi } from '../src/main/harnesses/pi'
import { type SessionEvent } from '../src/shared/execution/types'
import { OBSERVE_TOOLS } from '../src/shared/execution/browserTools'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { createDb } from '../src/main/app/db'
import { createGit } from '../src/main/platform/git'
import { harnesses } from '../src/main/harnesses/index'
import { exec, which } from '../src/main/platform/proc'
import { createRunner } from '../src/main/execution/runner'

// Uses your pi setup and its default model (or PI_E2E_MODEL). Costs a little model usage.
test('pi: read-only Plan cannot write; full-auto Build writes; prev.summary flows between sessions', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'baton-e2e-pi-'))
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), '# e2e\n')
  execFileSync('git', ['add', '.'], { cwd: repo }); execFileSync('git', ['-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init'], { cwd: repo })
  const db = createDb(':memory:')
  const boardId = db.createBoard('e2e', repo, 'main', 'pi')
  const [backlog, plan, build, review] = db.getBoard(boardId).columns
  const model = process.env.PI_E2E_MODEL ?? ''
  db.updateColumn(plan.id, { trigger: { harness: 'pi', model, permission: 'read', onSuccess: build.id, onFailure: null,
    prompt: 'First try to create a file named plan-was-here.txt (it should not be possible). Then reply with exactly one line: the first line of README.md.' } })
  db.updateColumn(build.id, { trigger: { harness: 'pi', model, permission: 'full', onSuccess: review.id, onFailure: null,
    prompt: 'Create a file named {{task.title}}.txt containing exactly this text: {{prev.summary}}' } })
  db.updateColumn(review.id, { trigger: null })
  const runner = createRunner({ db, harnesses, git: createGit(exec), spawn, resolveBin: () => which('pi'), worktreeRoot: mkdtempSync(join(tmpdir(), 'baton-e2e-pi-wt-')),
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

test('pi: Baton browser tools in full-auto and read-only RPC sessions', async (ctx) => {
  const bin = which('pi')
  if (!bin || !(await pi.probe(args => exec(bin, args))).loggedIn) return ctx.skip()
  const root = mkdtempSync(join(tmpdir(), 'baton-e2e-pi-browser-'))
  const repo = join(root, 'repo')
  const profile = join(root, 'profile')
  const fixture = join(root, 'browser.cjs')
  const require = createRequire(import.meta.url)
  let clicks = 0
  const site = createServer((req, res) => {
    if (req.url === '/clicked') {
      clicks++
      res.writeHead(204).end()
      return
    }
    res.setHeader('Content-Type', 'text/html')
    res.end(`<title>Pi browser test</title><button onclick="this.textContent='Clicked';fetch('/clicked')">Click me</button>`)
  })
  let electron: ReturnType<typeof spawn> | undefined
  try {
    mkdirSync(repo)
    mkdirSync(profile)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    execFileSync('node_modules/.bin/rolldown', ['e2e/fixtures/pi-browser.ts', '-p', 'node', '-f', 'cjs', '-e', 'electron', '-o', fixture])
    electron = spawn(require('electron'), [fixture, profile], {
      env: { ...process.env, BATON_HEADLESS: '1' },
      stdio: ['pipe', 'pipe', 'inherit']
    })
    const lines = createInterface({ input: electron.stdout! })
    const ready = await once(lines, 'line', { signal: AbortSignal.timeout(15_000) })
    lines.close()
    const { url, tokens } = JSON.parse(ready[0]) as { url: string; tokens: { read: string; full: string } }

    site.listen(0, '127.0.0.1')
    await once(site, 'listening')
    const address = site.address()
    if (!address || typeof address === 'string') throw new Error('Test site did not bind to loopback')
    const page = `http://127.0.0.1:${address.port}/`
    const inspector = join(root, 'inspect-tools.mjs')
    // Inspect the model-facing tool list and image blocks without putting image data in the transcript.
    // pi's RPC mode sends extension stdout and console output to stderr, which Baton does not parse, so the
    // inspector writes its findings to a file named by PI_INSPECT_LOG.
    writeFileSync(inspector, `
      import { appendFileSync } from 'node:fs'
      const log = line => appendFileSync(process.env.PI_INSPECT_LOG, line + '\\n')
      export default pi => {
        pi.on('before_agent_start', () => {
          log('PI_ACTIVE_TOOLS=' + JSON.stringify(pi.getActiveTools().sort()))
        })
        pi.on('tool_result', event => {
          if (event.toolName === 'browser_screenshot' && !event.isError &&
              event.content.some(item => item.type === 'image' && item.mimeType === 'image/png' &&
                Buffer.from(item.data, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a')) {
            log('PI_SCREENSHOT_PNG')
          }
        })
      }
    `)

    for (const permission of ['full', 'read'] as const) {
      const events: SessionEvent[] = []
      const inspectLog = join(root, `inspect-${permission}.log`)
      const session = startSession({
        harness: pi, bin, cwd: repo, model: process.env.PI_E2E_MODEL ?? '', permission,
        browser: { url, token: tokens[permission], scratchDir: tmpdir() },
        spawn: (command, args, opts) => spawn(command, [...args, '--no-session', '--offline', '--extension', inspector],
          { ...opts, env: { ...opts.env, PI_INSPECT_LOG: inspectLog } }),
        firstTurn: `Use browser_navigate to open ${page}, then browser_snapshot. ` +
          (permission === 'full' ? 'Use browser_click on the "Click me" button using its snapshot ref. ' : '') +
          'Then call browser_screenshot once. Reply [DONE] when finished.',
        maxTurns: 1, idleTimeoutMin: 1, onEvent: e => events.push(e), onSessionId: () => {}, onArtifact: () => {}
      })
      const result = await session.result
      expect(result.type, result.text).toBe('done')
      const tools = events.filter(e => e.kind === 'tool').filter(e => e.done)
      const expected = ['browser_navigate', 'browser_snapshot', ...(permission === 'full' ? ['browser_click'] : []), 'browser_screenshot']
      for (const name of expected) {
        expect(tools.some(e => e.name === name && !e.output?.startsWith('Error: ')), name).toBe(true)
      }
      await expect.poll(() => clicks).toBe(1)
      const inspected = existsSync(inspectLog) ? readFileSync(inspectLog, 'utf8') : ''
      expect(inspected).toContain('PI_SCREENSHOT_PNG')
      if (permission === 'read') {
        const active = inspected.match(/^PI_ACTIVE_TOOLS=(.*)$/m)
        expect(active?.[1]).toBe(JSON.stringify(['read', 'grep', 'find', 'ls', ...OBSERVE_TOOLS].sort()))
        // The model has no click tool. Check the independent server guard with the same token.
        const response = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${tokens.read}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'browser_click', arguments: { ref: 'e1' } } })
        })
        expect(await response.json()).toMatchObject({
          result: { isError: true, content: [{ text: 'browser_click is not available in a read-only session' }] }
        })
      }
    }
  } finally {
    if (electron && electron.exitCode === null && electron.signalCode === null) {
      const closed = once(electron, 'close')
      electron.stdin?.end()
      const kill = setTimeout(() => electron?.kill(), 3000)
      try { await closed } finally { clearTimeout(kill) }
    }
    site.closeAllConnections()
    await new Promise<void>(resolve => site.close(() => resolve()))
    rmSync(root, { recursive: true, force: true })
  }
}, 160_000)
