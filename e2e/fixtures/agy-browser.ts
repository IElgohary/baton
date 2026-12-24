import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { app, session, WebContentsView } from 'electron'
import { createBrowsers } from '../../src/main/app/browser'
import { createBrowserMcp } from '../../src/main/app/browser-mcp'
import { createBrowserTools } from '../../src/main/app/browser-tools'
import { createDb } from '../../src/main/app/db'
import { createGit } from '../../src/main/platform/git'
import { harnesses } from '../../src/main/harnesses'
import { exec } from '../../src/main/platform/proc'
import { createRunner } from '../../src/main/execution/runner'

const [, , root, bin, model] = process.argv
const profile = join(root, 'profile')
app.setPath('userData', profile)
app.dock?.hide()

async function main() {
  await app.whenReady()
  let clicked = false
  const page = createServer((req, res) => {
    if (req.url === '/clicked' && req.method === 'POST') {
      clicked = true
      res.writeHead(204).end()
      return
    }
    res.setHeader('Content-Type', 'text/html')
    res.end(`<!doctype html><title>Baton browser test</title>
      <button onclick="this.textContent = 'Clicked'; fetch('/clicked', { method: 'POST' })">Click me</button>`)
  })
  const db = createDb(':memory:')
  const browsers = createBrowsers({
    db, push: () => {},
    engine: {
      sessionFor: partition => session.fromPartition(partition),
      createView: webPreferences => {
        const view = new WebContentsView({ webPreferences })
        view.setBounds({ x: 0, y: 0, width: 800, height: 600 })
        return view
      },
      partitionsPath: join(profile, 'Partitions'),
      listPartitionDirs: async () => [],
      removeDir: async () => {}
    }
  })
  const tools = createBrowserTools({ browsers })
  const successfulTools = new Set<string>()
  let screenshot = false
  const mcp = createBrowserMcp({
    async callTool(binding, name, args) {
      const result = await tools.callTool(binding, name, args)
      if (!result.isError) successfulTools.add(name)
      if (name === 'browser_screenshot' && !result.isError) {
        screenshot = result.content.some(item => item.type === 'image' && item.mimeType === 'image/png'
          && Buffer.from(item.data, 'base64').subarray(0, 8).toString('hex') === '89504e470d0a1a0a')
      }
      return result
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
      page.once('error', reject)
      page.listen(0, '127.0.0.1', resolve)
    })
    const pageUrl = `http://127.0.0.1:${(page.address() as AddressInfo).port}/`
    const { url } = await mcp.start()
    const repo = join(root, 'repo')
    mkdirSync(repo)
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
    writeFileSync(join(repo, 'README.md'), '# Browser test\n')
    execFileSync('git', ['add', 'README.md'], { cwd: repo })
    execFileSync('git', ['-c', 'user.email=test@example.test', '-c', 'user.name=Test', 'commit', '-qm', 'init'], { cwd: repo })
    const board = db.createBoard('Browser test', repo, 'main', 'antigravity')
    const [backlog, , build] = db.getBoard(board).columns
    db.updateColumn(build.id, { trigger: {
      harness: 'antigravity', model, permission: 'full', onSuccess: null, onFailure: null,
      prompt: `Use only Baton's baton_browser MCP tools. In this order, navigate to ${pageUrl}, take a snapshot, use the snapshot reference to click "Click me", then take a screenshot. Reply [DONE] after all four tools succeed.`
    } })
    const runner = createRunner({
      db, harnesses, git: createGit(exec), spawn, resolveBin: () => bin,
      worktreeRoot: join(root, 'worktrees'), push: () => {},
      browser: { host: browsers, mcp, url, enabled: () => true }
    })
    try {
      const id = db.createTask(board, backlog.id, 'Browser test')
      db.moveTask(id, build.id, 0)
      runner.onEnter(id)
      const deadline = Date.now() + 75_000
      while (!['failed', 'succeeded', 'waiting'].includes(db.getTask(id).status) && Date.now() < deadline) await delay(200)
      const [run] = db.listRuns(id)
      assert.equal(run?.ok, 1, `Browser session: ${db.getTask(id).status}. ${run?.summary ?? ''}`)
      const events = db.runEvents(run.id)
      for (const name of ['browser_navigate', 'browser_snapshot', 'browser_click', 'browser_screenshot']) {
        assert(successfulTools.has(name), `Baton MCP did not complete ${name}. Completed: ${[...successfulTools].join(', ')}`)
        // agy reports MCP tools through its call_mcp_tool dispatcher: the Baton tool name is in its input.
        assert(events.some(event => event.kind === 'tool' && event.done && (event.name.endsWith(name)
          || (event.name === 'call_mcp_tool' && (event.input as { ToolName?: string } | undefined)?.ToolName === name))),
        `No completed CLI event for ${name}`)
      }
      assert(clicked, 'The page did not receive the button click')
      assert(screenshot, 'Baton MCP did not return a PNG screenshot')
    } finally {
      runner.killAll({ force: true })
    }
  } finally {
    await mcp.close()
    page.closeAllConnections()
    page.close()
    tools.dispose()
    browsers.closeAll()
    db.close()
  }
}

void main().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
