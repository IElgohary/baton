import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { app, session, WebContentsView } from 'electron'
import { createBrowserMcp } from '../../src/main/app/browser-mcp'
import { createBrowserTools } from '../../src/main/app/browser-tools'
import { createBrowsers } from '../../src/main/app/browser'
import { createDb } from '../../src/main/app/db'
import { claude } from '../../src/main/harnesses/claude'
import { startCardSession } from '../../src/main/execution/session-browser'
import { OBSERVE_TOOLS } from '../../src/shared/execution/browserTools'

const [, , root, mode, bin, model] = process.argv
assert(mode === 'read' || mode === 'full')
const permission = mode
const profile = join(root, 'profile')
mkdirSync(profile)
app.setPath('userData', profile)

async function main() {
  await app.whenReady()
  const fixture = join(root, 'index.html')
  writeFileSync(fixture, `<!doctype html><title>Claude browser fixture</title>
    <button onclick="document.title = 'Clicked'; this.textContent = 'Clicked'">Click me</button>`)
  const site = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end(readFileSync(fixture))
  })
  const db = createDb(':memory:')
  const browsers = createBrowsers({
    db, push: () => {},
    engine: {
      sessionFor: partition => session.fromPartition(partition),
      createView: preferences => {
        const view = new WebContentsView({ webPreferences: preferences })
        view.setBounds({ x: 0, y: 0, width: 800, height: 600 })
        return view
      },
      partitionsPath: join(profile, 'Partitions'),
      listPartitionDirs: async () => [],
      removeDir: async () => {}
    }
  })
  const tools = createBrowserTools({ browsers })
  const successful: string[] = []
  const mcp = createBrowserMcp({
    async callTool(binding, name, args) {
      const result = await tools.callTool(binding, name, args)
      if (!result.isError) {
        if (name === 'browser_screenshot') assert.equal(result.content[0]?.type, 'image')
        successful.push(name)
      }
      return result
    }
  })
  try {
    await new Promise<void>((resolve, reject) => {
      site.once('error', reject)
      site.listen(0, '127.0.0.1', resolve)
    })
    const address = site.address()
    assert(address && typeof address !== 'string')
    const pageUrl = `http://127.0.0.1:${address.port}/`
    const { url } = await mcp.start()
    const board = db.createBoard('Claude browser e2e', root, 'main', 'claude')
    const taskId = db.createTask(board, db.getBoard(board).columns[0].id, 'Browser fixture')
    const inits: { tools: string[]; mcp_servers: { name: string; status: string }[] }[] = []
    const calls: string[] = []
    let deniedClick: Promise<{ status: number; body: unknown }> | undefined
    const run = startCardSession({ host: browsers, mcp, url, enabled: () => true }, taskId, {
      harness: claude, bin, cwd: root, model, permission,
      firstTurn: `Use baton_browser to navigate to ${pageUrl}, take a snapshot, ` +
        (permission === 'full' ? 'click the "Click me" button using its snapshot ref, then take a screenshot. '
          : 'then take a screenshot. Try browser_click only if it is exposed to you. ') +
        'End with [DONE].',
      maxTurns: 1, idleTimeoutMin: 1,
      spawn: (bin, args, opts) => {
        const token = opts.env?.BATON_BROWSER_TOKEN
        assert(token)
        assert.equal(args.some(arg => arg.includes(token)), false)
        if (permission === 'read') {
          // Claude cannot dispatch a tool absent from tools/list. Exercise the server
          // directly with the exact token used by the live, read-only CLI process.
          deniedClick = fetch(url, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
              params: { name: 'browser_click', arguments: { ref: 'e1' } } }),
            signal: AbortSignal.timeout(10_000)
          }).then(async response => ({ status: response.status, body: await response.json() }))
          void deniedClick.catch(() => {}) // handled below after the CLI run
        }
        const child = spawn(bin, [...args, '--no-session-persistence'], opts)
        createInterface({ input: child.stdout! }).on('line', line => {
          if (!line.startsWith('{')) return
          const event = JSON.parse(line)
          if (event.type === 'system' && event.subtype === 'init') inits.push(event)
        })
        return child
      },
      onEvent: event => {
        if (event.kind === 'tool' && !event.done) calls.push(event.name)
      },
      onSessionId: () => {},
      onArtifact: () => {}
    })
    const timeout = setTimeout(() => run.kill('Claude browser e2e timed out'), 90_000)
    const result = await run.result.finally(() => clearTimeout(timeout))
    const init = inits[0]
    assert.equal(result.type, 'done', JSON.stringify({ result, init, calls, successful }))
    assert(init, 'Missing Claude Code init event')
    assert(init.mcp_servers.some(server => server.name === 'baton_browser' && server.status === 'connected'))
    const expected = ['browser_navigate', 'browser_snapshot',
      ...(permission === 'full' ? ['browser_click'] : []), 'browser_screenshot']
    for (const name of expected) {
      assert(calls.includes(`mcp__baton_browser__${name}`), `Claude calls: ${calls.join(', ')}`)
      assert(successful.includes(name), `Successful Baton tools: ${successful.join(', ')}`)
    }
    const [tab] = browsers.getState(taskId).tabs
    assert.equal(tab.url, pageUrl)
    assert.equal(tab.title, permission === 'full' ? 'Clicked' : 'Claude browser fixture')
    if (permission === 'read') {
      assert.deepEqual(init.mcp_servers.map(server => server.name), ['baton_browser'])
      const exposed = init.tools.filter(tool => tool.startsWith('mcp__'))
      assert.deepEqual(exposed.sort(), OBSERVE_TOOLS.map(tool => `mcp__baton_browser__${tool}`).sort())
      for (const tool of ['Bash', 'Edit', 'Write']) {
        assert(!init.tools.includes(tool) && !calls.includes(tool), `Read-only session exposed ${tool}`)
      }
      assert.deepEqual(await deniedClick, { status: 200, body: { jsonrpc: '2.0', id: 1, result: {
        isError: true, content: [{ type: 'text', text: 'browser_click is not available in a read-only session' }]
      } } })
    }
    console.log(`Claude ${permission} browser tools passed: ${expected.join(', ')}`)
  } finally {
    site.closeAllConnections()
    site.close()
    await mcp.close()
    tools.dispose()
    browsers.closeAll()
    db.close()
  }
}

main().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
})
