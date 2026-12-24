// From the repo root after npm ci:
// npx rolldown scripts/browser-tools-smoke.ts -p node -f cjs -e electron -o out/browser-tools-smoke.cjs
// BATON_HEADLESS=1 npx electron out/browser-tools-smoke.cjs
// On Linux, run the Electron command under xvfb-run -a.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { app, session, WebContentsView } from 'electron'
import { createBrowsers } from '../src/main/app/browser'
import { createBrowserTools } from '../src/main/app/browser-tools'
import { createDb } from '../src/main/app/db'

const profile = mkdtempSync(join(tmpdir(), 'baton-browser-tools-'))
app.setPath('userData', profile)
app.once('quit', () => rmSync(profile, { recursive: true, force: true }))

const server = createServer((req, res) => {
  if (req.url === '/missing') {
    res.writeHead(404).end()
    return
  }
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.end(`<!doctype html><title>Baton browser smoke</title>
    <button onclick="this.textContent = 'Clicked'">Click me</button>
    <input aria-label="Message" value="Replace this">
    <select aria-label="Colour"><option value="red">Red</option><option value="blue">Blue</option></select>
    <div style="height:1500px"></div>
    <script>console.log('page loaded'); fetch('/missing');</script>`)
})

async function main() {
  await app.whenReady()
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const url = `http://127.0.0.1:${address.port}/`
  const db = createDb(':memory:')
  const browsers = createBrowsers({
    db, push: () => {},
    engine: {
      sessionFor: partition => session.fromPartition(partition),
      createView: webPreferences => {
        const view = new WebContentsView({ webPreferences })
        view.setBounds({ x: 0, y: 0, width: 1280, height: 800 })
        return view
      },
      partitionsPath: join(profile, 'Partitions'),
      listPartitionDirs: async () => [],
      removeDir: async () => {}
    }
  })
  const { callTool, dispose } = createBrowserTools({ browsers })
  try {
    const board = db.createBoard('Smoke', profile, 'main', 'fake')
    const taskId = db.createTask(board, db.getBoard(board).columns[0].id, 'Browser smoke')
    const sessionKey = 'smoke'
    browsers.assignTab(taskId, sessionKey)
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await callTool({ taskId, sessionKey, permission: 'full' }, `browser_${name}`, args)
      const item = result.content[0]
      assert(!result.isError, item.type === 'text' ? item.text : name)
      return item
    }
    const read = async (name: string, args?: Record<string, unknown>) => {
      const item = await call(name, args)
      assert(item.type === 'text')
      return item.text
    }
    const ref = (snapshot: string, pattern: RegExp) => {
      const match = snapshot.match(pattern)
      assert(match, snapshot)
      return match[1]
    }

    assert.match(await read('navigate', { url }), /Title: Baton browser smoke/)
    const before = await read('snapshot')
    await read('click', { ref: ref(before, /button "Click me".*\[ref=(e\d+)\]/) })
    const after = await read('snapshot')
    assert.match(after, /button "Clicked"/)
    let viewportHeight = 0
    for (const fullPage of [false, true]) {
      const shot = await call('screenshot', { fullPage })
      assert(shot.type === 'image')
      assert.equal(shot.mimeType, 'image/png')
      const png = Buffer.from(shot.data, 'base64')
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      const height = png.readUInt32BE(20)
      if (fullPage) assert(height >= 1500 && height > viewportHeight)
      else {
        assert.equal(png.readUInt32BE(16) / height, 1280 / 800)
        viewportHeight = height
      }
    }
    assert.match(await read('console_messages'), /page loaded/)
    assert.match(await read('network_errors'), /GET .*\/missing → 404/)

    const field = ref(after, /textbox "Message".*\[ref=(e\d+)\]/)
    await read('click', { ref: field })
    await read('press_key', { key: 'Control+a' })
    await read('type', { ref: field, text: 'Baton' })
    await read('select_option', { ref: ref(after, /combobox "Colour".*\[ref=(e\d+)\]/), values: ['Blue'] })
    assert.equal(await read('evaluate', { expression: '[document.querySelector("input").value, document.querySelector("select").value]' }), '["Baton","blue"]')
    await read('navigate', { url: url + 'next' })
    const next = await read('snapshot')
    await read('type', { ref: ref(next, /textbox "Message".*\[ref=(e\d+)\]/), text: ' text' })
    assert.match(await read('snapshot'), /textbox "Message" value="[^"]* text/)
    assert.match(await read('back'), new RegExp(`URL: ${url}\n`))
    assert.match(await read('forward'), /\/next/)
    assert.match(await read('reload'), /Title: Baton browser smoke/)
    assert.match(await read('tab_new', { url }), /Title: Baton browser smoke/)
    await read('tab_close')
    assert.match(await read('snapshot'), /URL: .*\/next/)

    console.log('Browser tools smoke passed: navigate → snapshot → click → updated snapshot → viewport and full-page PNG.')
    console.log('Also passed: startup diagnostics, typing and key chord, option selection, history, and tab rebinding.')
  } finally {
    dispose()
    browsers.closeAll()
    db.close()
  }
}

main().then(() => app.exit(0), error => {
  console.error(error)
  app.exit(1)
}).finally(() => server.close())
